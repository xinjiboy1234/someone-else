/**
 * 一个够用的 YAML 子集解析器。规则、配置、口吻资料都是人手写的，
 * 这里只支持这些文件实际用到的写法，并在出错时给出行号。
 *
 * 支持：
 * - 块映射、块序列、嵌套（缩进任意，只要比父级深）
 * - 行内序列 [a, b] / 行内映射 { a: 1, b: 2 }
 * - 单引号、双引号、数字、布尔、null
 * - 字面块 | 与折叠块 >（含 - / + chomping）
 * - 注释（引号内的 # 不算）
 *
 * 不支持锚点、别名、多文档、复杂键、标签。遇到不支持的结构直接报错，
 * 规则文件宁可拒绝启动，也不要静默解析成错误的值。
 */

export type YamlValue = string | number | boolean | null | YamlValue[] | YamlMap;
export interface YamlMap {
  [key: string]: YamlValue;
}

export class YamlError extends Error {
  readonly source: string;
  readonly line: number;

  constructor(source: string, line: number, message: string) {
    super(`${source}:${line}: ${message}`);
    this.name = 'YamlError';
    this.source = source;
    this.line = line;
  }
}

interface Line {
  raw: string;
  lineNo: number;
}

export function parseYaml(text: string, source = '<yaml>'): YamlValue {
  const normalized = text.replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n');
  const lines: Line[] = normalized.split('\n').map((raw, index) => ({
    raw: raw.replace(/[ \t]+$/, ''),
    lineNo: index + 1,
  }));
  let cursor = 0;

  const fail = (line: Line, message: string): never => {
    throw new YamlError(source, line.lineNo, message);
  };

  const indentation = (line: Line): number => {
    const match = /^ */.exec(line.raw);
    const spaces = match ? match[0].length : 0;
    if (line.raw[spaces] === '\t') fail(line, '缩进不能用制表符');
    return spaces;
  };

  const contentOf = (line: Line): string => stripComment(line.raw.trimStart()).trimEnd();

  const isIgnorable = (line: Line): boolean => contentOf(line).length === 0;

  const skipIgnorable = (): void => {
    while (cursor < lines.length && isIgnorable(lines[cursor]!)) cursor++;
  };

  const peek = (): Line | undefined => {
    skipIgnorable();
    return lines[cursor];
  };

  const startsSequence = (content: string): boolean => content === '-' || content.startsWith('- ');

  const parseBlock = (parentIndent: number): YamlValue => {
    const first = peek();
    if (!first) return null;
    const indent = indentation(first);
    if (indent <= parentIndent) return null;
    const content = contentOf(first);
    if (startsSequence(content)) return parseSequence(indent);
    return parseMapping(indent);
  };

  const parseMapping = (indent: number): YamlMap => {
    const map: YamlMap = {};
    for (;;) {
      const line = peek();
      if (!line) break;
      const lineIndent = indentation(line);
      if (lineIndent < indent) break;
      if (lineIndent > indent) fail(line, '缩进不一致');
      const content = contentOf(line);
      if (startsSequence(content)) fail(line, '序列项不能出现在映射里');
      const entry = splitKeyValue(content, line, source);
      if (!entry) throw new YamlError(source, line.lineNo, '缺少「键: 值」');
      const key = entry.key;
      if (Object.prototype.hasOwnProperty.call(map, key)) fail(line, `重复的键「${key}」`);
      cursor++;
      const rest = entry.rest.trim();
      if (rest === '') {
        const next = peek();
        if (next && indentation(next) > indent) {
          map[key] = parseBlock(indent);
        } else {
          map[key] = null;
        }
      } else if (/^[|>][-+]?$/.test(rest)) {
        map[key] = parseBlockScalar(indent, rest.startsWith('>'), rest.endsWith('-'), rest.endsWith('+'));
      } else {
        map[key] = parseScalar(rest, line, source);
      }
    }
    return map;
  };

  const parseSequence = (indent: number): YamlValue[] => {
    const list: YamlValue[] = [];
    for (;;) {
      const line = peek();
      if (!line) break;
      const lineIndent = indentation(line);
      if (lineIndent < indent) break;
      if (lineIndent > indent) fail(line, '缩进不一致');
      const content = contentOf(line);
      if (!startsSequence(content)) break;
      const rest = content.slice(1).trim();
      cursor++;
      if (rest === '') {
        const next = peek();
        if (next && indentation(next) > indent) {
          list.push(parseBlock(indent));
        } else {
          list.push(null);
        }
        continue;
      }
      if (rest === '|' || rest === '>' || /^[|>][-+]?$/.test(rest)) {
        list.push(parseBlockScalar(indent, rest.startsWith('>'), rest.endsWith('-'), rest.endsWith('+')));
        continue;
      }
      if (rest.startsWith('{') || rest.startsWith('[')) {
        list.push(parseScalar(rest, line, source));
        continue;
      }
      const entry = splitKeyValue(rest, line, source);
      if (!entry) {
        list.push(parseScalar(rest, line, source));
        continue;
      }
      const item: YamlMap = {};
      const key = entry.key;
      const valueText = entry.rest.trim();
      item[key] =
        valueText === '' ? null : parseScalar(valueText, line, source);
      if (valueText === '') {
        const next = peek();
        if (next && indentation(next) > indent) item[key] = parseBlock(indent);
      }
      const next = peek();
      if (next && indentation(next) > indent) {
        const extraIndent = indentation(next);
        const extra = parseMapping(extraIndent);
        for (const extraKey of Object.keys(extra)) {
          if (Object.prototype.hasOwnProperty.call(item, extraKey)) {
            fail(next, `重复的键「${extraKey}」`);
          }
          item[extraKey] = extra[extraKey]!;
        }
      }
      list.push(item);
    }
    return list;
  };

  const parseBlockScalar = (parentIndent: number, folded: boolean, stripFinal: boolean, keepFinal: boolean): string => {
    const collected: Line[] = [];
    while (cursor < lines.length) {
      const line = lines[cursor]!;
      if (line.raw.trim() === '') {
        collected.push(line);
        cursor++;
        continue;
      }
      if (indentation(line) <= parentIndent) break;
      collected.push(line);
      cursor++;
    }
    while (collected.length > 0 && collected[collected.length - 1]!.raw.trim() === '') collected.pop();
    const nonBlank = collected.filter((line) => line.raw.trim() !== '');
    const baseIndent =
      nonBlank.length > 0
        ? Math.min(...nonBlank.map((line) => indentation(line)))
        : parentIndent + 2;
    let result = collected
      .map((line) => (line.raw.trim() === '' ? '' : line.raw.slice(baseIndent)))
      .join(folded ? ' ' : '\n');
    if (folded) result = result.replace(/ {2,}/g, ' ');
    if (!stripFinal) result += '\n';
    if (keepFinal && !result.endsWith('\n')) result += '\n';
    return result;
  };

  skipIgnorable();
  if (cursor >= lines.length) return null;
  const first = lines[cursor]!;
  if (indentation(first) !== 0) fail(first, '顶层内容不能缩进');
  const value = parseBlock(-1);
  skipIgnorable();
  if (cursor < lines.length) {
    fail(lines[cursor]!, '多余的缩进或内容');
  }
  return value;
}

function splitKeyValue(
  content: string,
  line: Line,
  source: string,
): { key: string; rest: string } | null {
  let quote: '"' | "'" | null = null;
  for (let i = 0; i < content.length; i++) {
    const char = content[i]!;
    if (quote) {
      if (char === '\\' && quote === '"') {
        i++;
        continue;
      }
      if (char === quote) quote = null;
      continue;
    }
    if (char === '"' || char === "'") {
      quote = char;
      continue;
    }
    if (char === ':' && (i === content.length - 1 || content[i + 1] === ' ')) {
      const rawKey = content.slice(0, i).trim();
      if (rawKey === '') throw new YamlError(source, line.lineNo, '键不能为空');
      return { key: unquote(rawKey, line, source), rest: content.slice(i + 1) };
    }
  }
  return null;
}

function parseScalar(text: string, line: Line, source: string): YamlValue {
  const trimmed = text.trim();
  if (trimmed === '') return null;
  if (trimmed.startsWith('[')) {
    if (!trimmed.endsWith(']')) throw new YamlError(source, line.lineNo, '行内序列缺少 ]');
    const inner = trimmed.slice(1, -1).trim();
    if (inner === '') return [];
    return splitFlow(inner, line, source).map((part) => parseScalar(part, line, source));
  }
  if (trimmed.startsWith('{')) {
    if (!trimmed.endsWith('}')) throw new YamlError(source, line.lineNo, '行内映射缺少 }');
    const inner = trimmed.slice(1, -1).trim();
    const map: YamlMap = {};
    if (inner === '') return map;
    for (const part of splitFlow(inner, line, source)) {
      const entry = splitKeyValue(part.trim(), line, source);
      if (!entry) throw new YamlError(source, line.lineNo, '行内映射缺少「键: 值」');
      map[entry.key] = parseScalar(entry.rest, line, source);
    }
    return map;
  }
  if (
    (trimmed.startsWith('"') && trimmed.endsWith('"')) ||
    (trimmed.startsWith("'") && trimmed.endsWith("'"))
  ) {
    return unquote(trimmed, line, source);
  }
  if (trimmed === 'null' || trimmed === '~') return null;
  if (trimmed === 'true') return true;
  if (trimmed === 'false') return false;
  if (/^-?\d+$/.test(trimmed)) {
    const value = Number.parseInt(trimmed, 10);
    if (Number.isSafeInteger(value)) return value;
  }
  if (/^-?\d+\.\d+$/.test(trimmed)) return Number.parseFloat(trimmed);
  if (trimmed.startsWith('&') || trimmed.startsWith('*')) {
    throw new YamlError(source, line.lineNo, '不支持锚点或别名');
  }
  return trimmed;
}

function splitFlow(inner: string, line: Line, source: string): string[] {
  const parts: string[] = [];
  let current = '';
  let quote: '"' | "'" | null = null;
  let depth = 0;
  for (let i = 0; i < inner.length; i++) {
    const char = inner[i]!;
    if (quote) {
      current += char;
      if (char === '\\' && quote === '"') {
        const next = inner[i + 1];
        if (next !== undefined) {
          current += next;
          i++;
        }
        continue;
      }
      if (char === quote) quote = null;
      continue;
    }
    if (char === '"' || char === "'") {
      quote = char;
      current += char;
      continue;
    }
    if (char === '[' || char === '{') depth++;
    if (char === ']' || char === '}') depth--;
    if (char === ',' && depth === 0) {
      parts.push(current.trim());
      current = '';
      continue;
    }
    current += char;
  }
  if (quote) throw new YamlError(source, line.lineNo, '引号没有闭合');
  if (current.trim() !== '') parts.push(current.trim());
  return parts;
}

function unquote(text: string, line: Line, source: string): string {
  const trimmed = text.trim();
  if (trimmed.startsWith("'")) {
    if (!trimmed.endsWith("'")) throw new YamlError(source, line.lineNo, '单引号没有闭合');
    return trimmed.slice(1, -1).replace(/''/g, "'");
  }
  if (trimmed.startsWith('"')) {
    if (!trimmed.endsWith('"')) throw new YamlError(source, line.lineNo, '双引号没有闭合');
    try {
      return JSON.parse(trimmed) as string;
    } catch {
      throw new YamlError(source, line.lineNo, '双引号字符串转义不合法');
    }
  }
  return trimmed;
}

function stripComment(text: string): string {
  let quote: '"' | "'" | null = null;
  for (let i = 0; i < text.length; i++) {
    const char = text[i]!;
    if (quote) {
      if (char === '\\' && quote === '"') {
        i++;
        continue;
      }
      if (char === quote) quote = null;
      continue;
    }
    if (char === '"' || char === "'") {
      quote = char;
      continue;
    }
    if (char === '#' && (i === 0 || text[i - 1] === ' ')) {
      return text.slice(0, i);
    }
  }
  return text;
}
