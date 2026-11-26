import test from 'node:test';
import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { Twin } from '../src/core/twin.ts';
import { ConsoleServer } from '../src/console/server.ts';
import { makeProject } from './helpers.ts';

test('GitHub merged 回调验签、任务关闭、分身账号按安全事件处理', async () => {
  const ctx = makeProject({ planGate: 'wait' });
  const twin = new Twin(ctx.project, { TWIN_CONSOLE_PASSWORD: 'test' });
  const server = new ConsoleServer(twin, { host: '127.0.0.1', port: 0, password: 'test', webhookSecret: 'hook-secret' });
  const { url } = await server.listen();
  try {
    const task = await twin.submitRequirement({
      title: '导出',
      requesterId: 'alice',
      channel: 'console_simulated',
      text: '导出 Excel',
    });
    // 把任务推进到 delivered，避免测试依赖完整开发流程。
    twin.store.updateTask(task.taskId, { status: 'delivered', headCommit: 'abc' });
    const branch = twin.store.requireTask(task.taskId).branch!;
    const payload = JSON.stringify({
      action: 'closed',
      pull_request: {
        merged: true,
        head: { ref: branch },
        merged_by: { login: 'owner' },
        html_url: 'https://example.test/pr/1',
      },
    });
    const signature = `sha256=${createHmac('sha256', 'hook-secret').update(payload).digest('hex')}`;

    const bad = await fetch(`${url}/webhooks/github`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-github-event': 'pull_request', 'x-hub-signature-256': 'sha256=bad' },
      body: payload,
    });
    assert.equal(bad.status, 401);

    const good = await fetch(`${url}/webhooks/github`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-github-event': 'pull_request',
        'x-hub-signature-256': signature,
      },
      body: payload,
    });
    assert.equal(good.status, 200);
    assert.equal(twin.store.requireTask(task.taskId).status, 'closed');

    const second = await twin.submitRequirement({
      title: '导出 2',
      requesterId: 'bob',
      channel: 'console_simulated',
      text: '再来一次',
    });
    twin.store.updateTask(second.taskId, { status: 'delivered' });
    ctx.project.config.repo.agentAccount = 'bot-account';
    const branch2 = twin.store.requireTask(second.taskId).branch!;
    const payload2 = JSON.stringify({
      action: 'closed',
      pull_request: {
        merged: true,
        head: { ref: branch2 },
        merged_by: { login: 'bot-account' },
        html_url: 'https://example.test/pr/2',
      },
    });
    const signature2 = `sha256=${createHmac('sha256', 'hook-secret').update(payload2).digest('hex')}`;
    const security = await fetch(`${url}/webhooks/github`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-github-event': 'pull_request',
        'x-hub-signature-256': signature2,
      },
      body: payload2,
    });
    assert.equal(security.status, 200);
    assert.equal(twin.store.requireTask(second.taskId).status, 'stopped');
  } finally {
    await server.close();
    twin.close();
    ctx.cleanup();
  }
});
