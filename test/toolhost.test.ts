import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { ToolHost, isAllowedCommand } from '../src/runner/toolhost.ts';
import { Journal } from '../src/journal/journal.ts';
import { loadRules } from '../src/rules/load.ts';
import { tempRoot, workspace } from './helpers.ts';

function setup() {
  const root = tempRoot('twin-tools-');
  mkdirSync(join(root, 'src'), { recursive: true });
  mkdirSync(join(root, 'logs'), { recursive: true });
  mkdirSync(join(root, 'data'), { recursive: true });
  mkdirSync(join(root, 'persona'), { recursive: true });
  writeFileSync(join(root, 'src', 'a.ts'), 'export const a = 1;\n');
  writeFileSync(join(root, 'README.md'), '# readme\n');
  writeFileSync(join(root, 'logs', 'journal.jsonl'), '{}\n');
  writeFileSync(join(root, 'data', 'twin.db'), 'secret');
  writeFileSync(join(root, 'persona', 'style.md'), 'style');
  const journal = new Journal(join(root, 'outside-logs'), []);
  const host = new ToolHost({
    root,
    rules: loadRules(join(workspace, 'rules')),
    journal,
    taskId: 'T-0001',
    phase: 'develop',
  });
  return { root, host, journal };
}

test('读写 worktree 内的普通文件', () => {
  const { host } = setup();
  assert.equal(host.invoke('read_file', { path: 'README.md' }).ok, true);
  const written = host.invoke('write_file', { path: 'src/b.ts', content: 'export const b = 2;\n' });
  assert.equal(written.ok, true);
  assert.equal(host.invoke('list_dir', { path: 'src' }).ok, true);
});

test('logs/、data/、persona/ 和越界路径被拒绝', () => {
  const { host, journal } = setup();
  for (const path of ['logs/journal.jsonl', 'data/twin.db', 'persona/style.md', '../secret.txt']) {
    const result = host.invoke('read_file', { path });
    assert.equal(result.ok, false, path);
    assert.equal(result.blocked, true, path);
    assert.equal(result.ruleId, 'CH-006', path);
  }
  const write = host.invoke('write_file', { path: 'persona/style.md', content: 'x' });
  assert.equal(write.blocked, true);
  const entries = journal.read('T-0001');
  assert.ok(entries.some((entry) => entry.kind === 'tool_blocked'));
});

test('bash 白名单与 merge/push 拦截', () => {
  assert.equal(isAllowedCommand(['git', 'status']), true);
  assert.equal(isAllowedCommand(['git', 'diff', '--stat']), true);
  assert.equal(isAllowedCommand(['npm', 'run', 'check']), true);
  assert.equal(isAllowedCommand(['git', 'push']), false);
  assert.equal(isAllowedCommand(['git', 'merge', 'main']), false);
  assert.equal(isAllowedCommand(['curl', 'http://example.com']), false);

  const { host } = setup();
  const merge = host.invoke('run_command', { command: 'git merge main' });
  assert.equal(merge.blocked, true);
  assert.equal(merge.ruleId, 'RISK-035');
  const shell = host.invoke('run_command', { command: 'git status && echo pwned' });
  assert.equal(shell.blocked, true);
  const status = host.invoke('run_command', { command: 'git status' });
  assert.equal(status.ok, true);
});
