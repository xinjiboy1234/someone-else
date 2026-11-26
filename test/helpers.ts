import { cpSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { resolveProject, type Project } from '../src/config.ts';

export const workspace = process.cwd();

export function tempRoot(prefix = 'twin-test-'): string {
  return mkdtempSync(join(tmpdir(), prefix));
}

export function makeRepo(): string {
  const repo = tempRoot('twin-repo-');
  run('git', ['init', '-b', 'main'], repo);
  run('git', ['config', 'user.name', 'Test Owner'], repo);
  run('git', ['config', 'user.email', 'owner@example.test'], repo);
  writeFileSync(join(repo, 'README.md'), '# orders\n\n订单中心。\n', 'utf8');
  run('git', ['add', '-A'], repo);
  run('git', ['commit', '-m', 'init'], repo);
  return repo;
}

export function makeProject(options: { repo?: string; planGate?: string; deployCommand?: string } = {}): {
  root: string;
  project: Project;
  repo: string;
  cleanup: () => void;
} {
  const root = tempRoot('twin-project-');
  const repo = options.repo ?? makeRepo();
  mkdirSync(join(root, 'config'), { recursive: true });
  cpSync(join(workspace, 'rules'), join(root, 'rules'), { recursive: true });
  cpSync(join(workspace, 'persona'), join(root, 'persona'), { recursive: true });
  cpSync(join(workspace, 'owner.md'), join(root, 'owner.md'));
  writeFileSync(
    join(root, 'config', 'twin.yaml'),
    [
      'repo:',
      `  path: '${repo.replace(/\\/g, '/')}'`,
      '  main_branch: main',
      '  remote: origin',
      '  push_remote_branch: false',
      '  platform: none',
      "  owner: 'owner'",
      "  agent_account: ''",
      '',
      `worktrees_dir: '${join(root, 'worktrees').replace(/\\/g, '/')}'`,
      "test_deploy_command: ''",
      `plan_gate: ${options.planGate ?? 'auto'}`,
      '',
      'console:',
      '  host: 127.0.0.1',
      '  port: 0',
      '  simulate: true',
      '',
      'runner:',
      '  provider: faux',
      '',
    ].join('\n'),
    'utf8',
  );
  const project = resolveProject(root, { TWIN_CONSOLE_PASSWORD: 'test-password' });
  return {
    root,
    project,
    repo,
    cleanup: () => {
      rmSync(root, { recursive: true, force: true });
      rmSync(repo, { recursive: true, force: true });
    },
  };
}

export function run(command: string, args: string[], cwd: string): { status: number | null; stdout: string; stderr: string } {
  const result = spawnSync(command, args, { cwd, encoding: 'utf8' });
  if (result.status !== 0) {
    throw new Error(`${command} ${args.join(' ')} 失败：${result.stderr}`);
  }
  return { status: result.status, stdout: result.stdout ?? '', stderr: result.stderr ?? '' };
}
