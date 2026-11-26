#!/usr/bin/env node
/**
 * someone-else 命令行入口。
 *
 *   node src/index.ts init       检查目录、加载规则、建库
 *   node src/index.ts serve      启动 Console（127.0.0.1）
 *   node src/index.ts demo       在临时仓库里跑一遍完整流程（faux provider）
 *   node src/index.ts status     列出任务
 *   node src/index.ts selfcheck  运行安全网与合并权限自检
 */
import { cpSync, existsSync, mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { spawnSync } from 'node:child_process';
import { ensureProjectDirs, resolveProject } from './config.ts';
import { loadRules } from './rules/load.ts';
import { Twin } from './core/twin.ts';
import { ConsoleServer } from './console/server.ts';
import { readFileSync } from 'node:fs';

const root = resolve(process.cwd());
const command = process.argv[2] ?? 'help';

switch (command) {
  case 'init':
    await init();
    break;
  case 'serve':
    await serve();
    break;
  case 'demo':
    await demo();
    break;
  case 'status':
    await status();
    break;
  case 'selfcheck':
    await selfcheck();
    break;
  case 'help':
  default:
    printHelp();
    break;
}

function printHelp(): void {
  process.stdout.write(
    [
      'someone-else',
      '',
      '用法：node src/index.ts <命令>',
      '',
      '  init       检查目录、加载规则、初始化 data/twin.db',
      '  serve      启动只监听 127.0.0.1 的 Console',
      '  demo       在临时 git 仓库里跑一遍「需求 → 澄清 → 计划 → 开发 → 检查 → 报告」',
      '  status     列出所有任务',
      '  selfcheck  运行安全网和合并权限自检',
      '',
    ].join('\n'),
  );
}

async function init(): Promise<void> {
  const project = resolveProject(root);
  ensureProjectDirs(project.paths);
  mkdirSync(join(root, 'proposals'), { recursive: true });
  const proposalIndex = join(root, 'proposals', 'README.md');
  if (!existsSync(proposalIndex)) {
    writeFileSync(proposalIndex, '# 规则与立场修改提案\n\n分身起草的规则、立场、persona 修改放在这里，由本人审核后合入。\n', 'utf8');
  }
  const rules = loadRules(project.paths.rulesDir);
  const twin = new Twin(project);
  try {
    await twin.init();
    process.stdout.write(
      [
        '初始化完成。',
        `规则：${rules.rules.size} 条（${rules.files.length} 个文件）`,
        `数据库：${project.paths.dbPath}`,
        `执行日志：${project.paths.logsDir}`,
        `Console 口令：${project.config.console.password}`,
        '',
      ].join('\n'),
    );
  } finally {
    twin.close();
  }
}

async function serve(): Promise<void> {
  const project = resolveProject(root);
  const twin = new Twin(project);
  await twin.init();
  const consoleServer = new ConsoleServer(twin);
  const info = await consoleServer.listen();
  process.stdout.write(
    [
      `Console 已启动：${info.url}`,
      `登录口令：${project.config.console.password}`,
      `执行日志：${project.paths.logsDir}`,
      '',
      '按 Ctrl+C 停止。',
      '',
    ].join('\n'),
  );
  const shutdown = async () => {
    await consoleServer.close();
    twin.close();
    process.exit(0);
  };
  process.on('SIGINT', () => void shutdown());
  process.on('SIGTERM', () => void shutdown());

  // 每日自检与日志保留清理（8.5、6.5）。任务未关闭时不删。
  const daily = setInterval(() => {
    void twin.runSelfCheck();
    twin.journal.prune(project.config.journal.retentionDays, (taskId) => {
      const task = twin.store.getTask(taskId);
      return task !== null && task.status !== 'closed' && task.status !== 'cancelled';
    });
  }, 24 * 60 * 60 * 1000);
  daily.unref();
}

async function status(): Promise<void> {
  const project = resolveProject(root);
  const twin = new Twin(project);
  try {
    const tasks = twin.store.listTasks();
    if (tasks.length === 0) {
      process.stdout.write('还没有任务。\n');
      return;
    }
    for (const task of tasks) {
      process.stdout.write(`${task.taskId}\t${task.status}\t${task.requesterId}\t${task.title}\n`);
    }
  } finally {
    twin.close();
  }
}

async function selfcheck(): Promise<void> {
  const project = resolveProject(root);
  const twin = new Twin(project);
  try {
    await twin.runSelfCheck();
    for (const check of twin.store.latestSelfChecks()) {
      process.stdout.write(`${check.kind}\t${check.ok ? 'ok' : 'FAILED'}\t${JSON.stringify(check.detail)}\n`);
    }
  } finally {
    twin.close();
  }
}

async function demo(): Promise<void> {
  const demoRoot = mkdtempSync(join(tmpdir(), 'someone-else-demo-'));
  const repo = join(demoRoot, 'repo');
  mkdirSync(repo, { recursive: true });
  runGit(['init', '-b', 'main'], repo);
  runGit(['config', 'user.name', 'Demo Owner'], repo);
  runGit(['config', 'user.email', 'demo@example.test'], repo);
  writeFileSync(join(repo, 'README.md'), '# 订单中心（演示仓库）\n', 'utf8');
  writeFileSync(
    join(repo, 'deploy.js'),
    "console.log('TWIN_TEST_URL=http://127.0.0.1:8080/test/orders');\n",
    'utf8',
  );
  runGit(['add', '-A'], repo);
  runGit(['commit', '-m', 'init demo'], repo);

  cpSync(join(root, 'rules'), join(demoRoot, 'rules'), { recursive: true });
  cpSync(join(root, 'persona'), join(demoRoot, 'persona'), { recursive: true });
  cpSync(join(root, 'owner.md'), join(demoRoot, 'owner.md'));
  mkdirSync(join(demoRoot, 'config'), { recursive: true });
  writeFileSync(
    join(demoRoot, 'config', 'twin.yaml'),
    [
      'repo:',
      `  path: '${repo.replace(/\\/g, '/')}'`,
      '  main_branch: main',
      '  platform: none',
      '  push_remote_branch: false',
      "  owner: 'demo'",
      "  agent_account: ''",
      '',
      `worktrees_dir: '${join(demoRoot, 'worktrees').replace(/\\/g, '/')}'`,
      "test_deploy_command: 'node deploy.js'",
      'plan_gate: auto',
      '',
      'console:',
      '  simulate: true',
      '',
      'runner:',
      '  provider: faux',
      '',
    ].join('\n'),
    'utf8',
  );

  const project = resolveProject(demoRoot, { TWIN_CONSOLE_PASSWORD: 'demo' });
  const twin = new Twin(project, { TWIN_CONSOLE_PASSWORD: 'demo' });
  try {
    process.stdout.write(`演示目录：${demoRoot}\n\n`);
    const task = await twin.submitRequirement({
      title: '订单导出 Excel',
      requesterId: 'alice',
      channel: 'console_simulated',
      text: '订单导出要加个 Excel，月底对账要用。',
    });
    process.stdout.write(`1. 收到需求，任务 ${task.taskId}，状态 ${task.status}\n`);
    const ask = twin.store.listOutbox(task.taskId).find((message) => message.kind === 'ask_requester');
    if (ask) process.stdout.write(`\n分身发给同事：\n---\n${ask.voicedText ?? ask.text}\n---\n`);
    const delivered = await twin.requesterReply(task.taskId, 'A');
    process.stdout.write(`\n2. 同事回复「A」，任务状态 ${delivered.status}\n`);
    process.stdout.write(`   分支 ${delivered.branch}，HEAD ${delivered.headCommit}\n`);
    process.stdout.write(`   测试环境 ${delivered.testEnvUrl ?? '（未配置）'}\n`);
    const report = twin.store.latestReport(task.taskId);
    if (report) {
      process.stdout.write(`   报告 ${join(project.paths.logsDir, report.path)}\n`);
      const markdown = readFileSync(join(project.paths.logsDir, report.path), 'utf8');
      process.stdout.write(`\n--- 修改项报告（节选）---\n${markdown.slice(0, 1800)}\n`);
    }
  } finally {
    twin.close();
  }
}

function runGit(args: string[], cwd: string): void {
  const result = spawnSync('git', args, { cwd, encoding: 'utf8' });
  if (result.status !== 0) {
    throw new Error(`git ${args.join(' ')} 失败：${result.stderr}`);
  }
}
