import test from 'node:test';
import assert from 'node:assert/strict';
import { Twin } from '../src/core/twin.ts';
import { makeProject } from './helpers.ts';

test('从需求到交付的完整确定性流程', async () => {
  const ctx = makeProject({ planGate: 'auto' });
  const twin = new Twin(ctx.project, { TWIN_CONSOLE_PASSWORD: 'test' });
  try {
    const task = await twin.submitRequirement({
      title: '订单导出 Excel',
      requesterId: 'alice',
      channel: 'console_simulated',
      text: '订单导出要加个 Excel',
    });
    assert.equal(task.status, 'clarifying');
    assert.ok(task.branch);
    assert.match(task.branch!, /^twin\/T-\d+$/);

    const questions = twin.store.listQuestions(task.taskId);
    assert.ok(questions.some((question) => question.status === 'sent'));
    assert.ok(questions.some((question) => question.status === 'filtered' && question.filterReason === 'low_cost'));
    const ask = twin.store.listOutbox(task.taskId).find((message) => message.kind === 'ask_requester');
    assert.ok(ask);
    assert.equal(ask!.status, 'sent');

    const delivered = await twin.requesterReply(task.taskId, 'A');
    assert.equal(delivered.status, 'delivered');
    assert.ok(delivered.headCommit);
    assert.equal(twin.store.listReports(task.taskId).length, 1);

    const decisions = twin.store.listDecisions(task.taskId);
    assert.ok(decisions.some((decision) => decision.level === 'L2' && decision.status === 'pending_confirm'));
    assert.ok(decisions.some((decision) => decision.source === 'assumption'));

    const notice = twin.store.listOutbox(task.taskId).find((message) => message.kind === 'delivered_notice');
    assert.ok(notice);
    assert.equal(notice!.status, 'sent');

    const journal = twin.journal.verify(task.taskId);
    assert.equal(journal.ok, true, journal.message ?? '');
    assert.ok(twin.journal.read(task.taskId).some((entry) => entry.kind === 'check'));
    assert.ok(twin.journal.read(task.taskId).some((entry) => entry.kind === 'deploy'));
    assert.ok(twin.journal.read(task.taskId).some((entry) => entry.kind === 'model_call'));

    const report = twin.store.latestReport(task.taskId)!;
    const taskAfter = twin.store.requireTask(task.taskId);
    assert.equal(taskAfter.reportVersion, report.version);
    assert.match(report.path, /report-v1\.md/);
  } finally {
    twin.close();
    ctx.cleanup();
  }
});

test('计划门禁为 wait 时停在待批准，批准后继续', async () => {
  const ctx = makeProject({ planGate: 'wait' });
  const twin = new Twin(ctx.project, { TWIN_CONSOLE_PASSWORD: 'test' });
  try {
    const task = await twin.submitRequirement({
      title: '订单导出 Excel',
      requesterId: 'bob',
      channel: 'console_simulated',
      text: '加个导出',
    });
    const waiting = await twin.requesterReply(task.taskId, 'A');
    assert.equal(waiting.status, 'awaiting_plan_approval');
    const approved = await twin.ownerAction(task.taskId, 'approve_plan');
    assert.equal(approved.status, 'delivered');
  } finally {
    twin.close();
    ctx.cleanup();
  }
});
