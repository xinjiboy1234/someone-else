/**
 * runner.provider=command 的模型适配入口。
 * stdin：CommandProvider 发来的阶段 JSON { type, taskId, phase, prompt, worktree, round, ... }
 * stdout 最后一行：{ model, provider, stopReason, inputTokens, outputTokens, submission }
 * 失败时写 stderr 并以非 0 退出，由 CommandProvider 报错。
 *
 * 只做单次对话（可纠错一次），没有工具循环：clarify / plan / explain 可用，develop 会明确拒绝。
 */
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { loadLlmConfig, resolveProvider } from './config.ts';
import { createClient, type ChatMessage, type FetchLike } from './clients.ts';

export const EXPECTED_KINDS: Readonly<Record<string, readonly string[]>> = {
  clarify: ['clarification_needed', 'clarification_complete'],
  plan: ['plan_ready'],
  develop: ['development_finished'],
  explain: ['explain'],
};

const SYSTEM_PROMPT = [
  '你是开发分身的推理后端。',
  '严格按用户消息中「本轮输出」的格式回答：只输出一个 JSON 对象，不要 Markdown 代码块，不要任何解释文字。',
  '不要编造没看到的文件、提交或测试结果。',
].join('\n');

export interface StageInput {
  phase: string;
  prompt: string;
  worktree?: string | null;
}

export interface StageOutput {
  model: string;
  provider: string;
  stopReason: string;
  inputTokens: number;
  outputTokens: number;
  submission: Record<string, unknown>;
}

export interface RunOptions {
  root: string;
  env: NodeJS.ProcessEnv;
  fetchImpl?: FetchLike;
}

export async function runStage(input: StageInput, options: RunOptions): Promise<StageOutput> {
  const expected = EXPECTED_KINDS[input.phase];
  if (!expected) throw new Error(`未知阶段：${input.phase}`);
  if (input.phase === 'develop') {
    throw new Error('develop 阶段需要工具循环（改文件、跑测试），当前适配器只做单次调用，不能完成这一阶段');
  }
  const config = loadLlmConfig(options.root, options.env);
  const provider = resolveProvider(config, input.phase, options.env);
  const client = createClient(provider, options.env, options.fetchImpl);
  const context = input.worktree ? buildRepoContext(input.worktree) : '';
  const messages: ChatMessage[] = [{ role: 'user', content: context ? `${input.prompt}\n\n${context}` : input.prompt }];
  let inputTokens = 0;
  let outputTokens = 0;
  let lastProblem = '';
  for (let attempt = 1; attempt <= 2; attempt++) {
    const result = await client.chat({ system: SYSTEM_PROMPT, messages, jsonMode: true, signal: AbortSignal.timeout(config.timeoutMs) });
    inputTokens += result.inputTokens;
    outputTokens += result.outputTokens;
    const checked = checkSubmission(result.text, expected);
    if (checked.ok) {
      return { model: result.model, provider: provider.name, stopReason: result.stopReason, inputTokens, outputTokens, submission: checked.submission };
    }
    lastProblem = checked.problem;
    messages.push(
      { role: 'assistant', content: result.text },
      { role: 'user', content: `上一条输出不可用：${checked.problem}。请只输出一个 JSON 对象，kind 必须是 ${expected.join(' 或 ')}。` },
    );
  }
  throw new Error(`${provider.name} 两次都没有给出合法提交：${lastProblem}`);
}

type Checked = { ok: true; submission: Record<string, unknown> } | { ok: false; problem: string };

export function checkSubmission(output: string, expected: readonly string[]): Checked {
  let parsed: unknown;
  try {
    parsed = extractJsonObject(output);
  } catch (error) {
    return { ok: false, problem: error instanceof Error ? error.message : String(error) };
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return { ok: false, problem: '顶层不是 JSON 对象' };
  const submission = parsed as Record<string, unknown>;
  const kind = submission['kind'];
  if (typeof kind !== 'string' || !expected.includes(kind)) return { ok: false, problem: `kind=${String(kind)} 与阶段不匹配` };
  return { ok: true, submission };
}

/** 去掉思考标签和代码块，取第一个括号配平的 JSON 对象。 */
export function extractJsonObject(output: string): unknown {
  const cleaned = output.replace(/<think>[\s\S]*?<\/think>/g, '');
  const start = cleaned.indexOf('{');
  if (start < 0) throw new Error('输出里没有 JSON 对象');
  let depth = 0;
  let inString = false;
  let escaped = false;
  for (let i = start; i < cleaned.length; i++) {
    const ch = cleaned[i];
    if (inString) {
      if (escaped) escaped = false;
      else if (ch === '\\') escaped = true;
      else if (ch === '"') inString = false;
      continue;
    }
    if (ch === '"') inString = true;
    else if (ch === '{') depth++;
    else if (ch === '}' && --depth === 0) return JSON.parse(cleaned.slice(start, i + 1)) as unknown;
  }
  throw new Error('JSON 对象不完整（可能被截断）');
}

const DOC_FILES = ['AGENTS.md', 'CLAUDE.md', 'README.md'];
const SKIP_DIRS = new Set(['.git', 'node_modules', 'dist', 'build', 'coverage']);

/** 单次调用的模型自己读不了文件，这里附上文件列表和仓库说明文档，作为第一阶段的上下文。 */
export function buildRepoContext(worktree: string, maxFiles = 400, maxDocChars = 8000): string {
  if (!existsSync(worktree)) return '';
  const files: string[] = [];
  const walk = (dir: string, rel: string): void => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      if (files.length >= maxFiles) return;
      if (entry.name.startsWith('.env')) continue;
      const relPath = rel ? `${rel}/${entry.name}` : entry.name;
      if (entry.isDirectory()) {
        if (!SKIP_DIRS.has(entry.name)) walk(join(dir, entry.name), relPath);
      } else if (entry.isFile()) {
        files.push(relPath);
      }
    }
  };
  walk(worktree, '');
  const docs = DOC_FILES.filter((name) => existsSync(join(worktree, name))).map(
    (name) => `### ${name}\n${readFileSync(join(worktree, name), 'utf8').slice(0, maxDocChars)}`,
  );
  return [
    '## 仓库概况（适配器自动附带；你无法读取其他文件）',
    `文件列表（最多 ${maxFiles} 个）：`,
    ...files.map((file) => `- ${file}`),
    ...docs,
    '`searched` 只能填写上面出现过、并且你确实参考了的文件。',
  ].join('\n');
}

async function main(): Promise<void> {
  const root = process.env['TWIN_ROOT'] ?? resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');
  try {
    const input = JSON.parse(readFileSync(0, 'utf8')) as Partial<StageInput>;
    if (typeof input.phase !== 'string' || typeof input.prompt !== 'string') throw new Error('stdin 缺少 phase 或 prompt');
    const output = await runStage({ phase: input.phase, prompt: input.prompt, worktree: input.worktree ?? null }, { root, env: process.env });
    process.stdout.write(`${JSON.stringify(output)}\n`);
  } catch (error) {
    process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
    process.exitCode = 1;
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  await main();
}
