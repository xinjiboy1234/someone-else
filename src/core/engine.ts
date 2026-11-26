import { nowIso } from '../util/misc.ts';
import type { TwinDb } from './db.ts';
import type { Store } from './store.ts';
import { transition } from './state.ts';
import {
  StateError,
  type ActorKind,
  type DecisionLevel,
  type Effect,
  type EventType,
  type Plan,
  type StoredEvent,
  type Task,
  type TaskState,
} from './types.ts';
import type { Journal } from '../journal/journal.ts';
import { JournalWriteError } from '../journal/journal.ts';
import type { RuleSet } from '../rules/types.ts';

export interface EngineDeps {
  db: TwinDb;
  store: Store;
  journal: Journal;
  rules: RuleSet;
  onBlocking?: (taskId: string | null, detail: string) => void;
}

export interface SubmitRequirementInput {
  title: string;
  requesterId: string;
  channel: string;
  text: string;
  planGate?: 'auto' | 'wait';
  baseCommit?: string | null;
  via?: string;
}

export interface ApplyOutcome {
  task: Task;
  event: StoredEvent;
  effects: Effect[];
}

/**
 * 事件入口。所有状态变化都经过这里：先校验状态机，再在同一个事务里
 * 写 event、更新 task、写 questions/reports/outbox 关联记录，最后提交。
 * 执行日志文件先写、再提交事务；日志写失败时任务暂停，不继续做副作用。
 */
export class TwinEngine {
  private readonly deps: EngineDeps;

  constructor(deps: EngineDeps) {
    this.deps = deps;
  }

  submitRequirement(input: SubmitRequirementInput): ApplyOutcome {
    const planGate = input.planGate ?? 'wait';
    try {
      return this.deps.db.transaction(() => {
        const task = this.deps.store.createTask({
          title: input.title,
          requesterId: input.requesterId,
          channel: input.channel,
          planGate,
          baseCommit: input.baseCommit ?? null,
        });
        const event = this.deps.store.appendEvent(task.taskId, 'requirement_submitted', 'requester', input.requesterId, {
          text: input.text,
          via: input.via ?? input.channel,
          title: input.title,
          plan_gate: planGate,
        });
        const record = this.deps.journal.append({
          taskId: task.taskId,
          kind: 'inbound',
          data: { eventType: 'requirement_submitted', actor: input.requesterId, text: input.text, via: input.via },
        });
        this.deps.store.updateJournalHead(task.taskId, record.seq, record.hash, this.deps.journal.size(task.taskId));
        const effects: Effect[] = [{ type: 'start_phase', phase: 'clarify' }];
        return { task, event, effects };
      });
    } catch (error) {
      if (error instanceof JournalWriteError) {
        this.deps.onBlocking?.(null, `执行日志写入失败，需求未落库：${error.message}`);
      }
      throw error;
    }
  }

  applyEvent(
    taskId: string,
    type: EventType,
    payload: Record<string, unknown>,
    actor: { kind: ActorKind; id: string },
  ): ApplyOutcome {
    const task = this.deps.store.requireTask(taskId);
    const result = transition({ task, type, actorKind: actor.kind, actorId: actor.id, payload });
    const effects = result.effects;

    // 先把需要写日志的 outbox 文本找出来；缺文本就直接拒绝，不产生半截事务。
    const outboxEffects = effects.filter((effect): effect is Extract<Effect, { type: 'outbox' }> => effect.type === 'outbox');
    for (const effect of outboxEffects) {
      if (!typeHasMessage(effect.kind, payload)) {
        throw new StateError(`事件 ${type} 需要 payload.message 作为发给对方的内容`);
      }
    }

    try {
      return this.deps.db.transaction(() => {
        const event = this.deps.store.appendEvent(taskId, type, actor.kind, actor.id, payload);
        const updates: Parameters<Store['updateTask']>[1] = { status: result.next };
        if (effects.some((effect) => effect.type === 'close_task')) updates.closedAt = nowIso();
        applyTaskFields(this.deps.store, task, type, payload, updates);

        this.deps.store.updateTask(taskId, updates);

        for (const effect of outboxEffects) {
          this.deps.store.addOutbox({
            taskId,
            kind: effect.kind,
            channel: task.channel,
            recipient: task.requesterId,
            text: outboxText(effect.kind, payload),
          });
        }

        applyDecisionAnswers(this.deps.store, type, payload);

        const record = this.deps.journal.append({
          taskId,
          kind: 'transition',
          data: {
            eventType: type,
            from: task.status,
            to: result.next,
            actor,
            effects: effects.map((effect) => effect.type),
            payload: summarizePayload(type, payload),
          },
        });
        this.deps.store.updateJournalHead(taskId, record.seq, record.hash, this.deps.journal.size(taskId));

        return { task: this.deps.store.requireTask(taskId), event, effects };
      });
    } catch (error) {
      if (error instanceof JournalWriteError) {
        this.pauseForJournalFailure(task, error);
      }
      throw error;
    }
  }

  replayStatus(events: readonly StoredEvent[]): TaskState {
    let state: TaskState = 'clarifying';
    const first = events.find((event) => event.type === 'requirement_submitted');
    const planGate = first?.payload['plan_gate'] === 'auto' ? 'auto' : 'wait';
    for (const event of events) {
      if (event.type === 'requirement_submitted') {
        state = 'clarifying';
        continue;
      }
      const fake = fakeTask(state, planGate);
      try {
        state = transition({
          task: fake,
          type: event.type,
          actorKind: event.actorKind,
          actorId: event.actorId,
          payload: event.payload,
        }).next;
      } catch {
        // 重放遇到不合法事件时停在最后合法状态，便于定位断点。
        break;
      }
    }
    return state;
  }

  listQuestions(taskId: string) {
    return this.deps.store.listQuestions(taskId);
  }

  private pauseForJournalFailure(task: Task, error: JournalWriteError): void {
    try {
      this.deps.store.updateTask(task.taskId, { status: 'awaiting_owner' });
    } catch {
      // 数据库也可能不可用；至少不要继续调用工具。
    }
    try {
      this.deps.journal.append({
        taskId: null,
        kind: 'error',
        data: { module: 'journal', message: error.message, pausedTask: task.taskId },
      });
    } catch {
      // 日志系统已失败，不能再用它报错。
    }
    this.deps.onBlocking?.(task.taskId, `执行日志写入失败，任务 ${task.taskId} 已暂停`);
  }
}

function outboxText(kind: string, payload: Record<string, unknown>): string {
  void kind;
  const message = payload['message'];
  if (typeof message !== 'string' || message.trim() === '') {
    throw new StateError('outbox 需要 payload.message');
  }
  return message;
}

function typeHasMessage(kind: string, payload: Record<string, unknown>): boolean {
  void kind;
  return typeof payload['message'] === 'string' && payload['message'].trim() !== '';
}

function applyTaskFields(
  store: Store,
  task: Task,
  type: EventType,
  payload: Record<string, unknown>,
  updates: Parameters<Store['updateTask']>[1],
): void {
  switch (type) {
    case 'plan_ready': {
      const plan = payload['plan'];
      if (isPlan(plan)) store.savePlan(task.taskId, plan);
      break;
    }
    case 'development_finished': {
      if (typeof payload['branch'] === 'string') updates.branch = payload['branch'];
      if (typeof payload['base_commit'] === 'string') updates.baseCommit = payload['base_commit'];
      if (typeof payload['head_commit'] === 'string') updates.headCommit = payload['head_commit'];
      recordDecisions(store, task.taskId, payload);
      break;
    }
    case 'deploy_finished': {
      if (typeof payload['url'] === 'string' && payload['url'] !== '') updates.testEnvUrl = payload['url'];
      break;
    }
    case 'delivered': {
      if (typeof payload['report_version'] === 'number') updates.reportVersion = payload['report_version'];
      break;
    }
    default:
      break;
  }
}

function recordDecisions(store: Store, taskId: string, payload: Record<string, unknown>): void {
  const decisions = payload['decisions'];
  if (Array.isArray(decisions)) {
    for (const entry of decisions) {
      if (!isRecord(entry)) continue;
      const level = entry['level'];
      if (level !== 'L0' && level !== 'L1' && level !== 'L2' && level !== 'L3') continue;
      store.addDecision({
        taskId,
        level: level as DecisionLevel,
        ruleId: typeof entry['rule_id'] === 'string' ? entry['rule_id'] : null,
        question: String(entry['question'] ?? ''),
        chosen: String(entry['chosen'] ?? ''),
        status: entry['status'] === 'stopped' ? 'stopped' : entry['level'] === 'L2' ? 'pending_confirm' : 'confirmed',
        source: entry['source'] === 'assumption' ? 'assumption' : 'decision',
        commitRef: typeof entry['commit_ref'] === 'string' ? entry['commit_ref'] : null,
        revertHint: typeof entry['revert_hint'] === 'string' ? entry['revert_hint'] : null,
      });
    }
  }
  const assumptions = payload['assumptions'];
  if (Array.isArray(assumptions)) {
    for (const entry of assumptions) {
      if (!isRecord(entry)) continue;
      store.addDecision({
        taskId,
        level: 'L1',
        ruleId: typeof entry['rule_id'] === 'string' ? entry['rule_id'] : 'CLR-012',
        question: String(entry['question'] ?? entry['item'] ?? ''),
        chosen: String(entry['chosen'] ?? entry['value'] ?? ''),
        status: 'confirmed',
        source: 'assumption',
        commitRef: null,
        revertHint: null,
      });
    }
  }
}

function applyDecisionAnswers(store: Store, type: EventType, payload: Record<string, unknown>): void {
  if (type !== 'decisions_answered') return;
  const answers = payload['decisions'];
  if (!Array.isArray(answers)) return;
  for (const entry of answers) {
    if (!isRecord(entry)) continue;
    const decisionId = entry['decision_id'];
    if (typeof decisionId !== 'number') continue;
    const action = entry['action'];
    if (action === 'exclude') {
      store.setDecisionStatus(decisionId, 'excluded');
    } else if (action === 'change') {
      store.setDecisionStatus(decisionId, 'pending_confirm', typeof entry['chosen'] === 'string' ? entry['chosen'] : undefined);
    } else {
      store.setDecisionStatus(decisionId, 'confirmed');
    }
  }
}

function summarizePayload(type: EventType, payload: Record<string, unknown>): Record<string, unknown> {
  if (type === 'requirement_submitted' || type === 'requester_replied') {
    return { text: payload['text'] };
  }
  if (type === 'clarification_needed') {
    return { questions: Array.isArray(payload['questions']) ? payload['questions'].length : 0 };
  }
  if (type === 'plan_ready') {
    return { planSummary: isRecord(payload['plan']) ? payload['plan']['summary'] : undefined };
  }
  return {};
}

function isPlan(value: unknown): value is Plan {
  if (!isRecord(value)) return false;
  if (typeof value['summary'] !== 'string') return false;
  if (!Array.isArray(value['steps'])) return false;
  return value['steps'].every(
    (step) => isRecord(step) && typeof step['id'] === 'string' && typeof step['title'] === 'string',
  );
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function fakeTask(state: TaskState, planGate: 'auto' | 'wait'): Task {
  return {
    taskId: 'T-0000',
    title: '',
    requesterId: '',
    channel: '',
    status: state,
    planGate,
    branch: null,
    baseCommit: null,
    headCommit: null,
    testEnvUrl: null,
    reportVersion: 0,
    createdAt: '',
    updatedAt: '',
    closedAt: null,
  };
}
