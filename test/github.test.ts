import test from 'node:test';
import assert from 'node:assert/strict';
import { resolveGitHubRepository } from '../src/gitops/github.ts';

test('从 remote 解析 GitHub owner/repo', () => {
  assert.equal(resolveGitHubRepository('https://github.com/alice/orders.git', {}), 'alice/orders');
  assert.equal(resolveGitHubRepository('git@github.com:alice/orders.git', {}), 'alice/orders');
  assert.equal(resolveGitHubRepository('https://example.test/x/y', {}), 'x/y');
  assert.equal(resolveGitHubRepository('not a remote', {}), null);
  assert.equal(resolveGitHubRepository('https://github.com/alice/orders', { GITHUB_REPOSITORY: 'env/repo' }), 'env/repo');
});
