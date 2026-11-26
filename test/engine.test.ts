import test from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { rmSync, writeFileSync } from 'node:fs';
import { TwinDb } from '../src/core/db.ts';
import { Store } from '../src/core/store.ts';
import { TwinEngine } from '../src/core/engine.ts';
import { Journal, JournalWriteError } from '../src/journal/journal.ts';
import { loadRules } from '../src/rules/load.ts';
import { tempRoot, workspace } from './helpers.ts';

function setup() {
  const logs = join(tempRoot('twin-engine-'), 'logs');
  const db = new TwinDb(':memory:');
  const store = new Store(db);
  const journal = new Journal(logs, []);
  const rules = loadRules(join(workspace, 'rules'));
  let blocking = '';
  const engine = new TwinEngine({
    db,
    store,
    journal,
    rules,
    onBlocking: (_taskId, detail) => {
      blocking = detail;
    },
  });
  return { db, store, journal, engine, logs, getBlocking: () => blocking };
}

test('日志写失败时事务回滚并暂停任务', () => {
  const ctx = setup();
  const out = ctx.engine.submitRequirement({
    title: '导出',
    requesterId: 'alice',
    channel: 'console_simulated',
    text: '导出 Excel',
    planGate: 'auto',
  });
  const taskId = out.task.taskId;
  // 把任务日志目录换成同名文件，下一次 append 必然失败。
  rmSync(join(ctx.logs, taskId), { recursive: true, force: true });
  writeFileSync(join(ctx.logs, taskId), 'blocked');
  assert.throws(
    () =>
      ctx.engine.applyEvent(
        taskId,
        'requester_replied',
        { text: 'A' },
        { kind: 'requester', id: 'alice' },
      ),
    JournalWriteError,
  );
  assert.equal(ctx.store.requireTask(taskId).status, 'awaiting_owner');
  assert.equal(ctx.store.listEvents(taskId).length, 1, '失败的事件不应落库');
  assert.match(ctx.getBlocking(), /日志写入失败/);
});

test('从事件重放得到一致的状态', () => {
  const ctx = setup();
  const out = ctx.engine.submitRequirement({
    title: '导出',
    requesterId: 'alice',
    channel: 'console_simulated',
    text: '导出 Excel',
    planGate: 'auto',
  });
  const taskId = out.task.taskId;
  const agent = { kind: 'agent' as const, id: 'runner' };
  ctx.engine.applyEvent(taskId, 'clarification_complete', {}, agent);
  ctx.engine.applyEvent(
    taskId,
    'plan_ready',
    { plan: { summary: '计划', steps: [{ id: 'S1', title: '改代码' }] }, summary: '计划' },
    agent,
  );
  ctx.engine.applyEvent(taskId, 'development_finished', { head_commit: 'abc' }, agent);
  ctx.engine.applyEvent(taskId, 'check_finished', { ok: true }, { kind: 'system', id: 'checks' });
  ctx.engine.applyEvent(taskId, 'deploy_finished', { ok: true }, { kind: 'system', id: 'deploy' });
  ctx.engine.applyEvent(
    taskId,
    'delivered',
    { partial: false, message: '好了' },
    agent,
  );
  const events = ctx.store.listEvents(taskId);
  assert.equal(ctx.store.requireTask(taskId).status, 'delivered');
  assert.equal(ctx.engine.replayStatus(events), 'delivered');
});
