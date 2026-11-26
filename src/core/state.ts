import {
  StateError,
  TERMINAL_STATES,
  PAUSED_STATES,
  type ActorKind,
  type EventType,
  type TaskState,
  type TransitionInput,
  type TransitionResult,
} from './types.ts';

/**
 * 状态机是纯函数：给定当前状态、事件和载荷，返回下一个状态和要执行的副作用。
 * 所有「谁能发什么事件」「什么时候能发」的判断都在这里，存储层只负责落库。
 */

const ACTORS: Record<EventType, readonly ActorKind[]> = {
  requirement_submitted: ['requester'],
  requester_replied: ['requester'],
  clarification_needed: ['agent'],
  clarification_complete: ['agent'],
  plan_ready: ['agent'],
  plan_approved: ['owner'],
  plan_rejected: ['owner'],
  development_finished: ['agent'],
  check_finished: ['system'],
  deploy_finished: ['system'],
  delivered: ['agent', 'system'],
  decisions_answered: ['owner'],
  merged: ['platform'],
  owner_stop: ['owner'],
  owner_takeover: ['owner'],
  owner_resume: ['owner'],
  owner_cancel: ['owner'],
  error: ['system', 'agent'],
  security_event: ['system', 'platform'],
};

export function assertActor(input: TransitionInput): void {
  const allowed = ACTORS[input.type];
  if (!allowed.includes(input.actorKind)) {
    throw new StateError(`事件 ${input.type} 不能由 ${input.actorKind} 触发（允许：${allowed.join(', ')}）`);
  }
}

export function transition(input: TransitionInput): TransitionResult {
  assertActor(input);
  const { task, type, payload } = input;
  const state = task.status;
  if (TERMINAL_STATES.includes(state)) {
    throw new StateError(`任务 ${task.taskId} 已结束（${state}），不能处理 ${type}`);
  }

  switch (type) {
    case 'requester_replied':
      requireState(state, ['clarifying'], type);
      return { next: 'clarifying', effects: [{ type: 'start_phase', phase: 'clarify' }] };

    case 'clarification_needed':
      requireState(state, ['clarifying'], type);
      return { next: 'clarifying', effects: [{ type: 'outbox', kind: 'ask_requester' }] };

    case 'clarification_complete':
      requireState(state, ['clarifying'], type);
      return { next: 'planning', effects: [{ type: 'start_phase', phase: 'plan' }] };

    case 'plan_ready': {
      requireState(state, ['planning'], type);
      const detail = stringField(payload, 'summary') ?? '计划已就绪';
      if (task.planGate === 'wait') {
        return {
          next: 'awaiting_plan_approval',
          effects: [{ type: 'notify_owner', level: 'info', detail }],
        };
      }
      return {
        next: 'developing',
        effects: [
          { type: 'notify_owner', level: 'info', detail },
          { type: 'start_phase', phase: 'develop' },
        ],
      };
    }

    case 'plan_approved':
      requireState(state, ['awaiting_plan_approval'], type);
      return { next: 'developing', effects: [{ type: 'start_phase', phase: 'develop' }] };

    case 'plan_rejected':
      requireState(state, ['awaiting_plan_approval'], type);
      return {
        next: 'clarifying',
        effects: [
          { type: 'start_phase', phase: 'clarify' },
          { type: 'notify_owner', level: 'info', detail: '计划被退回，重新澄清' },
        ],
      };

    case 'development_finished':
      requireState(state, ['developing'], type);
      return { next: 'checking', effects: [{ type: 'run_checks' }] };

    case 'check_finished': {
      requireState(state, ['checking'], type);
      if (payload['ok'] === true) {
        return { next: 'deploying', effects: [{ type: 'run_deploy' }] };
      }
      const attempts = numberField(payload, 'attempts') ?? 1;
      if (attempts >= 2) {
        return {
          next: 'awaiting_owner',
          effects: [
            {
              type: 'notify_owner',
              level: 'blocking',
              detail: '检查连续失败两次，需要本人处理',
            },
          ],
        };
      }
      return {
        next: 'developing',
        effects: [
          { type: 'start_phase', phase: 'develop' },
          { type: 'notify_owner', level: 'info', detail: '检查未通过，自行修复一次' },
        ],
      };
    }

    case 'deploy_finished': {
      requireState(state, ['deploying'], type);
      if (payload['ok'] === true) {
        return { next: 'delivering', effects: [{ type: 'generate_report', kind: 'delivered' }] };
      }
      return {
        next: 'awaiting_owner',
        effects: [
          {
            type: 'notify_owner',
            level: 'blocking',
            detail: '测试环境部署失败，需要本人处理',
          },
        ],
      };
    }

    case 'delivered': {
      requireState(state, ['delivering'], type);
      const partial = payload['partial'] === true;
      return {
        next: partial ? 'partial' : 'delivered',
        effects: [
          { type: 'outbox', kind: partial ? 'partial_notice' : 'delivered_notice' },
          {
            type: 'notify_owner',
            level: 'delivery',
            detail: partial ? '任务部分完成，报告已生成' : '任务已交付，等待本人合并',
          },
        ],
      };
    }

    case 'decisions_answered':
      requireState(state, ['delivered', 'partial', 'awaiting_owner'], type);
      return { next: 'developing', effects: [{ type: 'start_phase', phase: 'develop' }] };

    case 'merged':
      requireState(state, ['delivered', 'partial', 'awaiting_owner'], type);
      return {
        next: 'closed',
        effects: [
          { type: 'close_task' },
          { type: 'notify_owner', level: 'info', detail: '合并请求已合并，任务关闭' },
        ],
      };

    case 'owner_stop':
      requireActive(state, type);
      return {
        next: 'stopped',
        effects: [
          { type: 'cancel_phase' },
          { type: 'notify_owner', level: 'info', detail: '任务已叫停' },
        ],
      };

    case 'owner_takeover':
      requireActive(state, type);
      return {
        next: 'taken_over',
        effects: [
          { type: 'cancel_phase' },
          { type: 'notify_owner', level: 'info', detail: '本人已接手' },
        ],
      };

    case 'owner_resume':
      requireState(state, ['stopped', 'taken_over', 'awaiting_owner'], type);
      return task.branch
        ? { next: 'developing', effects: [{ type: 'start_phase', phase: 'develop' }] }
        : { next: 'clarifying', effects: [{ type: 'start_phase', phase: 'clarify' }] };

    case 'owner_cancel':
      requireActive(state, type);
      return {
        next: 'cancelled',
        effects: [
          { type: 'cancel_phase' },
          { type: 'close_task' },
          { type: 'notify_owner', level: 'info', detail: '任务已取消' },
        ],
      };

    case 'error': {
      requireActive(state, type);
      const detail = stringField(payload, 'message') ?? '执行出错';
      return {
        next: 'awaiting_owner',
        effects: [
          { type: 'cancel_phase' },
          { type: 'notify_owner', level: 'blocking', detail },
        ],
      };
    }

    case 'security_event': {
      const detail = stringField(payload, 'detail') ?? '安全事件，任务已停止';
      return {
        next: 'stopped',
        effects: [
          { type: 'cancel_phase' },
          { type: 'notify_owner', level: 'blocking', detail },
        ],
      };
    }

    case 'requirement_submitted':
      throw new StateError('需求提交由 TwinEngine.submitRequirement 处理，不能直接 transition');

    default: {
      const exhaustive: never = type;
      throw new StateError(`未知事件 ${String(exhaustive)}`);
    }
  }
}

export function canTransition(state: TaskState, type: EventType): boolean {
  try {
    transition({
      task: {
        taskId: 'T-0000',
        title: '',
        requesterId: '',
        channel: '',
        status: state,
        planGate: 'wait',
        branch: null,
        baseCommit: null,
        headCommit: null,
        testEnvUrl: null,
        reportVersion: 0,
        createdAt: '',
        updatedAt: '',
        closedAt: null,
      },
      type,
      actorKind: ACTORS[type][0]!,
      actorId: '',
      payload: {},
    });
    return true;
  } catch {
    return false;
  }
}

export function allowedEvents(state: TaskState): EventType[] {
  return (Object.keys(ACTORS) as EventType[]).filter((type) => {
    if (type === 'requirement_submitted') return false;
    return canTransition(state, type);
  });
}

function requireState(state: TaskState, allowed: readonly TaskState[], type: EventType): void {
  if (!allowed.includes(state)) {
    throw new StateError(`当前状态 ${state} 不接受事件 ${type}（允许：${allowed.join(', ')}）`);
  }
}

function requireActive(state: TaskState, type: EventType): void {
  if (TERMINAL_STATES.includes(state)) {
    throw new StateError(`当前状态 ${state} 不接受事件 ${type}`);
  }
  if (!PAUSED_STATES.includes(state) && !['clarifying', 'planning', 'awaiting_plan_approval', 'developing', 'checking', 'deploying', 'delivering', 'delivered', 'partial'].includes(state)) {
    throw new StateError(`当前状态 ${state} 不接受事件 ${type}`);
  }
}

function stringField(payload: Record<string, unknown>, key: string): string | undefined {
  const value = payload[key];
  return typeof value === 'string' ? value : undefined;
}

function numberField(payload: Record<string, unknown>, key: string): number | undefined {
  const value = payload[key];
  return typeof value === 'number' ? value : undefined;
}
