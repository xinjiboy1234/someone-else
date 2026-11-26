import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { parseYaml } from '../util/yaml.ts';
import { isRecord } from '../util/misc.ts';

export type LlmProtocol = 'openai' | 'anthropic';
export type MaxTokensField = 'max_tokens' | 'max_completion_tokens';

export interface LlmProviderConfig {
  name: string;
  protocol: LlmProtocol;
  baseUrl: string;
  model: string;
  apiKeyEnv: string;
  maxTokens: number;
  maxTokensField: MaxTokensField;
  temperature: number | null;
  jsonMode: boolean;
}

export interface LlmConfig {
  active: string;
  timeoutMs: number;
  phases: Record<string, string>;
  providers: Map<string, LlmProviderConfig>;
}

type Preset = Omit<LlmProviderConfig, 'name'>;

/**
 * 内置预设。config/twin.yaml 的 llm.providers.<name> 只需写要覆盖的字段；
 * 新增 OpenAI 兼容厂商只加一段配置（protocol / base_url / model / api_key_env）。
 * 默认模型名会随厂商更新过时，以账号实际可用的为准。
 */
export const BUILTIN_PROVIDERS: Readonly<Record<string, Preset>> = {
  deepseek: { protocol: 'openai', baseUrl: 'https://api.deepseek.com', model: 'deepseek-chat', apiKeyEnv: 'DEEPSEEK_API_KEY', maxTokens: 8192, maxTokensField: 'max_tokens', temperature: 0, jsonMode: true },
  qwen: { protocol: 'openai', baseUrl: 'https://dashscope.aliyuncs.com/compatible-mode/v1', model: 'qwen-plus', apiKeyEnv: 'DASHSCOPE_API_KEY', maxTokens: 8192, maxTokensField: 'max_tokens', temperature: 0, jsonMode: true },
  openai: { protocol: 'openai', baseUrl: 'https://api.openai.com/v1', model: 'gpt-5', apiKeyEnv: 'OPENAI_API_KEY', maxTokens: 16384, maxTokensField: 'max_completion_tokens', temperature: null, jsonMode: true },
  claude: { protocol: 'anthropic', baseUrl: 'https://api.anthropic.com', model: 'claude-sonnet-5-5', apiKeyEnv: 'ANTHROPIC_API_KEY', maxTokens: 8192, maxTokensField: 'max_tokens', temperature: null, jsonMode: false },
};

export function loadLlmConfig(root: string, env: NodeJS.ProcessEnv = process.env): LlmConfig {
  const file = join(root, 'config', 'twin.yaml');
  const raw: unknown = existsSync(file) ? parseYaml(readFileSync(file, 'utf8'), 'config/twin.yaml') : null;
  const llm = rec(rec(raw)['llm']);
  const overrides = rec(llm['providers']);
  const providers = new Map<string, LlmProviderConfig>();
  for (const name of new Set([...Object.keys(BUILTIN_PROVIDERS), ...Object.keys(overrides)])) {
    providers.set(name, mergeProvider(name, BUILTIN_PROVIDERS[name], rec(overrides[name])));
  }
  const active = env['TWIN_LLM_PROVIDER'] ?? str(llm['active'], 'deepseek');
  requireProvider(providers, active, 'llm.active');
  const phases: Record<string, string> = {};
  for (const [phase, value] of Object.entries(rec(llm['phases']))) {
    if (typeof value !== 'string') throw new Error(`llm.phases.${phase} 必须是 provider 名`);
    requireProvider(providers, value, `llm.phases.${phase}`);
    phases[phase] = value;
  }
  return { active, timeoutMs: int(llm['timeout_ms'], 120_000), phases, providers };
}

/**
 * 选出某个阶段用的 provider。优先级：
 * TWIN_LLM_PROVIDER（所有阶段统一切换） > llm.phases.<phase> > llm.active。
 * TWIN_LLM_MODEL 只覆盖 active provider 的模型名。
 */
export function resolveProvider(config: LlmConfig, phase: string, env: NodeJS.ProcessEnv = process.env): LlmProviderConfig {
  const name = env['TWIN_LLM_PROVIDER'] ? config.active : (config.phases[phase] ?? config.active);
  const provider = requireProvider(config.providers, name, 'provider');
  const model = env['TWIN_LLM_MODEL'];
  return model && name === config.active ? { ...provider, model } : provider;
}

function mergeProvider(name: string, base: Preset | undefined, over: Record<string, unknown>): LlmProviderConfig {
  const where = `llm.providers.${name}`;
  const protocol = str(over['protocol'], base?.protocol ?? '');
  if (protocol !== 'openai' && protocol !== 'anthropic') throw new Error(`${where}.protocol 只能是 openai 或 anthropic`);
  const field = str(over['max_tokens_field'], base?.maxTokensField ?? 'max_tokens');
  if (field !== 'max_tokens' && field !== 'max_completion_tokens') {
    throw new Error(`${where}.max_tokens_field 只能是 max_tokens 或 max_completion_tokens`);
  }
  let temperature: number | null = base?.temperature ?? null;
  if ('temperature' in over) {
    const value = over['temperature'];
    if (value === null || value === 'null') temperature = null;
    else if (typeof value === 'number') temperature = value;
    else throw new Error(`${where}.temperature 必须是数字或 null`);
  }
  const provider: LlmProviderConfig = {
    name,
    protocol,
    baseUrl: str(over['base_url'], base?.baseUrl ?? '').replace(/\/+$/, ''),
    model: str(over['model'], base?.model ?? ''),
    apiKeyEnv: str(over['api_key_env'], base?.apiKeyEnv ?? ''),
    maxTokens: int(over['max_tokens'], base?.maxTokens ?? 8192),
    maxTokensField: field,
    temperature,
    jsonMode: typeof over['json_mode'] === 'boolean' ? over['json_mode'] : (base?.jsonMode ?? false),
  };
  if (provider.baseUrl === '') throw new Error(`${where} 缺少 base_url`);
  if (provider.model === '') throw new Error(`${where} 缺少 model`);
  if (provider.apiKeyEnv === '') throw new Error(`${where} 缺少 api_key_env`);
  return provider;
}

function requireProvider(providers: Map<string, LlmProviderConfig>, name: string, where: string): LlmProviderConfig {
  const provider = providers.get(name);
  if (!provider) throw new Error(`${where}=${name} 不是已知 provider（可选：${[...providers.keys()].join(', ')}）`);
  return provider;
}

function rec(value: unknown): Record<string, unknown> {
  return isRecord(value) ? value : {};
}

function str(value: unknown, fallback: string): string {
  return typeof value === 'string' ? value : fallback;
}

function int(value: unknown, fallback: number): number {
  return typeof value === 'number' && Number.isInteger(value) && value > 0 ? value : fallback;
}
