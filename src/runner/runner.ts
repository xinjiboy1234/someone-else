import type { CandidateQuestion, Plan } from '../core/types.ts';
import type { Journal } from '../journal/journal.ts';
import type { RuleSet } from '../rules/types.ts';
import { normalizeCandidate } from '../questions/filter.ts';
import type { AgentProvider, AgentSubmission, ProviderResult, StageRequest } from './provider.ts';

export class RunnerError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'RunnerError';
  }
}

export interface RunnerDeps {
  provider: AgentProvider;
  journal: Journal;
  rules: RuleSet;
}

/** 单个阶段一次 agent run：调用 provider、校验提交格式、记录 model_call。 */
export class Runner {
  private readonly deps: RunnerDeps;

  constructor(deps: RunnerDeps) {
    this.deps = deps;
  }

  async run(request: StageRequest): Promise<ProviderResult> {
    const started = Date.now();
    const result = await this.deps.provider.runStage(request);
    validateSubmission(result.submission, request.phase);
    this.deps.journal.append({
      taskId: request.task.taskId,
      kind: 'model_call',
      phase: request.phase,
      data: {
        model: result.model,
        phase: request.phase,
        inputTokens: result.usage.inputTokens,
        outputTokens: result.usage.outputTokens,
        costUsd: result.usage.costUsd,
        durationMs: Date.now() - started,
        stopReason: result.stopReason,
        submissionKind: result.submission.kind,
      },
    });
    return result;
  }
}

export function validateSubmission(submission: AgentSubmission, phase: string): void {
  if (!submission || typeof submission !== 'object') throw new RunnerError('提交不是对象');
  const kind = (submission as { kind?: unknown }).kind;
  if (phase === 'clarify') {
    if (kind !== 'clarification_needed' && kind !== 'clarification_complete') {
      throw new RunnerError(`clarify 阶段的提交 kind 非法：${String(kind)}`);
    }
    if (kind === 'clarification_needed') {
      const value = submission as Extract<AgentSubmission, { kind: 'clarification_needed' }>;
      if (typeof value.restatement !== 'string') throw new RunnerError('clarification_needed 缺少 restatement');
      if (!Array.isArray(value.questions) || value.questions.length === 0) {
        throw new RunnerError('clarification_needed 必须带至少一个候选问题');
      }
      const normalized = value.questions.map((question) => normalizeCandidate(question as CandidateQuestion));
      (value as { questions: CandidateQuestion[] }).questions = normalized;
    }
    return;
  }
  if (phase === 'plan') {
    if (kind !== 'plan_ready') throw new RunnerError(`plan 阶段的提交 kind 非法：${String(kind)}`);
    const plan = (submission as { plan?: unknown }).plan;
    if (!isPlan(plan)) throw new RunnerError('plan_ready 的 plan 缺少 summary 或 steps');
    return;
  }
  if (phase === 'develop') {
    if (kind !== 'development_finished') throw new RunnerError(`develop 阶段的提交 kind 非法：${String(kind)}`);
    const value = submission as Extract<AgentSubmission, { kind: 'development_finished' }>;
    if (typeof value.summary !== 'string' || value.summary.trim() === '') {
      throw new RunnerError('development_finished 缺少 summary');
    }
    if (value.decisions !== undefined && !Array.isArray(value.decisions)) throw new RunnerError('decisions 必须是数组');
    if (value.assumptions !== undefined && !Array.isArray(value.assumptions)) throw new RunnerError('assumptions 必须是数组');
    return;
  }
  if (phase === 'explain') {
    if (kind !== 'explain') throw new RunnerError(`explain 阶段的提交 kind 非法：${String(kind)}`);
    if (typeof (submission as { section?: unknown }).section !== 'string') {
      throw new RunnerError('explain 缺少 section');
    }
    return;
  }
  throw new RunnerError(`未知阶段 ${phase}`);
}

function isPlan(value: unknown): value is Plan {
  if (typeof value !== 'object' || value === null) return false;
  const plan = value as Record<string, unknown>;
  if (typeof plan['summary'] !== 'string' || !Array.isArray(plan['steps'])) return false;
  return plan['steps'].every(
    (step) => typeof step === 'object' && step !== null && typeof (step as Record<string, unknown>)['id'] === 'string',
  );
}
