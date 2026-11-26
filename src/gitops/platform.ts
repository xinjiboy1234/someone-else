export interface PullRequest {
  number: number;
  url: string;
}

export interface PullRequestInput {
  branch: string;
  base: string;
  title: string;
  body: string;
}

export interface PullRequestRecord {
  body: string;
  url: string;
  state: string;
}

export interface MergePermissionReport {
  protected: boolean;
  requiresReview: boolean;
  agentExempt: boolean;
  canPushMain: boolean;
  canMerge: boolean;
  canApprove: boolean;
  detail?: Record<string, unknown>;
}

export interface PlatformClient {
  createDraftPullRequest(input: PullRequestInput): Promise<PullRequest>;
  getPullRequest(number: number): Promise<PullRequestRecord>;
  updatePullRequestBody(number: number, body: string): Promise<void>;
  inspectMergePermissions(branch: string, agentAccount: string): Promise<MergePermissionReport>;
}

export interface SelfCheckResult {
  ok: boolean;
  details: Record<string, unknown>;
  effect: string | null;
}
