import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { parseYaml, YamlError, type YamlMap, type YamlValue } from '../util/yaml.ts';
import { isRecord, toArray } from '../util/misc.ts';
import {
  RuleError,
  type AuthorityPath,
  type ClarifyParams,
  type Rule,
  type RuleCheck,
  type RuleSet,
  type RuleStatus,
} from './types.ts';

const ID_PATTERN = /^[A-Z]{2,5}-\d{3}$/;
const STATUSES: readonly RuleStatus[] = ['active', 'draft', 'deprecated'];

export const DEFAULT_PARAMS: ClarifyParams = {
  maxQuestionsPerRound: 3,
  maxQuestionsPerTask: 5,
  firstRoundOnlyNew: true,
  skipIfFamiliar: true,
  familiarDays: 30,
};

/**
 * 加载 rules/ 下的全部 YAML。任何一个文件有错都拒绝启动：
 * 规则是安全网的前提，宁可起不来，也不要带着错误规则跑。
 */
export function loadRules(rulesDir: string): RuleSet {
  const files = listYamlFiles(rulesDir);
  if (files.length === 0) throw new RuleError(`规则目录 ${rulesDir} 下没有 YAML 文件`);
  const rules = new Map<string, Rule>();
  const templates: Record<string, string> = {};
  const authority: AuthorityPath[] = [];
  const writeDeny = new Set<string>();
  const selfReferenceDeny = new Set<string>();
  const params: ClarifyParams = { ...DEFAULT_PARAMS };
  const loadedFiles: string[] = [];

  for (const file of files) {
    const fullPath = join(rulesDir, file);
    let parsed: YamlValue;
    try {
      parsed = parseYaml(readFileSync(fullPath, 'utf8'), `rules/${file}`);
    } catch (error) {
      if (error instanceof YamlError) throw new RuleError(error.message);
      throw error;
    }
    if (parsed === null) continue;
    if (!isRecord(parsed)) throw new RuleError(`rules/${file}: 顶层必须是映射`);
    loadedFiles.push(file);

    const rawRules = parsed['rules'];
    if (rawRules !== undefined) {
      if (!Array.isArray(rawRules)) throw new RuleError(`rules/${file}: rules 必须是序列`);
      rawRules.forEach((raw, index) => {
        const rule = normalizeRule(raw, `rules/${file} 第 ${index + 1} 条规则`);
        if (rules.has(rule.id)) {
          throw new RuleError(`rules/${file}: 规则 ${rule.id} 与已有规则重复`);
        }
        rules.set(rule.id, rule);
        for (const pattern of rule.writeDeny ?? []) writeDeny.add(pattern);
        for (const word of rule.selfReferenceDeny ?? []) selfReferenceDeny.add(word);
      });
    }

    const rawParams = parsed['params'];
    if (rawParams !== undefined) {
      if (!isRecord(rawParams)) throw new RuleError(`rules/${file}: params 必须是映射`);
      mergeParams(params, rawParams, `rules/${file}`);
    }

    const rawPaths = parsed['paths'];
    if (rawPaths !== undefined) {
      if (!Array.isArray(rawPaths)) throw new RuleError(`rules/${file}: paths 必须是序列`);
      for (const entry of rawPaths) {
        if (!isRecord(entry)) throw new RuleError(`rules/${file}: authority.paths 的每一项必须是映射`);
        const pattern = requireString(entry['pattern'], `rules/${file}: authority.path 缺少 pattern`);
        const level = requireString(entry['level'], `rules/${file}: authority.path 缺少 level`);
        const reason = requireString(entry['reason'] ?? '', `rules/${file}: authority.path 缺少 reason`);
        authority.push({ pattern, level, reason });
      }
    }

    if (file === 'templates.yaml') {
      for (const [key, value] of Object.entries(parsed)) {
        if (key === 'rules' || key === 'params' || key === 'paths') continue;
        if (typeof value !== 'string') {
          throw new RuleError(`rules/${file}: 模板 ${key} 必须是字符串`);
        }
        templates[key] = value;
      }
    }
  }

  if (rules.size === 0) throw new RuleError('没有加载到任何规则');
  for (const required of ['CH-001', 'CH-006', 'PER-001', 'PER-002', 'PER-003', 'CLR-011', 'CLR-012', 'CLR-013', 'DEV-010']) {
    if (!rules.has(required)) throw new RuleError(`缺少必需规则 ${required}`);
  }
  if (!templates['identity_truth']) throw new RuleError('templates.yaml 缺少 identity_truth');

  return {
    rules,
    params,
    templates,
    authority,
    writeDeny: [...writeDeny],
    selfReferenceDeny: [...selfReferenceDeny],
    files: loadedFiles,
  };
}

export function requireRule(rules: RuleSet, id: string): Rule {
  const rule = rules.rules.get(id);
  if (!rule) throw new RuleError(`规则 ${id} 不存在`);
  return rule;
}

export function renderTemplate(rules: RuleSet, name: string, values: Record<string, string>): string {
  const template = rules.templates[name];
  if (template === undefined) throw new RuleError(`模板 ${name} 不存在`);
  return template.replace(/\{([a-zA-Z0-9_]+)\}/g, (match, key: string) => {
    const value = values[key];
    if (value === undefined) throw new RuleError(`模板 ${name} 缺少占位符 ${key} 的值`);
    return value;
  });
}

function normalizeRule(raw: unknown, context: string): Rule {
  if (!isRecord(raw)) throw new RuleError(`${context}: 规则必须是映射`);
  const id = requireString(raw['id'], `${context}: 缺少 id`);
  if (!ID_PATTERN.test(id)) throw new RuleError(`${context}: id「${id}」不符合 XX-000 格式`);
  const version = raw['version'];
  if (typeof version !== 'number' || !Number.isInteger(version) || version < 1) {
    throw new RuleError(`${context} (${id}): version 必须是正整数`);
  }
  const status = raw['status'];
  if (typeof status !== 'string' || !STATUSES.includes(status as RuleStatus)) {
    throw new RuleError(`${context} (${id}): status 必须是 active / draft / deprecated`);
  }
  const title = requireString(raw['title'], `${context} (${id}): 缺少 title`);
  const checks = toArray(raw['check']).map((value) => {
    if (value !== 'code' && value !== 'model') {
      throw new RuleError(`${context} (${id}): check 只能是 code 或 model`);
    }
    return value as RuleCheck;
  });
  if (checks.length === 0) throw new RuleError(`${context} (${id}): 缺少 check`);

  const writeDeny = raw['write_deny'];
  const selfReferenceDeny = raw['self_reference_deny'];
  const attrs: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(raw)) {
    if (!['id', 'version', 'status', 'title', 'check', 'action', 'enforce', 'level', 'write_deny', 'self_reference_deny'].includes(key)) {
      attrs[key] = value;
    }
  }
  return {
    id,
    version,
    status: status as RuleStatus,
    title,
    check: checks,
    action: optionalString(raw['action']),
    enforce: optionalString(raw['enforce']),
    level: optionalString(raw['level']),
    writeDeny: stringList(writeDeny, `${context} (${id}): write_deny`),
    selfReferenceDeny: stringList(selfReferenceDeny, `${context} (${id}): self_reference_deny`),
    attrs,
  };
}

function mergeParams(target: ClarifyParams, raw: Record<string, unknown>, context: string): void {
  const mapping: Record<string, keyof ClarifyParams> = {
    max_questions_per_round: 'maxQuestionsPerRound',
    max_questions_per_task: 'maxQuestionsPerTask',
    first_round_only_new: 'firstRoundOnlyNew',
    skip_if_familiar: 'skipIfFamiliar',
    familiar_days: 'familiarDays',
  };
  for (const [yamlKey, key] of Object.entries(mapping)) {
    const value = raw[yamlKey];
    if (value === undefined) continue;
    if (key === 'firstRoundOnlyNew' || key === 'skipIfFamiliar') {
      if (typeof value !== 'boolean') throw new RuleError(`${context}: ${yamlKey} 必须是布尔值`);
      target[key] = value;
    } else {
      if (typeof value !== 'number' || !Number.isInteger(value) || value < 1) {
        throw new RuleError(`${context}: ${yamlKey} 必须是正整数`);
      }
      target[key] = value;
    }
  }
}

function listYamlFiles(dir: string): string[] {
  let stat;
  try {
    stat = statSync(dir);
  } catch {
    throw new RuleError(`规则目录 ${dir} 不存在`);
  }
  if (!stat.isDirectory()) throw new RuleError(`${dir} 不是目录`);
  return readdirSync(dir)
    .filter((name) => name.endsWith('.yaml') || name.endsWith('.yml'))
    .sort();
}

function requireString(value: unknown, message: string): string {
  if (typeof value !== 'string' || value.trim() === '') throw new RuleError(message);
  return value;
}

function optionalString(value: unknown): string | undefined {
  return typeof value === 'string' ? value : undefined;
}

function stringList(value: unknown, message: string): string[] | undefined {
  if (value === undefined) return undefined;
  if (!Array.isArray(value) || value.some((item) => typeof item !== 'string')) {
    throw new RuleError(`${message} 必须是字符串序列`);
  }
  return value as string[];
}
