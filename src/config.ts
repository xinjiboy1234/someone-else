import { mkdirSync, existsSync, readFileSync, writeFileSync } from 'node:fs';
import { isAbsolute, join, resolve } from 'node:path';
import { parseYaml } from './util/yaml.ts';
import { isRecord } from './util/misc.ts';
import { randomToken } from './util/misc.ts';

export type PlanGate = 'auto' | 'wait';
export type RunnerProvider = 'faux' | 'command';
export type Platform = 'github' | 'none';

export interface TwinConfig {
  root: string;
  repo: {
    path: string;
    mainBranch: string;
    remote: string;
    pushRemoteBranch: boolean;
    platform: Platform;
    owner: string;
    agentAccount: string;
  };
  worktreesDir: string;
  testDeployCommand: string;
  planGate: PlanGate;
  console: {
    host: string;
    port: number;
    simulate: boolean;
    password: string;
  };
  journal: {
    retentionDays: number;
    maxBytesPerTask: number;
  };
  runner: {
    provider: RunnerProvider;
    command: string;
    timeoutMs: number;
  };
}

export interface ProjectPaths {
  root: string;
  dataDir: string;
  logsDir: string;
  systemLogsDir: string;
  worktreesDir: string;
  dbPath: string;
  rulesDir: string;
  personaDir: string;
  ownerFile: string;
  repoDir: string;
  configFile: string;
}

export interface Project {
  config: TwinConfig;
  paths: ProjectPaths;
}

export function resolveProject(rootDir: string, env: NodeJS.ProcessEnv = process.env): Project {
  const root = resolve(rootDir);
  const configFile = join(root, 'config', 'twin.yaml');
  const raw = existsSync(configFile) ? parseYaml(readFileSync(configFile, 'utf8'), 'config/twin.yaml') : {};
  if (raw !== null && !isRecord(raw)) throw new Error('config/twin.yaml 顶层必须是映射');
  const config = toRecord(raw);

  const repoRaw = toRecord(config['repo']);
  const consoleRaw = toRecord(config['console']);
  const journalRaw = toRecord(config['journal']);
  const runnerRaw = toRecord(config['runner']);

  const repoPathRaw = env['TWIN_REPO_PATH'] ?? stringValue(repoRaw['path'], '.');
  const repoPath = isAbsolute(repoPathRaw) ? repoPathRaw : resolve(root, repoPathRaw);
  const pushRaw = env['TWIN_PUSH_REMOTE_BRANCH'];
  const pushRemoteBranch =
    pushRaw !== undefined ? parseBoolean(pushRaw, 'TWIN_PUSH_REMOTE_BRANCH') : booleanValue(repoRaw['push_remote_branch'], true);

  const portRaw = env['TWIN_CONSOLE_PORT'];
  const port = portRaw !== undefined ? parseInteger(portRaw, 'TWIN_CONSOLE_PORT') : integerValue(consoleRaw['port'], 55660);

  const worktreesDir = resolve(root, stringValue(config['worktrees_dir'], 'worktrees'));
  const dataDir = resolve(root, 'data');
  const logsDir = resolve(root, 'logs');

  const password =
    env['TWIN_CONSOLE_PASSWORD'] ??
    readOrCreateConsoleSecret(join(dataDir, 'console.token'));

  const platformRaw = env['TWIN_PLATFORM'] ?? stringValue(repoRaw['platform'], 'github');
  if (platformRaw !== 'github' && platformRaw !== 'none') {
    throw new Error(`不支持的平台 ${platformRaw}`);
  }
  const planGateRaw = env['TWIN_PLAN_GATE'] ?? stringValue(config['plan_gate'], 'wait');
  if (planGateRaw !== 'auto' && planGateRaw !== 'wait') throw new Error('plan_gate 只能是 auto 或 wait');
  const providerRaw = env['TWIN_AGENT_PROVIDER'] ?? stringValue(runnerRaw['provider'], 'faux');
  if (providerRaw !== 'faux' && providerRaw !== 'command') {
    throw new Error('runner.provider 只能是 faux 或 command');
  }

  return {
    config: {
      root,
      repo: {
        path: repoPath,
        mainBranch: env['TWIN_MAIN_BRANCH'] ?? stringValue(repoRaw['main_branch'], 'main'),
        remote: stringValue(repoRaw['remote'], 'origin'),
        pushRemoteBranch,
        platform: platformRaw,
        owner: env['TWIN_OWNER'] ?? stringValue(repoRaw['owner'], ''),
        agentAccount: env['TWIN_AGENT_ACCOUNT'] ?? stringValue(repoRaw['agent_account'], ''),
      },
      worktreesDir,
      testDeployCommand: env['TWIN_DEPLOY_COMMAND'] ?? stringValue(config['test_deploy_command'], ''),
      planGate: planGateRaw,
      console: {
        host: stringValue(consoleRaw['host'], '127.0.0.1'),
        port,
        simulate: booleanValue(consoleRaw['simulate'], true),
        password,
      },
      journal: {
        retentionDays: integerValue(journalRaw['retention_days'], 180),
        maxBytesPerTask: integerValue(journalRaw['max_bytes_per_task'], 10 * 1024 * 1024),
      },
      runner: {
        provider: providerRaw,
        command: env['TWIN_AGENT_COMMAND'] ?? stringValue(runnerRaw['command'], ''),
        timeoutMs: integerValue(runnerRaw['timeout_ms'], 600_000),
      },
    },
    paths: {
      root,
      dataDir,
      logsDir,
      systemLogsDir: join(logsDir, 'system'),
      worktreesDir,
      dbPath: join(dataDir, 'twin.db'),
      rulesDir: join(root, 'rules'),
      personaDir: join(root, 'persona'),
      ownerFile: join(root, 'owner.md'),
      repoDir: repoPath,
      configFile,
    },
  };
}

export function ensureProjectDirs(paths: ProjectPaths): void {
  for (const dir of [paths.dataDir, paths.logsDir, paths.systemLogsDir, paths.worktreesDir]) {
    mkdirSync(dir, { recursive: true });
  }
}

function toRecord(value: unknown): Record<string, unknown> {
  return isRecord(value) ? value : {};
}

function stringValue(value: unknown, fallback: string): string {
  return typeof value === 'string' ? value : fallback;
}

function booleanValue(value: unknown, fallback: boolean): boolean {
  return typeof value === 'boolean' ? value : fallback;
}

function integerValue(value: unknown, fallback: number): number {
  return typeof value === 'number' && Number.isInteger(value) ? value : fallback;
}

function parseBoolean(value: string, name: string): boolean {
  if (value === 'true' || value === '1') return true;
  if (value === 'false' || value === '0') return false;
  throw new Error(`${name} 必须是 true/false`);
}

function parseInteger(value: string, name: string): number {
  const parsed = Number.parseInt(value, 10);
  if (!Number.isFinite(parsed) || parsed <= 0) throw new Error(`${name} 必须是正整数`);
  return parsed;
}

function readOrCreateConsoleSecret(path: string): string {
  if (existsSync(path)) {
    const value = readFileSync(path, 'utf8').trim();
    if (value !== '') return value;
  }
  mkdirSync(join(path, '..'), { recursive: true });
  const token = randomToken(24);
  writeFileSync(path, `${token}\n`, { mode: 0o600 });
  return token;
}
