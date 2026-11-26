import { spawn } from 'node:child_process';
import type { Journal } from '../journal/journal.ts';

export interface DeployResult {
  ok: boolean;
  url: string | null;
  logPath: string | null;
  exitCode: number | null;
  detail: string;
}

export interface DeployerOptions {
  command: string;
  journal: Journal;
  timeoutMs?: number;
  env?: NodeJS.ProcessEnv;
}

/**
 * 测试环境部署。只拿测试环境凭据：带 PROD / PRODUCTION 的环境变量
 * 不会传进子进程；没有配置命令时如实返回「未部署」，不假装成功地址。
 */
export class Deployer {
  private readonly options: DeployerOptions;

  constructor(options: DeployerOptions) {
    this.options = options;
  }

  async deploy(taskId: string, commit: string, worktree: string): Promise<DeployResult> {
    const command = this.options.command.trim();
    if (command === '') {
      const result: DeployResult = {
        ok: true,
        url: null,
        logPath: null,
        exitCode: null,
        detail: '未配置 test_deploy_command，跳过部署',
      };
      this.options.journal.append({ taskId, kind: 'deploy', data: { ...result, commit } });
      return result;
    }

    const output: string[] = [];
    const env = sanitizeEnv(this.options.env ?? process.env);
    env['TWIN_TASK_ID'] = taskId;
    env['TWIN_COMMIT'] = commit;
    env['TWIN_TEST_ENV'] = '1';

    const exitCode = await new Promise<number | null>((resolve) => {
      const child = spawn(command, {
        cwd: worktree,
        shell: true,
        env,
        windowsHide: true,
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      const timer = setTimeout(() => {
        output.push(`\n[deployer] 超时，终止部署（${this.options.timeoutMs ?? 300_000}ms）\n`);
        child.kill('SIGTERM');
      }, this.options.timeoutMs ?? 300_000);
      child.stdout.on('data', (chunk: Buffer) => output.push(chunk.toString('utf8')));
      child.stderr.on('data', (chunk: Buffer) => output.push(chunk.toString('utf8')));
      child.on('error', (error) => {
        output.push(`\n[deployer] 启动失败：${error.message}\n`);
        clearTimeout(timer);
        resolve(null);
      });
      child.on('close', (code) => {
        clearTimeout(timer);
        resolve(code);
      });
    });

    const text = output.join('');
    const blob = this.options.journal.appendBlob(taskId, text);
    const url = extractUrl(text);
    const result: DeployResult = {
      ok: exitCode === 0,
      url,
      logPath: blob.path,
      exitCode,
      detail: exitCode === 0 ? '部署命令成功' : `部署命令退出码 ${exitCode ?? 'null'}`,
    };
    this.options.journal.append({
      taskId,
      kind: 'deploy',
      data: { ...result, commit, command, logPath: blob.path, logSha256: blob.sha256 },
    });
    return result;
  }
}

export function sanitizeEnv(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const output: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(env)) {
    if (/^(?:PROD|PRODUCTION)_/i.test(key) || /_PROD(?:UCTION)?_/i.test(key)) continue;
    output[key] = value;
  }
  delete output['TWIN_GITOPS_TOKEN'];
  delete output['GITHUB_TOKEN'];
  delete output['GH_TOKEN'];
  return output;
}

export function extractUrl(text: string): string | null {
  const explicit = /TWIN_TEST_URL=(\S+)/.exec(text);
  if (explicit) return explicit[1]!.replace(/[),.;]+$/, '');
  const urls = text.match(/https?:\/\/[^\s，。；、）)】]+/g);
  return urls?.[0] ?? null;
}
