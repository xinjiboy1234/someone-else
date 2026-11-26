import test from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { GitOps } from '../src/gitops/git.ts';
import type { PullRequest, PullRequestInput, PullRequestRecord, PlatformClient, MergePermissionReport } from '../src/gitops/platform.ts';
import { makeRepo, tempRoot } from './helpers.ts';

class FakePlatform implements PlatformClient {
  report: MergePermissionReport = {
    protected: true,
    requiresReview: true,
    agentExempt: false,
    canPushMain: false,
    canMerge: false,
    canApprove: false,
  };
  body = '本人写的说明';
  updated = '';
  created: PullRequestInput | null = null;

  async createDraftPullRequest(input: PullRequestInput): Promise<PullRequest> {
    this.created = input;
    return { number: 7, url: 'https://example.test/pr/7' };
  }

  async getPullRequest(): Promise<PullRequestRecord> {
    return { body: this.body, url: 'https://example.test/pr/7', state: 'open' };
  }

  async updatePullRequestBody(_number: number, body: string): Promise<void> {
    this.updated = body;
  }

  async inspectMergePermissions(): Promise<MergePermissionReport> {
    return this.report;
  }
}

function setup(platform: FakePlatform) {
  const repo = makeRepo();
  const prs = new Map<string, { number: number; url: string }>();
  const ops = new GitOps({
    repoPath: repo,
    worktreesDir: join(tempRoot('twin-selfcheck-'), 'worktrees'),
    mainBranch: 'main',
    pushRemoteBranch: true,
    agentAccount: 'bot',
    platform,
    prStore: {
      savePullRequest: (taskId, number, url) => prs.set(taskId, { number, url }),
      getPullRequest: (taskId) => prs.get(taskId) ?? null,
    },
  });
  return { repo, ops, prs };
}

test('权限自检通过才允许推送', async () => {
  const platform = new FakePlatform();
  const { ops } = setup(platform);
  assert.equal(ops.pushAllowed, false);
  const result = await ops.selfCheck();
  assert.equal(result.ok, true);
  assert.equal(ops.pushAllowed, true);
  assert.equal(result.effect, null);
});

test('自检发现高权限时关闭推送', async () => {
  const platform = new FakePlatform();
  platform.report = { ...platform.report, canMerge: true, canApprove: true };
  const { ops } = setup(platform);
  const result = await ops.selfCheck();
  assert.equal(result.ok, false);
  assert.equal(ops.pushAllowed, false);
  assert.equal(result.effect, 'push_remote_branch=false');
});

test('草稿 PR 描述只更新标记区段', async () => {
  const platform = new FakePlatform();
  const { ops } = setup(platform);
  const pr = await ops.openDraftPr('T-0001', '标题', '');
  assert.equal(pr.number, 7);
  const result = await ops.updateTaskPrBody('T-0001', '# 报告\n');
  assert.equal(result.ok, true);
  assert.match(platform.updated, /本人写的说明/);
  assert.match(platform.updated, /# 报告/);
  assert.match(platform.updated, /twin-report:start/);
});
