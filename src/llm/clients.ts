import type { LlmProviderConfig } from './config.ts';

export interface ChatMessage {
  role: 'user' | 'assistant';
  content: string;
}

export interface ChatRequest {
  system: string;
  messages: readonly ChatMessage[];
  jsonMode: boolean;
  signal?: AbortSignal;
}

export interface ChatResult {
  text: string;
  model: string;
  stopReason: string;
  inputTokens: number;
  outputTokens: number;
}

export type FetchLike = (url: string, init: RequestInit) => Promise<Response>;

export interface LlmClient {
  readonly provider: LlmProviderConfig;
  chat(request: ChatRequest): Promise<ChatResult>;
}

/**
 * 按 protocol 选实现。OpenAI 兼容的厂商（DeepSeek、Qwen、OpenAI、本地 vLLM 等）只需配置；
 * 协议真正不同的厂商才需要在这里加一个 case。
 */
export function createClient(
  provider: LlmProviderConfig,
  env: NodeJS.ProcessEnv = process.env,
  fetchImpl: FetchLike = fetch,
): LlmClient {
  const apiKey = env[provider.apiKeyEnv];
  if (!apiKey) throw new Error(`缺少环境变量 ${provider.apiKeyEnv}（provider=${provider.name}）`);
  switch (provider.protocol) {
    case 'openai':
      return new OpenAiCompatibleClient(provider, apiKey, fetchImpl);
    case 'anthropic':
      return new AnthropicClient(provider, apiKey, fetchImpl);
  }
}

const STOP_REASONS: Readonly<Record<string, string>> = { stop: 'end_turn', length: 'max_tokens' };

class OpenAiCompatibleClient implements LlmClient {
  readonly provider: LlmProviderConfig;
  private readonly apiKey: string;
  private readonly fetchImpl: FetchLike;

  constructor(provider: LlmProviderConfig, apiKey: string, fetchImpl: FetchLike) {
    this.provider = provider;
    this.apiKey = apiKey;
    this.fetchImpl = fetchImpl;
  }

  async chat(request: ChatRequest): Promise<ChatResult> {
    const p = this.provider;
    const body: Record<string, unknown> = {
      model: p.model,
      messages: [{ role: 'system', content: request.system }, ...request.messages],
      [p.maxTokensField]: p.maxTokens,
    };
    if (p.temperature !== null) body['temperature'] = p.temperature;
    if (request.jsonMode && p.jsonMode) body['response_format'] = { type: 'json_object' };
    const data = await postJson(this.fetchImpl, `${p.baseUrl}/chat/completions`, { authorization: `Bearer ${this.apiKey}` }, body, request.signal, p.name);
    const choice = at(data, 'choices', 0);
    const finish = text(at(choice, 'finish_reason'));
    return {
      text: text(at(choice, 'message', 'content')),
      model: text(at(data, 'model')) || p.model,
      stopReason: STOP_REASONS[finish] ?? (finish || 'unknown'),
      inputTokens: num(at(data, 'usage', 'prompt_tokens')),
      outputTokens: num(at(data, 'usage', 'completion_tokens')),
    };
  }
}

class AnthropicClient implements LlmClient {
  readonly provider: LlmProviderConfig;
  private readonly apiKey: string;
  private readonly fetchImpl: FetchLike;

  constructor(provider: LlmProviderConfig, apiKey: string, fetchImpl: FetchLike) {
    this.provider = provider;
    this.apiKey = apiKey;
    this.fetchImpl = fetchImpl;
  }

  async chat(request: ChatRequest): Promise<ChatResult> {
    const p = this.provider;
    const body: Record<string, unknown> = {
      model: p.model,
      max_tokens: p.maxTokens,
      system: request.system,
      messages: request.messages,
    };
    if (p.temperature !== null) body['temperature'] = p.temperature;
    const headers = { 'x-api-key': this.apiKey, 'anthropic-version': '2023-06-01' };
    const data = await postJson(this.fetchImpl, `${p.baseUrl}/v1/messages`, headers, body, request.signal, p.name);
    const blocks = at(data, 'content');
    const parts = Array.isArray(blocks) ? blocks.filter((b) => at(b, 'type') === 'text').map((b) => text(at(b, 'text'))) : [];
    return {
      text: parts.join(''),
      model: text(at(data, 'model')) || p.model,
      stopReason: text(at(data, 'stop_reason')) || 'unknown',
      inputTokens: num(at(data, 'usage', 'input_tokens')),
      outputTokens: num(at(data, 'usage', 'output_tokens')),
    };
  }
}

async function postJson(
  fetchImpl: FetchLike,
  url: string,
  headers: Record<string, string>,
  body: Record<string, unknown>,
  signal: AbortSignal | undefined,
  name: string,
): Promise<unknown> {
  const init: RequestInit = {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...headers },
    body: JSON.stringify(body),
  };
  if (signal) init.signal = signal;
  const response = await fetchImpl(url, init);
  const raw = await response.text();
  // 错误信息只带响应正文前 500 字，不带请求头，避免把 key 写进日志
  if (!response.ok) throw new Error(`${name} 返回 HTTP ${response.status}：${raw.slice(0, 500)}`);
  try {
    return JSON.parse(raw) as unknown;
  } catch {
    throw new Error(`${name} 返回的不是 JSON：${raw.slice(0, 200)}`);
  }
}

function at(value: unknown, ...path: Array<string | number>): unknown {
  let current: unknown = value;
  for (const key of path) {
    if (typeof key === 'number') current = Array.isArray(current) ? current[key] : undefined;
    else current = typeof current === 'object' && current !== null ? (current as Record<string, unknown>)[key] : undefined;
  }
  return current;
}

function text(value: unknown): string {
  return typeof value === 'string' ? value : '';
}

function num(value: unknown): number {
  return typeof value === 'number' ? value : 0;
}
