import test from 'node:test';
import assert from 'node:assert/strict';
import { Twin } from '../src/core/twin.ts';
import { makeProject } from './helpers.ts';

test('同一个人 30 天内答过同类问题：直接引用上次答复，不再问', async () => {
  const ctx = makeProject({ planGate: 'auto' });
  const twin = new Twin(ctx.project, { TWIN_CONSOLE_PASSWORD: 'test' });
  try {
    const first = await twin.submitRequirement({
      title: '第一次导出',
      requesterId: 'alice',
      channel: 'console_simulated',
      text: '导出 Excel',
    });
    const sent = twin.store.listQuestions(first.taskId).filter((question) => question.status === 'sent');
    assert.ok(sent.length >= 1);
    twin.store.answerQuestion(sent[0]!.questionId, '含税');

    const second = await twin.submitRequirement({
      title: '第二次导出',
      requesterId: 'alice',
      channel: 'console_simulated',
      text: '再导一次 Excel',
    });
    const questions = twin.store.listQuestions(second.taskId);
    assert.ok(questions.some((question) => question.status === 'filtered' && question.text.includes('金额')));
    const decisions = twin.store.listDecisions(second.taskId);
    assert.ok(decisions.some((decision) => decision.level === 'L0' && decision.chosen.includes('含税')));
    assert.equal(twin.store.listOutbox(second.taskId).some((message) => message.kind === 'ask_requester'), false);
  } finally {
    twin.close();
    ctx.cleanup();
  }
});
