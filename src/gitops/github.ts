import type {
  MergePermissionReport,
  PlatformClient,
  PullRequest,
  PullRequestInput,
  PullRequestRecord,
} from './platform.ts';

export class PlatformError extends Error {
  readonly status: number;

  constructor(status: number, message: string) {
    super(`平台 API 失败（HTTP ${status}）：${message}`);
    this.name = 'PlatformError';
    this.status = status;
  }
}

interface GitHubOptions {
  token: string;
  repository: string;
  baseUrl?: string;
}

/**
 * 第一版只接 GitHub。令牌只从环境变量传给 gitops 进程，runner 不注入。
 * 权限自检故意保守：管理员 / maintain 直接判定为不合格。
 */
export class GitHubClient implements PlatformClient {
  private readonly token: string;
  private readonly repository: string;
  private readonly baseUrl: string;

  constructor(options: GitHubOptions) {
    if (options.token.trim() === '') throw new PlatformError(401, '缺少 GITOPS 令牌');
    if (!/^[^/\s]+\/[^/\s]+$/.test(options.repository)) {
      throw new PlatformError(400, `GITHUB_REPOSITORY 格式应为 owner/repo，实际为 ${options.repository}`);
    }
    this.token = options.token;
    this.repository = options.repository;
    this.baseUrl = options.baseUrl ?? 'https://api.github.com';
  }

  async createDraftPullRequest(input: PullRequestInput): Promise<PullRequest> {
    const response = await this.request<{ number: number; html_url: string }>('POST', `/repos/${this.repository}/pulls`, {
      title: input.title,
      head: input.branch,
      base: input.base,
      body: input.body,
      draft: true,
    });
    return { number: response.number, url: response.html_url };
  }

  async getPullRequest(number: number): Promise<PullRequestRecord> {
    const response = await this.request<{ body: string | null; html_url: string; state: string }>(
      'GET',
      `/repos/${this.repository}/pulls/${number}`,
    );
    return { body: response.body ?? '', url: response.html_url, state: response.state };
  }

  async updatePullRequestBody(number: number, body: string): Promise<void> {
    await this.request('PATCH', `/repos/${this.repository}/pulls/${number}`, { body });
  }

  async inspectMergePermissions(branch: string, agentAccount: string): Promise<MergePermissionReport> {
    if (agentAccount.trim() === '') {
      throw new PlatformError(400, '没有配置分身账号 agent_account，无法自检');
    }
    const permission = await this.request<{ permission: string; role_name?: string }>(
      'GET',
      `/repos/${this.repository}/collaborators/${encodeURIComponent(agentAccount)}/permission`,
    ).catch((error: unknown) => {
      if (error instanceof PlatformError && error.status === 404) return { permission: 'none' };
      throw error;
    });

    let protection: ProtectionResponse | null = null;
    try {
      protection = await this.request<ProtectionResponse>(
        'GET',
        `/repos/${this.repository}/branches/${encodeURIComponent(branch)}/protection`,
      );
    } catch (error) {
      if (!(error instanceof PlatformError && error.status === 404)) throw error;
    }

    const role = normalizeRole(permission.permission);
    const review = protection?.required_pull_request_reviews;
    const requiresReview = (review?.required_approving_review_count ?? 0) >= 1;
    const exemptions = [
      ...(review?.bypass_pull_request_allowances?.users ?? []).map((user) => user.login.toLowerCase()),
      ...(review?.bypass_pull_request_allowances?.teams ?? []).map((team) => team.slug.toLowerCase()),
    ];
    const agentExempt = exemptions.includes(agentAccount.toLowerCase());
    return {
      protected: protection !== null,
      requiresReview,
      agentExempt,
      canPushMain: role === 'admin' || role === 'maintain' || protection === null,
      canMerge: role === 'admin' || role === 'maintain',
      canApprove: role === 'admin',
      detail: {
        role,
        protected: protection !== null,
        requiresReview,
        agentExempt,
      },
    };
  }

  private async request<T>(method: string, path: string, body?: unknown): Promise<T> {
    const response = await fetch(`${this.baseUrl}${path}`, {
      method,
      headers: {
        accept: 'application/vnd.github+json',
        authorization: `Bearer ${this.token}`,
        'x-github-api-version': '2022-11-28',
        'content-type': 'application/json',
        'user-agent': 'someone-else',
      },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.timeout(30_000),
    });
    if (!response.ok) {
      const text = await response.text();
      throw new PlatformError(response.status, text.slice(0, 1000));
    }
    if (response.status === 204) return undefined as T;
    return (await response.json()) as T;
  }
}

interface ProtectionResponse {
  required_pull_request_reviews?: {
    required_approving_review_count?: number;
    bypass_pull_request_allowances?: {
      users?: Array<{ login: string }>;
      teams?: Array<{ slug: string }>;
      apps?: unknown[];
    };
  } | null;
  enforce_admins?: { enabled?: boolean } | null;
  allow_force_pushes?: { enabled?: boolean } | null;
}

function normalizeRole(permission: string): string {
  return permission.toLowerCase();
}

export function resolveGitHubRepository(remoteUrl: string, env: NodeJS.ProcessEnv = process.env): string | null {
  const fromEnv = env['GITHUB_REPOSITORY'];
  if (fromEnv && /^[^/\s]+\/[^/\s]+$/.test(fromEnv)) return fromEnv;
  const trimmed = remoteUrl.trim();
  const https = /https?:\/\/[^/]+\/([^/]+)\/([^/]+?)(?:\.git)?\/?$/.exec(trimmed);
  if (https) return `${https[1]}/${https[2]}`;
  const ssh = /git@[^:]+:([^/]+)\/(.+?)(?:\.git)?$/.exec(trimmed);
  if (ssh) return `${ssh[1]}/${ssh[2]}`;
  return null;
}
