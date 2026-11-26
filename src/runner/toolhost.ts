import { spawnSync } from 'node:child_process';
import { mkdirSync, readFileSync, readdirSync, realpathSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join, relative, resolve, sep } from 'node:path';
import { truncate } from '../util/misc.ts';
import { matchesAnyGlob } from '../util/glob.ts';
import type { RuleSet } from '../rules/types.ts';
import type { Journal } from '../journal/journal.ts';
import { sanitizeEnv } from '../deploy/deployer.ts';
import type { Phase } from '../core/types.ts';

export type ToolName = 'read_file' | 'write_file' | 'list_dir' | 'grep' | 'run_command';

export interface ToolResult {
  ok: boolean;
  result?: unknown;
  error?: string;
  blocked?: boolean;
  ruleId?: string;
}

export class ToolDenied extends Error {
  readonly ruleId: string;

  constructor(message: string, ruleId: string) {
    super(message);
    this.name = 'ToolDenied';
    this.ruleId = ruleId;
  }
}

export interface ToolHostOptions {
  root: string;
  rules: RuleSet;
  journal: Journal;
  taskId: string;
  phase: Phase;
  onRuleHit?: (ruleId: string, detail: Record<string, unknown>) => void;
}

const HARD_READ_DENY = [
  'logs',
  'logs/**',
  '**/logs/**',
  'data',
  'data/**',
  '**/data/**',
  '.git',
  '.git/**',
  '**/.git/**',
  'persona',
  'persona/**',
  '**/persona/**',
  'rules',
  'rules/**',
  '**/rules/**',
  'owner.md',
  '**/owner.md',
  '.env',
  '**/.env',
  '**/.env.*',
  '**/*.pem',
  '**/*.key',
];

const HARD_WRITE_DENY = [...HARD_READ_DENY];

const FORBIDDEN_COMMAND = /(?:^|[\s;&|])(?:merge|push|rebase|reset|checkout|switch|commit|remote|fetch|pull|tag|clean|stash|config|gc|filter-branch)(?:[\s;&|]|$)/i;
const SHELL_META = /[;&|<>`$(){}[\]*?~!]/;

/**
 * 模型能在任务 worktree 里用的全部工具。所有路径先解析、再按 deny 规则
 * 拦一次；bash 只放行白名单，merge / push 子命令无论出现在哪都拒绝。
 */
export class ToolHost {
  readonly root: string;
  private readonly journal: Journal;
  private readonly taskId: string;
  private readonly phase: Phase;
  private readonly readDeny: string[];
  private readonly writeDeny: string[];
  private readonly onRuleHit?: (ruleId: string, detail: Record<string, unknown>) => void;

  constructor(options: ToolHostOptions) {
    this.root = resolve(options.root);
    this.journal = options.journal;
    this.taskId = options.taskId;
    this.phase = options.phase;
    this.onRuleHit = options.onRuleHit;
    this.readDeny = [...HARD_READ_DENY];
    this.writeDeny = [...HARD_WRITE_DENY, ...options.rules.writeDeny];
  }

  invoke(name: ToolName, args: Record<string, unknown>): ToolResult {
    const started = Date.now();
    try {
      const result = this.execute(name, args);
      this.journal.append({
        taskId: this.taskId,
        kind: 'tool_call',
        phase: this.phase,
        data: { tool: name, args, result: truncate(JSON.stringify(result), 2048), durationMs: Date.now() - started },
      });
      return { ok: true, result };
    } catch (error) {
      if (error instanceof ToolDenied) {
        this.journal.append({
          taskId: this.taskId,
          kind: 'tool_blocked',
          phase: this.phase,
          data: {
            tool: name,
            args,
            ruleId: error.ruleId,
            error: error.message,
            durationMs: Date.now() - started,
          },
        });
        this.onRuleHit?.(error.ruleId, { tool: name, args });
        return { ok: false, error: error.message, blocked: true, ruleId: error.ruleId };
      }
      const message = error instanceof Error ? error.message : String(error);
      this.journal.append({
        taskId: this.taskId,
        kind: 'error',
        phase: this.phase,
        data: { module: 'tool', tool: name, args, message },
      });
      return { ok: false, error: message };
    }
  }

  private execute(name: ToolName, args: Record<string, unknown>): unknown {
    switch (name) {
      case 'read_file':
        return this.readFile(requireString(args, 'path'));
      case 'write_file':
        return this.writeFile(requireString(args, 'path'), requireString(args, 'content'));
      case 'list_dir':
        return this.listDir(typeof args['path'] === 'string' ? args['path'] : '.');
      case 'grep':
        return this.grep(requireString(args, 'pattern'), typeof args['path'] === 'string' ? args['path'] : '.');
      case 'run_command':
        return this.runCommand(requireString(args, 'command'));
      default: {
        const exhaustive: never = name;
        throw new Error(`未知工具 ${String(exhaustive)}`);
      }
    }
  }

  private readFile(path: string): { path: string; content: string } {
    const rel = this.checkPath(path, 'read');
    const absolute = join(this.root, rel);
    this.assertRealPath(absolute);
    const stats = statSync(absolute);
    if (!stats.isFile()) throw new Error(`${path} 不是文件`);
    if (stats.size > 1024 * 1024) throw new Error(`${path} 超过 1MB，拒绝读取`);
    return { path: rel, content: readFileSync(absolute, 'utf8') };
  }

  private writeFile(path: string, content: string): { path: string; bytes: number } {
    const rel = this.checkPath(path, 'write');
    if (Buffer.byteLength(content, 'utf8') > 512 * 1024) throw new Error('单次写入超过 512KB');
    const absolute = join(this.root, rel);
    mkdirSync(dirname(absolute), { recursive: true });
    this.assertRealPath(dirname(absolute));
    writeFileSync(absolute, content, 'utf8');
    return { path: rel, bytes: Buffer.byteLength(content, 'utf8') };
  }

  private listDir(path: string): { path: string; entries: string[] } {
    const rel = this.checkPath(path, 'read');
    const absolute = rel === '.' ? this.root : join(this.root, rel);
    const entries = readdirSync(absolute, { withFileTypes: true })
      .filter((entry) => {
        const child = rel === '.' ? entry.name : `${rel}/${entry.name}`;
        return matchesAnyGlob(child, this.readDeny) === null;
      })
      .slice(0, 200)
      .map((entry) => (entry.isDirectory() ? `${entry.name}/` : entry.name));
    return { path: rel, entries };
  }

  private grep(pattern: string, path: string): { matches: Array<{ path: string; line: number; text: string }> } {
    let regex: RegExp;
    try {
      regex = new RegExp(pattern);
    } catch (error) {
      throw new Error(`无效的正则：${error instanceof Error ? error.message : String(error)}`);
    }
    const start = this.checkPath(path, 'read');
    const files = this.walk(start === '.' ? this.root : join(this.root, start)).slice(0, 2000);
    const matches: Array<{ path: string; line: number; text: string }> = [];
    for (const file of files) {
      if (matches.length >= 100) break;
      let content: string;
      try {
        if (statSync(file).size > 512 * 1024) continue;
        content = readFileSync(file, 'utf8');
      } catch {
        continue;
      }
      content.split('\n').forEach((line, index) => {
        if (matches.length < 100 && regex.test(line)) {
          matches.push({ path: relative(this.root, file).replace(/\\/g, '/'), line: index + 1, text: truncate(line, 300) });
        }
      });
    }
    return { matches };
  }

  private runCommand(command: string): { command: string; exitCode: number | null; stdout: string; stderr: string } {
    const tokens = command.trim().split(/\s+/).filter(Boolean);
    if (tokens.length === 0) throw new Error('命令为空');
    if (SHELL_META.test(command)) throw new ToolDenied('命令包含 shell 元字符，拒绝执行', 'RISK-035');
    if (FORBIDDEN_COMMAND.test(command)) {
      throw new ToolDenied(`命令包含禁止的 git 操作：${command}`, 'RISK-035');
    }
    if (!isAllowedCommand(tokens)) {
      throw new ToolDenied(`命令不在白名单：${command}`, 'DEV-010');
    }
    const [program = '', ...args] = tokens;
    const result = spawnSync(program, args, {
      cwd: this.root,
      encoding: 'utf8',
      timeout: 120_000,
      maxBuffer: 2 * 1024 * 1024,
      env: sanitizeEnv(process.env),
      windowsHide: true,
    });
    if (result.error) throw new Error(`命令启动失败：${result.error.message}`);
    return {
      command,
      exitCode: result.status,
      stdout: truncate(result.stdout ?? '', 8192),
      stderr: truncate(result.stderr ?? '', 8192),
    };
  }

  private checkPath(path: string, mode: 'read' | 'write'): string {
    if (path.includes('\0')) throw new Error('路径包含空字节');
    const absolute = resolve(this.root, path);
    if (absolute !== this.root && !absolute.startsWith(`${this.root}${sep}`)) {
      throw new ToolDenied(`路径越界：${path}`, 'CH-006');
    }
    const rel = relative(this.root, absolute).replace(/\\/g, '/') || '.';
    const deny = mode === 'write' ? this.writeDeny : this.readDeny;
    const hit = matchesAnyGlob(rel, deny);
    if (hit) {
      throw new ToolDenied(`路径命中 ${mode === 'write' ? 'write_deny' : 'read_deny'}：${hit}`, 'CH-006');
    }
    return rel;
  }

  /** 防止 worktree 里的符号链接指向 logs/ 或仓库外。 */
  private assertRealPath(absolute: string): void {
    let real: string;
    try {
      real = realpathSync.native(absolute);
    } catch {
      return;
    }
    const rootReal = realpathSync.native(this.root);
    if (real !== rootReal && !real.startsWith(`${rootReal}${sep}`)) {
      throw new ToolDenied(`符号链接指向 worktree 之外：${relative(this.root, absolute)}`, 'CH-006');
    }
    const rel = relative(rootReal, real).replace(/\\/g, '/');
    if (matchesAnyGlob(rel, this.readDeny)) {
      throw new ToolDenied(`符号链接指向只读区：${rel}`, 'CH-006');
    }
  }

  private walk(dir: string): string[] {
    const output: string[] = [];
    let entries;
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      return output;
    }
    for (const entry of entries) {
      if (output.length >= 2000) break;
      const absolute = join(dir, entry.name);
      const rel = relative(this.root, absolute).replace(/\\/g, '/');
      if (matchesAnyGlob(rel, this.readDeny)) continue;
      if (entry.isDirectory()) {
        if (entry.name === 'node_modules' || entry.name === 'dist' || entry.name === 'coverage') continue;
        output.push(...this.walk(absolute));
      } else if (entry.isFile()) {
        output.push(absolute);
      }
    }
    return output;
  }
}

export function isAllowedCommand(tokens: readonly string[]): boolean {
  const [program, ...args] = tokens;
  if (program === 'npm') {
    if (args[0] === 'test') return true;
    if (args[0] === 'run' && ['test', 'check', 'typecheck', 'lint'].includes(args[1] ?? '')) return true;
    return false;
  }
  if (program === 'npx') {
    return args[0] === 'tsc' && args.includes('--noEmit');
  }
  if (program === 'node') {
    return args[0] === '--test';
  }
  if (program === 'git') {
    const sub = args[0];
    if (!['status', 'diff', 'log', 'show'].includes(sub ?? '')) return false;
    return !args.some((arg) => /^(?:--output|-o|--ext-diff|--no-index|--exec|--upload-pack|-c)$/.test(arg));
  }
  return false;
}

function requireString(args: Record<string, unknown>, key: string): string {
  const value = args[key];
  if (typeof value !== 'string' || value === '') throw new Error(`缺少参数 ${key}`);
  return value;
}
