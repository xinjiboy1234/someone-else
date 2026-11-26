/**
 * runner 子进程入口：只挂载 worktree、不访问数据库。
 * 用一次 stdin/stdout 交换完成一个阶段，方便放进容器后只读挂载 scope.repos。
 *
 * 请求：
 * { task, phase, worktree, round, lastReply?, plan?, rulesDir, logsDir, provider? }
 * 响应：
 * { ok: true, result } | { ok: false, error }
 */
import { readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { loadRules } from '../rules/load.ts';
import { Journal } from '../journal/journal.ts';
import { buildStagePrompt } from './prompt.ts';
import { FauxProvider, CommandProvider, type AgentProvider, type StageRequest } from './provider.ts';
import { ToolHost } from './toolhost.ts';
import { Runner } from './runner.ts';
import type { Task } from '../core/types.ts';

export interface ChildRequest {
  task: Task;
  phase: StageRequest['phase'];
  worktree: string;
  round: number;
  lastReply?: string;
  plan?: StageRequest['plan'];
  rulesDir: string;
  logsDir: string;
  provider?: 'faux' | 'command';
  command?: string;
}

export async function runChild(request: ChildRequest): Promise<{ ok: true; result: unknown } | { ok: false; error: string }> {
  try {
    const rules = loadRules(request.rulesDir);
    const journal = new Journal(request.logsDir);
    const tools = new ToolHost({
      root: request.worktree,
      rules,
      journal,
      taskId: request.task.taskId,
      phase: request.phase,
    });
    let provider: AgentProvider;
    if (request.provider === 'command') {
      provider = new CommandProvider({ command: request.command ?? '' });
    } else {
      provider = new FauxProvider();
    }
    const prompt = buildStagePrompt({
      task: request.task,
      phase: request.phase,
      rules,
      params: rules.params,
      round: request.round,
      lastReply: request.lastReply,
      plan: request.plan ?? null,
      worktree: request.worktree,
    });
    const runner = new Runner({ provider, journal, rules });
    const result = await runner.run({
      task: request.task,
      phase: request.phase,
      worktree: request.worktree,
      prompt,
      round: request.round,
      lastReply: request.lastReply,
      plan: request.plan ?? null,
      tools,
    });
    return { ok: true, result };
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : String(error) };
  }
}

async function main(): Promise<void> {
  const input = readFileSync(0, 'utf8');
  let request: ChildRequest;
  try {
    request = JSON.parse(input) as ChildRequest;
  } catch {
    process.stdout.write(`${JSON.stringify({ ok: false, error: 'stdin 不是合法 JSON' })}\n`);
    return;
  }
  const result = await runChild(request);
  process.stdout.write(`${JSON.stringify(result)}\n`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  await main();
}
