import test from 'node:test';
import assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { GitOps, MergeIsolationError } from '../src/gitops/git.ts';
import { makeRepo, run, tempRoot } from './helpers.ts';

function setup() {
  const repo = makeRepo();
  const ops = new GitOps({
    repoPath: repo,
    worktreesDir: join(tempRoot('twin-wt-'), 'worktrees'),
    mainBranch: 'main',
    pushRemoteBranch: true,
  });
  return { repo, ops };
}

test('创建 worktree、提交并计算 diff，主分支 ref 不变', () => {
  const { repo, ops } = setup();
  const mainBefore = run('git', ['rev-parse', 'main'], repo).stdout.trim();
  const created = ops.ensureWorktree('T-0001');
  assert.equal(created.branch, 'twin/T-0001');
  writeFileSync(join(created.worktree, 'export.ts'), 'export const x = 1;\n');
  const commit = ops.commitStep('T-0001', '新增导出函数', 'S1');
  assert.ok(commit);
  assert.equal(ops.changedFiles('T-0001', created.baseCommit).includes('export.ts'), true);
  assert.equal(ops.commits('T-0001', created.baseCommit).length, 1);
  assert.match(ops.diffStat('T-0001', created.baseCommit), /export\.ts/);
  const mainAfter = run('git', ['rev-parse', 'main'], repo).stdout.trim();
  assert.equal(mainBefore, mainAfter);
});

test('拒绝把主分支当任务分支、拒绝路径穿越', () => {
  const { ops } = setup();
  assert.throws(() => ops.createBranch('main'), MergeIsolationError);
  assert.throws(() => ops.createBranch('../escape'), MergeIsolationError);
  assert.throws(() => ops.createBranch('T/../main'), MergeIsolationError);
});

test('推送默认关闭，且没有通用 git 入口或合并函数', () => {
  const { ops } = setup();
  assert.throws(() => ops.pushTaskBranch('T-0001'), /自检未通过/);
  assert.equal('merge' in ops, false);
  assert.equal('git' in ops, false);
});

test('主分支可以合入任务分支，反向不提供接口', () => {
  const { repo, ops } = setup();
  const created = ops.ensureWorktree('T-0002');
  writeFileSync(join(created.worktree, 'a.txt'), 'a\n');
  ops.commitStep('T-0002', '任务提交', 'S1');
  writeFileSync(join(repo, 'b.txt'), 'b\n');
  run('git', ['add', '-A'], repo);
  run('git', ['commit', '-m', 'main move'], repo);
  const merged = ops.mergeBaseIntoTask('T-0002');
  assert.equal(merged.length, 40);
  assert.equal(run('git', ['rev-parse', '--abbrev-ref', 'HEAD'], created.worktree).stdout.trim(), 'twin/T-0002');
});

test('revert 只作用于任务分支', () => {
  const { repo, ops } = setup();
  const created = ops.ensureWorktree('T-0003');
  writeFileSync(join(created.worktree, 'a.txt'), 'a\n');
  const commit = ops.commitStep('T-0003', '提交', 'S1')!;
  const revert = ops.revertCommit('T-0003', commit.sha);
  assert.notEqual(revert.sha, commit.sha);
  assert.equal(run('git', ['rev-parse', 'main'], repo).stdout.trim(), ops.head('main'));
});
