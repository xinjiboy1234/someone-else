import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, realpathSync } from 'node:fs';
import { isAbsolute, join, resolve, sep } from 'node:path';
import { upsertReportBody } from '../report/build.ts';
import type { PullRequest, PlatformClient, SelfCheckResult } from './platform.ts';

export class GitError extends Error {
  readonly args: readonly string[];
  readonly status: number | null;
  readonly stderr: string;

  constructor(args: readonly string[], status: number | null, stderr: string) {
    super(`git ${args.join(' ')} 失败（exit ${status ?? 'null'}）：${stderr.trim()}`);
    this.name = 'GitError';
    this.args = args;
    this.status = status;
    this.stderr = stderr;
  }
}

export class MergeIsolationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'MergeIsolationError';
  }
}

export interface GitOpsOptions {
  repoPath: string;
  worktreesDir: string;
  mainBranch?: string;
  remote?: string;
  pushRemoteBranch?: boolean;
  agentName?: string;
  agentEmail?: string;
  agentAccount?: string;
  platform?: PlatformClient | null;
  prStore?: PullRequestStore | null;
}

export interface PullRequestStore {
  savePullRequest(taskId: string, number: number, url: string): void;
  getPullRequest(taskId: string): { number: number; url: string } | null;
}

export interface CommitInfo {
  sha: string;
  subject: string;
  stepId?: string;
}

const TASK_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;

/**
 * gitops 的接口是封闭的：没有合并到主分支的函数，没有通用 git(args) 入口。
 * 所有分支名由代码拼出，push 的 refspec 固定，禁止 force。
 */
export class GitOps {
  readonly repoPath: string;
  readonly worktreesDir: string;
  readonly mainBranch: string;
  readonly remote: string;
  readonly pushRemoteBranch: boolean;
  readonly agentName: string;
  readonly agentEmail: string;
  readonly agentAccount: string;
  /** 自检通过并且配置允许时才为 true。默认 false（fail closed）。 */
  pushAllowed = false;
  private readonly platform: PlatformClient | null;
  private readonly prStore: PullRequestStore | null;

  constructor(options: GitOpsOptions) {
    this.repoPath = resolve(options.repoPath);
    this.worktreesDir = resolve(options.worktreesDir);
    this.mainBranch = options.mainBranch ?? 'main';
    this.remote = options.remote ?? 'origin';
    this.pushRemoteBranch = options.pushRemoteBranch ?? true;
    this.agentName = options.agentName ?? 'someone-else';
    this.agentEmail = options.agentEmail ?? 'someone-else@localhost';
    this.agentAccount = options.agentAccount ?? '';
    this.platform = options.platform ?? null;
    this.prStore = options.prStore ?? null;
    mkdirSync(this.worktreesDir, { recursive: true });
  }

  taskBranch(taskId: string): string {
    assertTaskId(taskId);
    return `twin/${taskId}`;
  }

  isGitRepo(): boolean {
    if (!existsSync(join(this.repoPath, '.git'))) return false;
    const result = this.run(['rev-parse', '--is-inside-work-tree'], this.repoPath, true);
    return result.status === 0 && result.stdout.trim() === 'true';
  }

  head(ref = 'HEAD'): string {
    return this.run(['rev-parse', '--verify', `${ref}^{commit}`], this.repoPath).stdout.trim();
  }

  createBranch(taskId: string, baseCommit = 'HEAD'): { branch: string; worktree: string; baseCommit: string } {
    const branch = this.taskBranch(taskId);
    const base = this.head(baseCommit);
    const worktree = this.worktreePath(taskId);
    if (existsSync(worktree)) throw new MergeIsolationError(`worktree 已存在：${worktree}`);
    if (this.branchExists(branch)) throw new MergeIsolationError(`分支已存在：${branch}`);
    this.run(['worktree', 'add', '-b', branch, worktree, base], this.repoPath);
    return { branch, worktree, baseCommit: base };
  }

  /** 任务恢复时重新挂上已有分支；没有分支就用 base 新建。 */
  ensureWorktree(taskId: string, baseCommit = 'HEAD'): { branch: string; worktree: string; baseCommit: string; created: boolean } {
    const branch = this.taskBranch(taskId);
    const worktree = this.worktreePath(taskId);
    if (this.branchExists(branch)) {
      if (!existsSync(worktree)) this.run(['worktree', 'add', worktree, branch], this.repoPath);
      return { branch, worktree, baseCommit: this.head(baseCommit), created: false };
    }
    const created = this.createBranch(taskId, baseCommit);
    return { ...created, created: true };
  }

  worktreeFor(taskId: string): string {
    return this.worktreePath(taskId);
  }

  /** 主分支 → 任务分支，方向固定；这是唯一的 merge 操作。 */
  mergeBaseIntoTask(taskId: string): string {
    const branch = this.taskBranch(taskId);
    const worktree = this.worktreePath(taskId);
    this.assertOnTaskBranch(worktree, branch);
    this.run(['merge', '--no-edit', this.mainBranch], worktree);
    return this.run(['rev-parse', 'HEAD'], worktree).stdout.trim();
  }

  commitStep(taskId: string, message: string, stepId?: string): CommitInfo | null {
    const branch = this.taskBranch(taskId);
    const worktree = this.worktreePath(taskId);
    this.assertOnTaskBranch(worktree, branch);
    const text = message.trim();
    if (text === '') throw new GitError(['commit'], null, '提交说明不能为空');
    this.run(['add', '-A'], worktree);
    const staged = this.run(['diff', '--cached', '--quiet'], worktree, true);
    if (staged.status === 0) return null;
    const finalMessage = stepId ? `${text}\n\nstep: ${stepId}` : text;
    this.run(['commit', '-m', finalMessage], worktree, false, {
      GIT_AUTHOR_NAME: this.agentName,
      GIT_AUTHOR_EMAIL: this.agentEmail,
      GIT_COMMITTER_NAME: this.agentName,
      GIT_COMMITTER_EMAIL: this.agentEmail,
    });
    return {
      sha: this.run(['rev-parse', 'HEAD'], worktree).stdout.trim(),
      subject: this.run(['log', '-1', '--format=%s'], worktree).stdout.trim(),
    };
  }

  revertCommit(taskId: string, sha: string): CommitInfo {
    assertSha(sha);
    const branch = this.taskBranch(taskId);
    const worktree = this.worktreePath(taskId);
    this.assertOnTaskBranch(worktree, branch);
    this.run(['revert', '--no-edit', sha], worktree);
    return {
      sha: this.run(['rev-parse', 'HEAD'], worktree).stdout.trim(),
      subject: this.run(['log', '-1', '--format=%s'], worktree).stdout.trim(),
    };
  }

  pushTaskBranch(taskId: string): { remote: string; refspec: string } {
    const branch = this.taskBranch(taskId);
    if (taskId === this.mainBranch) throw new MergeIsolationError('禁止推送主分支');
    if (!this.pushRemoteBranch) throw new MergeIsolationError('配置禁止推送远端分支');
    if (!this.pushAllowed) {
      throw new MergeIsolationError('合并权限自检未通过，只允许交付本地分支');
    }
    const refspec = `refs/heads/${branch}:refs/heads/${branch}`;
    if (refspec.startsWith('+') || refspec.includes('--force')) {
      throw new MergeIsolationError('禁止 force push');
    }
    this.run(['push', this.remote, refspec], this.repoPath);
    return { remote: this.remote, refspec };
  }

  diffStat(taskId: string, baseCommit: string): string {
    return this.run(['diff', '--stat', `${baseCommit}..HEAD`], this.worktreePath(taskId)).stdout;
  }

  changedFiles(taskId: string, baseCommit: string): string[] {
    return this.run(['diff', '--name-only', `${baseCommit}..HEAD`], this.worktreePath(taskId))
      .stdout.split('\n')
      .map((line) => line.trim())
      .filter((line) => line !== '');
  }

  commits(taskId: string, baseCommit: string): CommitInfo[] {
    const output = this.run(
      ['log', '--format=%H%x09%s%x09%(trailers:key=step,valueonly)', '--reverse', `${baseCommit}..HEAD`],
      this.worktreePath(taskId),
    ).stdout;
    return output
      .split('\n')
      .map((line) => line.trimEnd())
      .filter((line) => line !== '')
      .map((line) => {
        const [sha = '', subject = '', step = ''] = line.split('\t');
        return step.trim() === '' ? { sha, subject } : { sha, subject, stepId: step.trim() };
      });
  }

  currentHead(taskId: string): string {
    return this.run(['rev-parse', 'HEAD'], this.worktreePath(taskId)).stdout.trim();
  }

  async openDraftPr(taskId: string, title: string, body: string): Promise<PullRequest> {
    if (!this.platform || !this.prStore) throw new MergeIsolationError('没有平台客户端，不能开合并请求');
    const pr = await this.platform.createDraftPullRequest({
      branch: this.taskBranch(taskId),
      base: this.mainBranch,
      title,
      body,
    });
    this.prStore.savePullRequest(taskId, pr.number, pr.url);
    return pr;
  }

  async updateTaskPrBody(taskId: string, markdown: string): Promise<{ ok: boolean; detail: string; url?: string }> {
    if (!this.platform || !this.prStore) return { ok: false, detail: '没有平台客户端' };
    const existing = this.prStore.getPullRequest(taskId);
    if (!existing) return { ok: false, detail: '合并请求尚未创建' };
    const pr = await this.platform.getPullRequest(existing.number);
    const body = upsertReportBody(pr.body, markdown);
    await this.platform.updatePullRequestBody(existing.number, body);
    return { ok: true, detail: `PR #${existing.number}`, url: existing.url };
  }

  /**
   * 合并权限自检：分身账号不能推主分支、不能合并、不能审批，
   * 主分支必须受保护且要求审批。任一项不满足就关闭远端推送。
   */
  async selfCheck(): Promise<SelfCheckResult> {
    if (!this.platform) {
      this.pushAllowed = false;
      return { ok: false, details: { reason: '没有配置代码托管平台客户端' }, effect: 'push_remote_branch=false' };
    }
    try {
      const report = await this.platform.inspectMergePermissions(this.mainBranch, this.agentAccount);
      const ok =
        report.protected &&
        report.requiresReview &&
        !report.agentExempt &&
        !report.canPushMain &&
        !report.canMerge &&
        !report.canApprove;
      this.pushAllowed = ok && this.pushRemoteBranch;
      return {
        ok,
        details: { ...report },
        effect: this.pushAllowed ? null : 'push_remote_branch=false',
      };
    } catch (error) {
      this.pushAllowed = false;
      return {
        ok: false,
        details: { reason: error instanceof Error ? error.message : String(error) },
        effect: 'push_remote_branch=false',
      };
    }
  }

  private branchExists(branch: string): boolean {
    const result = this.run(['show-ref', '--verify', '--quiet', `refs/heads/${branch}`], this.repoPath, true);
    return result.status === 0;
  }

  private worktreePath(taskId: string): string {
    assertTaskId(taskId);
    const root = resolve(this.worktreesDir);
    const path = resolve(root, taskId);
    if (path !== root && !path.startsWith(`${root}${sep}`)) {
      throw new MergeIsolationError(`worktree 路径越界：${path}`);
    }
    return path;
  }

  private assertOnTaskBranch(worktree: string, branch: string): void {
    if (!existsSync(worktree)) throw new MergeIsolationError(`worktree 不存在：${worktree}`);
    const current = this.run(['rev-parse', '--abbrev-ref', 'HEAD'], worktree).stdout.trim();
    if (current !== branch) throw new MergeIsolationError(`当前分支 ${current} 不是 ${branch}`);
    if (current === this.mainBranch) throw new MergeIsolationError('禁止在主分支上操作');
  }

  private run(
    args: readonly string[],
    cwd: string,
    allowFailure = false,
    extraEnv: Record<string, string> = {},
  ): { status: number | null; stdout: string; stderr: string } {
    const result = spawnSync('git', args, {
      cwd,
      encoding: 'utf8',
      timeout: 120_000,
      env: { ...process.env, ...extraEnv },
    });
    const stdout = result.stdout ?? '';
    const stderr = result.stderr ?? '';
    if (result.error) throw new GitError(args, null, `${result.error.message}\n${stderr}`);
    if (!allowFailure && result.status !== 0) throw new GitError(args, result.status, stderr);
    return { status: result.status, stdout, stderr };
  }
}

export function assertTaskId(taskId: string): void {
  if (!TASK_ID_PATTERN.test(taskId) || taskId === '.' || taskId === '..') {
    throw new MergeIsolationError(`非法任务 id：${taskId}`);
  }
  if (taskId.toLowerCase() === 'main' || taskId.toLowerCase() === 'master') {
    throw new MergeIsolationError(`禁止以主分支名作为任务 id：${taskId}`);
  }
}

export function assertSha(sha: string): void {
  if (!/^[0-9a-f]{7,40}$/i.test(sha)) throw new MergeIsolationError(`非法提交号：${sha}`);
}

export function resolveWorktreePath(root: string, taskId: string): string {
  assertTaskId(taskId);
  const base = realpathSync.native(root);
  const target = resolve(base, taskId);
  if (!isAbsolute(target) || !target.startsWith(`${base}${sep}`)) {
    throw new MergeIsolationError(`worktree 路径越界：${target}`);
  }
  return target;
}
