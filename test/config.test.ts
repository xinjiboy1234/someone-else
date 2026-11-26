import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { resolveProject, ensureProjectDirs } from '../src/config.ts';
import { tempRoot } from './helpers.ts';

test('读取配置并允许环境变量覆盖', () => {
  const root = tempRoot('twin-config-');
  mkdirSync(join(root, 'config'), { recursive: true });
  writeFileSync(
    join(root, 'config', 'twin.yaml'),
    [
      'repo:',
      '  path: ./repo',
      '  main_branch: trunk',
      '  push_remote_branch: true',
      '  platform: none',
      'plan_gate: wait',
      'console:',
      '  port: 1234',
      '  simulate: false',
      'journal:',
      '  retention_days: 7',
      'runner:',
      '  provider: faux',
    ].join('\n'),
  );
  const project = resolveProject(root, {
    TWIN_CONSOLE_PASSWORD: 'pw',
    TWIN_CONSOLE_PORT: '4321',
    TWIN_PUSH_REMOTE_BRANCH: 'false',
    TWIN_PLAN_GATE: 'auto',
    TWIN_MAIN_BRANCH: 'main',
  });
  assert.equal(project.config.repo.mainBranch, 'main');
  assert.equal(project.config.repo.pushRemoteBranch, false);
  assert.equal(project.config.console.port, 4321);
  assert.equal(project.config.console.simulate, false);
  assert.equal(project.config.planGate, 'auto');
  assert.equal(project.config.journal.retentionDays, 7);
  assert.equal(project.config.console.password, 'pw');
  assert.equal(project.config.repo.path, join(root, 'repo'));
  ensureProjectDirs(project.paths);
});

test('非法端口配置会被拒绝', () => {
  const root = tempRoot('twin-config-');
  assert.throws(() => resolveProject(root, { TWIN_CONSOLE_PORT: 'abc' }), /正整数/);
});
