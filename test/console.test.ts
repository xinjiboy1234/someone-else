import test from 'node:test';
import assert from 'node:assert/strict';
import { Twin } from '../src/core/twin.ts';
import { ConsoleServer } from '../src/console/server.ts';
import { makeProject } from './helpers.ts';

async function cookieFor(base: string, password: string): Promise<string> {
  const response = await fetch(`${base}/login`, {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ password }).toString(),
    redirect: 'manual',
  });
  assert.equal(response.status, 303);
  const setCookie = response.headers.get('set-cookie');
  assert.ok(setCookie);
  return setCookie!.split(';')[0]!;
}

function csrfFrom(html: string): string {
  const match = /name="csrf" value="([^"]+)"/.exec(html);
  assert.ok(match, '页面应包含 CSRF 字段');
  return match![1]!;
}

test('Console 鉴权、CSRF、转义与叫停', async () => {
  const ctx = makeProject({ planGate: 'wait' });
  const twin = new Twin(ctx.project, { TWIN_CONSOLE_PASSWORD: 'test-password' });
  const server = new ConsoleServer(twin, { host: '127.0.0.1', port: 0, password: 'test-password' });
  const { url } = await server.listen();
  try {
    const anonymous = await fetch(`${url}/`, { redirect: 'manual' });
    assert.equal(anonymous.status, 303);
    assert.equal(anonymous.headers.get('location'), '/login');

    const wrong = await fetch(`${url}/login`, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: 'password=nope',
    });
    assert.equal(wrong.status, 401);

    const cookie = await cookieFor(url, 'test-password');
    const home = await fetch(`${url}/`, { headers: { cookie } });
    assert.equal(home.status, 200);
    assert.match(await home.text(), /总览/);

    const simulate = await fetch(`${url}/simulate`, { headers: { cookie } });
    const simulateHtml = await simulate.text();
    const csrf = csrfFrom(simulateHtml);
    const requirement = await fetch(`${url}/simulate/requirement`, {
      method: 'POST',
      headers: { cookie, 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ csrf, requester: 'mallory', text: '导出要加 <script>alert(1)</script> 按钮' }).toString(),
      redirect: 'manual',
    });
    assert.equal(requirement.status, 303);
    const location = requirement.headers.get('location')!;
    assert.match(location, /^\/tasks\/T-\d+$/);
    const taskId = location.split('/').pop()!;

    const journal = await fetch(`${url}${location}/journal`, { headers: { cookie } });
    const journalHtml = await journal.text();
    assert.match(journalHtml, /&lt;script&gt;/);
    assert.doesNotMatch(journalHtml, /<script>alert\(1\)<\/script>/);

    const taskPage = await fetch(`${url}${location}`, { headers: { cookie } });
    const taskHtml = await taskPage.text();
    const taskCsrf = csrfFrom(taskHtml);

    const noCsrf = await fetch(`${url}/tasks/${taskId}/stop`, {
      method: 'POST',
      headers: { cookie, 'content-type': 'application/x-www-form-urlencoded' },
      body: 'csrf=wrong',
    });
    assert.equal(noCsrf.status, 403);
    assert.equal(twin.store.requireTask(taskId).status, 'clarifying');

    const stop = await fetch(`${url}/tasks/${taskId}/stop`, {
      method: 'POST',
      headers: { cookie, 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ csrf: taskCsrf }).toString(),
      redirect: 'manual',
    });
    assert.equal(stop.status, 303);
    assert.equal(twin.store.requireTask(taskId).status, 'stopped');
  } finally {
    await server.close();
    twin.close();
    ctx.cleanup();
  }
});
