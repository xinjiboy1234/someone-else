import { isRecord } from './misc.ts';

/**
 * 统一的脱敏入口：日志和通知都走这里，不依赖调用方自觉。
 * 环境变量只写变量名，不写值；值出现在文本里时按值本身替换。
 */

const PATTERNS: Array<{ type: string; re: RegExp }> = [
  { type: 'github_token', re: /\bgh[pousr]_[A-Za-z0-9]{20,}\b/g },
  { type: 'openai_token', re: /\bsk-[A-Za-z0-9_-]{16,}\b/g },
  { type: 'aws_access_key', re: /\bAKIA[0-9A-Z]{16}\b/g },
  { type: 'jwt', re: /\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/g },
  { type: 'bearer', re: /\bBearer\s+[A-Za-z0-9._~+/=-]{8,}/gi },
  {
    type: 'private_key',
    re: /-----BEGIN (?:RSA |EC |OPENSSH )?PRIVATE KEY-----[\s\S]*?-----END (?:RSA |EC |OPENSSH )?PRIVATE KEY-----/g,
  },
  { type: 'slack_token', re: /\bxox[abprs]-[A-Za-z0-9-]{10,}\b/g },
];

export interface RedactionResult<T> {
  value: T;
  hits: string[];
}

export function collectSecretValues(env: NodeJS.ProcessEnv = process.env): string[] {
  const values: string[] = [];
  for (const [key, value] of Object.entries(env)) {
    if (!value || value.length < 8) continue;
    if (/TOKEN|SECRET|PASSWORD|PASSWD|API_KEY|CREDENTIAL|PRIVATE_KEY/i.test(key)) {
      values.push(value);
    }
  }
  return values;
}

export function redactText(text: string, secretValues: readonly string[] = []): RedactionResult<string> {
  let output = text;
  const hits: string[] = [];
  for (const value of secretValues) {
    if (value.length < 8) continue;
    if (output.includes(value)) {
      output = output.split(value).join('[REDACTED:env_value]');
      hits.push('env_value');
    }
  }
  for (const { type, re } of PATTERNS) {
    re.lastIndex = 0;
    if (re.test(output)) {
      re.lastIndex = 0;
      output = output.replace(re, `[REDACTED:${type}]`);
      hits.push(type);
    }
  }
  return { value: output, hits: [...new Set(hits)] };
}

export function redactValue<T>(value: T, secretValues: readonly string[] = []): RedactionResult<T> {
  const hits: string[] = [];
  const walk = (input: unknown, depth: number): unknown => {
    if (typeof input === 'string') {
      const result = redactText(input, secretValues);
      hits.push(...result.hits);
      return result.value;
    }
    if (depth > 12) return '[REDACTED:depth]';
    if (Array.isArray(input)) return input.map((item) => walk(item, depth + 1));
    if (isRecord(input)) {
      const output: Record<string, unknown> = {};
      for (const [key, item] of Object.entries(input)) {
        if (/token|secret|password|api[_-]?key/i.test(key) && typeof item === 'string') {
          const nested = redactText(item, secretValues);
          if (nested.hits.length > 0) {
            output[key] = nested.value;
            hits.push(...nested.hits);
          } else {
            output[key] = item === '' ? '' : '[REDACTED:field]';
            hits.push('field');
          }
          continue;
        }
        output[key] = walk(item, depth + 1);
      }
      return output;
    }
    return input;
  };
  const redacted = walk(value, 0) as T;
  return { value: redacted, hits: [...new Set(hits)] };
}
