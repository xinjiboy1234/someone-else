import test from 'node:test';
import assert from 'node:assert/strict';
import { transition, canTransition } from '../src/core/state.ts';
import type { Task, TaskState } from '../src/core/types.ts';

function task(status: TaskState, overrides: Partial<Task> = {}): Task {
  return {
    taskId: 'T-0001',
    title: '订单导出',
    requesterId: 'alice',
    channel: 'console_simulated',
    status,
    planGate: 'wait',
    branch: null,
    baseCommit: null,
    headCommit: null,
    testEnvUrl: null,
    reportVersion: 0,
    createdAt: '',
    updatedAt: '',
    closedAt: null,
    ...overrides,
  };
}

test('需求到计划的正常路径', () => {
  const waiting = transition({
    task: task('planning'),
    type: 'plan_ready',
    actorKind: 'agent',
    actorId: 'runner',
    payload: { summary: '计划' },
  });
  assert.equal(waiting.next, 'awaiting_plan_approval');
  assert.ok(waiting.effects.some((effect) => effect.type === 'notify_owner'));

  const auto = transition({
    task: task('planning', { planGate: 'auto' }),
    type: 'plan_ready',
    actorKind: 'agent',
    actorId: 'runner',
    payload: { summary: '计划' },
  });
  assert.equal(auto.next, 'developing');
  assert.ok(auto.effects.some((effect) => effect.type === 'start_phase'));

  const approved = transition({
    task: task('awaiting_plan_approval'),
    type: 'plan_approved',
    actorKind: 'owner',
    actorId: 'owner',
    payload: {},
  });
  assert.equal(approved.next, 'developing');
});

test('检查失败一次回到开发，第二次转本人处理', () => {
  const first = transition({
    task: task('checking'),
    type: 'check_finished',
    actorKind: 'system',
    actorId: 'checks',
    payload: { ok: false, attempts: 1 },
  });
  assert.equal(first.next, 'developing');

  const second = transition({
    task: task('checking'),
    type: 'check_finished',
    actorKind: 'system',
    actorId: 'checks',
    payload: { ok: false, attempts: 2 },
  });
  assert.equal(second.next, 'awaiting_owner');
  assert.ok(second.effects.some((effect) => effect.type === 'notify_owner' && effect.level === 'blocking'));
});

test('交付生成报告并通知双方', () => {
  const result = transition({
    task: task('delivering'),
    type: 'delivered',
    actorKind: 'agent',
    actorId: 'runner',
    payload: { partial: false },
  });
  assert.equal(result.next, 'delivered');
  assert.deepEqual(
    result.effects.map((effect) => effect.type),
    ['outbox', 'notify_owner'],
  );
});

test('事件必须由正确的角色触发', () => {
  assert.throws(
    () =>
      transition({
        task: task('clarifying'),
        type: 'requirement_submitted',
        actorKind: 'requester',
        actorId: 'alice',
        payload: {},
      }),
    /不能直接 transition/,
  );
  assert.throws(
    () =>
      transition({
        task: task('delivered'),
        type: 'requester_replied',
        actorKind: 'requester',
        actorId: 'alice',
        payload: {},
      }),
    /当前状态 delivered/,
  );
  assert.throws(
    () =>
      transition({
        task: task('clarifying'),
        type: 'plan_approved',
        actorKind: 'agent',
        actorId: 'runner',
        payload: {},
      }),
    /不能由 agent/,
  );
});

test('合并后关闭，分身账号合并走安全事件', () => {
  const merged = transition({
    task: task('delivered'),
    type: 'merged',
    actorKind: 'platform',
    actorId: 'github',
    payload: { mergedBy: 'owner' },
  });
  assert.equal(merged.next, 'closed');

  const stopped = transition({
    task: task('delivered'),
    type: 'security_event',
    actorKind: 'platform',
    actorId: 'github',
    payload: { detail: 'mergedBy 是分身' },
  });
  assert.equal(stopped.next, 'stopped');
  assert.ok(stopped.effects.some((effect) => effect.type === 'notify_owner' && effect.level === 'blocking'));
});

test('状态查询接口', () => {
  assert.equal(canTransition('clarifying', 'requester_replied'), true);
  assert.equal(canTransition('closed', 'owner_stop'), false);
  assert.equal(canTransition('developing', 'check_finished'), false);
});
