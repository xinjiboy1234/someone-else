import { spawn } from 'node:child_process';
import type { CandidateQuestion, Plan, Task } from '../core/types.ts';
import type { ToolHost } from './toolhost.ts';
import { sanitizeEnv } from '../deploy/deployer.ts';

export type AgentSubmission =
  | {
      kind: 'clarification_needed';
      restatement: string;
      questions: CandidateQuestion[];
      fallbackPlan?: string;
    }
  | { kind: 'clarification_complete' }
  | { kind: 'plan_ready'; plan: Plan }
  | {
      kind: 'development_finished';
      summary: string;
      decisions?: Array<Record<string, unknown>>;
      assumptions?: Array<Record<string, unknown>>;
      changes?: string;
    }
  | { kind: 'explain'; section: string };

export interface StageRequest {
  task: Task;
  phase: 'clarify' | 'plan' | 'develop' | 'explain';
  worktree: string;
  prompt: string;
  round: number;
  lastReply?: string;
  feedback?: string;
  plan?: Plan | null;
  tools: ToolHost;
}

export interface ProviderResult {
  submission: AgentSubmission;
  model: string;
  usage: { inputTokens: number; outputTokens: number; costUsd: number };
  stopReason: string;
}

export interface AgentProvider {
  readonly name: string;
  runStage(request: StageRequest): Promise<ProviderResult>;
}

/**
 * 不调用模型时用的确定性代理，只用于开发、演示和测试。
 * 它遵守同一套工具沙箱和提交格式，方便在没有真实模型时跑通全流程。
 */
export class FauxProvider implements AgentProvider {
  readonly name = 'faux';

  async runStage(request: StageRequest): Promise<ProviderResult> {
    const usage = { inputTokens: 0, outputTokens: 0, costUsd: 0 };
    if (request.phase === 'clarify') {
      if (request.round > 1) {
        return { submission: { kind: 'clarification_complete' }, model: this.name, usage, stopReason: 'end_turn' };
      }
      const questions: CandidateQuestion[] = [
        {
          text: '金额含不含税？',
          options: ['含税', '不含税'],
          recommended: '含税',
          reason: '和对账单一致',
          kind: 'requirement',
          visibleToRequester: true,
          costIfWrong: 'high',
          searched: ['README.md', 'src/orders/export.ts'],
          fromLastReply: false,
        },
        {
          text: '文件名沿用 CSV 的规则吗？',
          options: ['沿用', '自定义'],
          recommended: '沿用',
          reason: '和现有导出保持一致',
          kind: 'requirement',
          visibleToRequester: true,
          costIfWrong: 'low',
          searched: ['README.md'],
          fromLastReply: false,
        },
      ];
      return {
        submission: {
          kind: 'clarification_needed',
          restatement: '订单列表加一个导出 Excel 的按钮，字段和现在的 CSV 一样',
          questions,
          fallbackPlan: '现在 CSV 的做法',
        },
        model: this.name,
        usage,
        stopReason: 'end_turn',
      };
    }
    if (request.phase === 'plan') {
      return {
        submission: {
          kind: 'plan_ready',
          plan: {
            summary: '复用现有订单筛选和 CSV 导出逻辑，新增 Excel 导出接口和按钮',
            steps: [
              { id: 'S1', title: '新增 Excel 导出接口', detail: '与 CSV 接口参数一致', files: ['src/orders/export.ts'] },
              { id: 'S2', title: '列表页加导出按钮', detail: '复用现有权限和筛选条件', files: ['src/orders/export.ts'] },
            ],
            confirmed: [{ item: '金额按含税口径', quote: 'A（含税）' }],
            assumptions: ['文件名沿用 orders-<日期>.xlsx'],
          },
        },
        model: this.name,
        usage,
        stopReason: 'end_turn',
      };
    }
    if (request.phase === 'develop') {
      const write = request.tools.invoke('write_file', {
        path: 'src/orders/export.ts',
        content:
          "export function exportOrdersToExcel(orders: readonly unknown[]): { rows: number } {\n  return { rows: orders.length };\n}\n",
      });
      if (!write.ok) {
        return {
          submission: {
            kind: 'development_finished',
            summary: `写入失败：${write.error ?? 'unknown'}`,
            decisions: [],
            assumptions: [],
            changes: '',
          },
          model: this.name,
          usage,
          stopReason: 'tool_error',
        };
      }
      return {
        submission: {
          kind: 'development_finished',
          summary: '已新增 Excel 导出函数并复用现有筛选',
          decisions: [
            {
              level: 'L2',
              rule_id: 'RISK-023',
              question: '新增导出函数',
              chosen: '与 CSV 接口参数保持一致',
              revert_hint: '回退对应提交即可',
            },
          ],
          assumptions: [{ question: '文件名规则', chosen: '沿用 orders-<日期>.xlsx' }],
          changes: '在 `src/orders/export.ts` 中新增 `exportOrdersToExcel`，复用现有订单筛选结果；没有新增依赖。',
        },
        model: this.name,
        usage,
        stopReason: 'end_turn',
      };
    }
    return {
      submission: {
        kind: 'explain',
        section: '新增 `src/orders/export.ts`，把筛选后的订单转成 Excel 行，避免改动现有 CSV 路径。',
      },
      model: this.name,
      usage,
      stopReason: 'end_turn',
    };
  }
}

export interface CommandProviderOptions {
  command: string;
  timeoutMs?: number;
  modelName?: string;
}

/** 外部 agent 通过 stdin/stdout 交换一条 JSON；工具仍由本进程的 ToolHost 执行。 */
export class CommandProvider implements AgentProvider {
  readonly name = 'command';
  private readonly options: CommandProviderOptions;

  constructor(options: CommandProviderOptions) {
    this.options = options;
  }

  async runStage(request: StageRequest): Promise<ProviderResult> {
    if (this.options.command.trim() === '') throw new Error('runner.provider=command 但没有配置 command');
    const payload = JSON.stringify({
      type: 'stage',
      taskId: request.task.taskId,
      phase: request.phase,
      prompt: request.prompt,
      worktree: request.worktree,
      round: request.round,
      lastReply: request.lastReply ?? null,
      plan: request.plan ?? null,
    });
    const output = await new Promise<string>((resolve, reject) => {
      const child = spawn(this.options.command, {
        cwd: request.worktree,
        shell: true,
        env: { ...sanitizeEnv(process.env), TWIN_STAGE: request.phase, TWIN_TASK_ID: request.task.taskId },
        windowsHide: true,
        stdio: ['pipe', 'pipe', 'pipe'],
      });
      const chunks: string[] = [];
      const errors: string[] = [];
      const timer = setTimeout(() => {
        child.kill('SIGTERM');
        reject(new Error('外部 agent 超时'));
      }, this.options.timeoutMs ?? 600_000);
      child.stdout.on('data', (chunk: Buffer) => chunks.push(chunk.toString('utf8')));
      child.stderr.on('data', (chunk: Buffer) => errors.push(chunk.toString('utf8')));
      child.on('error', (error) => {
        clearTimeout(timer);
        reject(error);
      });
      child.on('close', (code) => {
        clearTimeout(timer);
        if (code !== 0) reject(new Error(`外部 agent 退出码 ${code}：${errors.join('').slice(0, 2000)}`));
        else resolve(chunks.join(''));
      });
      child.stdin.write(payload);
      child.stdin.end();
    });
    const parsed = parseLastJson(output);
    if (!isRecord(parsed) || !isRecord(parsed['submission'])) {
      throw new Error('外部 agent 没有返回 {submission}');
    }
    return {
      submission: parsed['submission'] as unknown as AgentSubmission,
      model: typeof parsed['model'] === 'string' ? parsed['model'] : this.options.modelName ?? 'command',
      usage: {
        inputTokens: numberOr(parsed['inputTokens']),
        outputTokens: numberOr(parsed['outputTokens']),
        costUsd: numberOr(parsed['costUsd']),
      },
      stopReason: typeof parsed['stopReason'] === 'string' ? parsed['stopReason'] : 'end_turn',
    };
  }
}

function parseLastJson(text: string): unknown {
  const lines = text.split('\n').map((line) => line.trim()).filter(Boolean);
  for (let i = lines.length - 1; i >= 0; i--) {
    try {
      return JSON.parse(lines[i]!);
    } catch {
      continue;
    }
  }
  throw new Error('外部 agent 输出中没有合法 JSON');
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function numberOr(value: unknown): number {
  return typeof value === 'number' ? value : 0;
}
