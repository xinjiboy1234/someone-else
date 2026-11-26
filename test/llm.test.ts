import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { loadLlmConfig, resolveProvider } from '../src/llm/config.ts';
import { createClient, type FetchLike } from '../src/llm/clients.ts';
import { extractJsonObject, runStage } from '../src/llm/adapter.ts';

const MIN = 'llm:\n  active: deepseek\n';
const FULL = [
  'llm:',
  '  active: deepseek',
  '  phases:',
  '    explain: claude',
  '  providers:',
  '    deepseek:',
  '      model: deepseek-reasoner',
  '    local:',
  '      protocol: openai',
  '      base_url: "http://127.0.0.1:8000/v1/"',
  '      model: my-model',
  '      api_key_env: LOCAL_KEY',
  '',
].join('\n');

function makeRoot(yaml: string): string {
  const root = mkdtempSync(join(tmpdir(), 'twin-llm-'));
  mkdirSync(join(root, 'config'));
  writeFileSync(join(root, 'config', 'twin.yaml'), yaml);
  return root;
}

interface Call {
  url: string;
  headers: Record<string, string>;
  body: Record<string, unknown>;
}

function mockFetch(responses: unknown[]): { fetch: FetchLike; calls: Call[] } {
  const calls: Call[] = [];
  const fetchImpl: FetchLike = async (url, init) => {
    calls.push({ url, headers: init.headers as Record<string, string>, body: JSON.parse(String(init.body)) as Record<string, unknown> });
    const next = responses[Math.min(calls.length, responses.length) - 1];
    return new Response(JSON.stringify(next), { status: 200, headers: { 'content-type': 'application/json' } });
  };
  return { fetch: fetchImpl, calls };
}

function openAiReply(content: string): unknown {
  return { model: 'deepseek-chat', choices: [{ message: { content }, finish_reason: 'stop' }], usage: { prompt_tokens: 10, completion_tokens: 5 } };
}

test('内置四家预设，配置只覆盖写出的字段，可按阶段指定', () => {
  const config = loadLlmConfig(makeRoot(FULL), {});
  assert.deepEqual([...config.providers.keys()].sort(), ['claude', 'deepseek', 'local', 'openai', 'qwen']);
  const deepseek = resolveProvider(config, 'plan', {});
  assert.equal(deepseek.name, 'deepseek');
  assert.equal(deepseek.model, 'deepseek-reasoner');
  assert.equal(deepseek.baseUrl, 'https://api.deepseek.com');
  assert.equal(resolveProvider(config, 'explain', {}).name, 'claude');
  assert.equal(config.providers.get('local')?.baseUrl, 'http://127.0.0.1:8000/v1');
});

test('环境变量一键切换 provider 和模型，未知 provider 拒绝', () => {
  const env = { TWIN_LLM_PROVIDER: 'qwen', TWIN_LLM_MODEL: 'qwen-max' };
  const config = loadLlmConfig(makeRoot(FULL), env);
  const qwen = resolveProvider(config, 'explain', env);
  assert.equal(qwen.name, 'qwen');
  assert.equal(qwen.model, 'qwen-max');
  assert.throws(() => loadLlmConfig(makeRoot(FULL), { TWIN_LLM_PROVIDER: 'nope' }), /不是已知 provider/);
});

test('OpenAI 兼容协议：DeepSeek 与 OpenAI 的请求格式', async () => {
  const config = loadLlmConfig(makeRoot(MIN), {});
  const { fetch, calls } = mockFetch([openAiReply('{"kind":"explain","section":"x"}')]);
  const deepseek = createClient(config.providers.get('deepseek')!, { DEEPSEEK_API_KEY: 'sk-test' }, fetch);
  const result = await deepseek.chat({ system: 's', messages: [{ role: 'user', content: 'u' }], jsonMode: true });
  assert.equal(calls[0]?.url, 'https://api.deepseek.com/chat/completions');
  assert.equal(calls[0]?.headers['authorization'], 'Bearer sk-test');
  assert.deepEqual(calls[0]?.body['response_format'], { type: 'json_object' });
  assert.equal(calls[0]?.body['max_tokens'], 8192);
  assert.equal(result.stopReason, 'end_turn');
  assert.equal(result.inputTokens, 10);

  const openai = createClient(config.providers.get('openai')!, { OPENAI_API_KEY: 'k' }, fetch);
  await openai.chat({ system: 's', messages: [{ role: 'user', content: 'u' }], jsonMode: true });
  assert.equal(calls[1]?.url, 'https://api.openai.com/v1/chat/completions');
  assert.equal(calls[1]?.body['max_completion_tokens'], 16384);
  assert.equal('temperature' in (calls[1]?.body ?? {}), false);
});

test('Anthropic 协议：Claude 的请求格式', async () => {
  const config = loadLlmConfig(makeRoot(MIN), {});
  const reply = { model: 'claude-sonnet-5-5', content: [{ type: 'text', text: 'hi' }], stop_reason: 'end_turn', usage: { input_tokens: 3, output_tokens: 1 } };
  const { fetch, calls } = mockFetch([reply]);
  const client = createClient(config.providers.get('claude')!, { ANTHROPIC_API_KEY: 'k' }, fetch);
  const result = await client.chat({ system: 's', messages: [{ role: 'user', content: 'u' }], jsonMode: true });
  assert.equal(calls[0]?.url, 'https://api.anthropic.com/v1/messages');
  assert.equal(calls[0]?.headers['x-api-key'], 'k');
  assert.equal(calls[0]?.body['system'], 's');
  assert.equal(calls[0]?.body['response_format'], undefined);
  assert.equal(result.text, 'hi');
  assert.equal(result.outputTokens, 1);
});

test('缺少 API key 时报出环境变量名', () => {
  const config = loadLlmConfig(makeRoot(MIN), {});
  assert.throws(() => createClient(config.providers.get('qwen')!, {}), /DASHSCOPE_API_KEY/);
});

test('从带思考过程和代码块的输出里提取 JSON', () => {
  const output = '<think>{先想想}</think>\n```json\n{"kind":"explain","section":"a } b \\" c"}\n```';
  assert.deepEqual(extractJsonObject(output), { kind: 'explain', section: 'a } b " c' });
  assert.throws(() => extractJsonObject('{"kind":'), /不完整/);
});

test('kind 与阶段不匹配时纠正一次，用量累加', async () => {
  const { fetch, calls } = mockFetch([
    openAiReply('{"kind":"explain","section":"x"}'),
    openAiReply('{"kind":"plan_ready","plan":{"summary":"s","steps":[]}}'),
  ]);
  const output = await runStage({ phase: 'plan', prompt: '输出 JSON' }, { root: makeRoot(MIN), env: { DEEPSEEK_API_KEY: 'k' }, fetchImpl: fetch });
  assert.equal(calls.length, 2);
  assert.equal(output.submission['kind'], 'plan_ready');
  assert.equal(output.inputTokens, 20);
  assert.equal(output.provider, 'deepseek');
});

test('develop 阶段明确拒绝，不伪造开发结果', async () => {
  await assert.rejects(runStage({ phase: 'develop', prompt: 'x' }, { root: makeRoot(MIN), env: {} }), /工具循环/);
});
