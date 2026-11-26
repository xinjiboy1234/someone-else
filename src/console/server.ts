import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { readFileSync, existsSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { createHmac, timingSafeEqual } from 'node:crypto';
import { randomToken, escapeHtml, dateStamp } from '../util/misc.ts';
import { isRecord } from '../util/misc.ts';
import type { Twin } from '../core/twin.ts';
import type { Task, TaskState } from '../core/types.ts';

const SESSION_COOKIE = 'twin_session';
const MAX_BODY = 1024 * 1024;

interface Session {
  csrf: string;
  createdAt: number;
}

export interface ConsoleOptions {
  host?: string;
  port?: number;
  password?: string;
  webhookSecret?: string;
}

/**
 * 只读为主的工作台。写操作一律转成 core 的 Owner 事件，不直接改状态；
 * 第一版只监听本机，cookie 为 HttpOnly + SameSite=Strict，写操作要求 CSRF。
 */
export class ConsoleServer {
  private readonly twin: Twin;
  private readonly sessions = new Map<string, Session>();
  private readonly host: string;
  private readonly port: number;
  private readonly password: string;
  private readonly webhookSecret: string;
  private server: Server | null = null;

  constructor(twin: Twin, options: ConsoleOptions = {}) {
    this.twin = twin;
    this.host = options.host ?? twin.project.config.console.host;
    this.port = options.port ?? twin.project.config.console.port;
    this.password = options.password ?? twin.project.config.console.password;
    this.webhookSecret = options.webhookSecret ?? process.env['TWIN_WEBHOOK_SECRET'] ?? '';
  }

  async listen(): Promise<{ host: string; port: number; url: string }> {
    this.server = createServer((request, response) => {
      this.handle(request, response).catch((error: unknown) => {
        const message = error instanceof Error ? error.stack ?? error.message : String(error);
        this.twin.journal.append({ taskId: null, kind: 'error', data: { module: 'console', message } });
        if (!response.headersSent) sendHtml(response, 500, layout('出错', `<h1>500</h1><pre>${escapeHtml(message)}</pre>`, null));
        else response.end();
      });
    });
    await new Promise<void>((resolve, reject) => {
      this.server!.once('error', reject);
      this.server!.listen(this.port, this.host, () => resolve());
    });
    const address = this.server.address();
    const port = typeof address === 'object' && address ? address.port : this.port;
    return { host: this.host, port, url: `http://${this.host}:${port}` };
  }

  async close(): Promise<void> {
    if (!this.server) return;
    await new Promise<void>((resolve) => this.server!.close(() => resolve()));
    this.server = null;
  }

  private async handle(request: IncomingMessage, response: ServerResponse): Promise<void> {
    const url = new URL(request.url ?? '/', `http://${request.headers.host ?? '127.0.0.1'}`);
    const path = url.pathname;
    const method = request.method ?? 'GET';

    if (path === '/webhooks/github') {
      if (method === 'POST') return this.githubWebhook(request, response);
      return sendHtml(response, 405, layout('不允许', '<p>Method Not Allowed</p>', null));
    }

    if (path === '/login') {
      if (method === 'GET') {
        if (this.currentSession(request)) return redirect(response, '/');
        return sendHtml(response, 200, loginPage());
      }
      if (method === 'POST') return this.login(request, response);
      return sendHtml(response, 405, layout('不允许', '<p>Method Not Allowed</p>', null));
    }
    if (path === '/favicon.ico') {
      response.writeHead(204).end();
      return;
    }

    const session = this.currentSession(request);
    if (!session) return redirect(response, '/login');
    this.sessions.set(session.id, session.data);

    if (method === 'GET' && path === '/') return this.overview(response, session.data);
    if (method === 'POST' && path === '/logout') {
      if (!this.checkCsrf(request, session.data, await readBody(request))) return sendHtml(response, 403, layout('拒绝', '<p>CSRF 校验失败</p>', session.data));
      this.sessions.delete(session.id);
      response.writeHead(303, { location: '/login', 'set-cookie': `${SESSION_COOKIE}=; HttpOnly; SameSite=Strict; Path=/; Max-Age=0` }).end();
      return;
    }
    if (method === 'POST' && path.startsWith('/tasks/')) return this.taskAction(request, response, path, session.data);

    if (method === 'GET' && path === '/rules') return this.rulesPage(response, session.data);
    if (method === 'GET' && path === '/selfcheck') return this.selfCheckPage(response, session.data);
    if (method === 'POST' && path === '/selfcheck/run') {
      const body = await readBody(request);
      if (!this.checkCsrf(request, session.data, body)) return sendHtml(response, 403, layout('拒绝', '<p>CSRF 校验失败</p>', session.data));
      await this.twin.runSelfCheck();
      return redirect(response, '/selfcheck');
    }
    if (method === 'GET' && path === '/simulate') return this.simulatePage(response, session.data);
    if (method === 'POST' && path === '/simulate/requirement') return this.simulateRequirement(request, response, session.data);
    if (method === 'POST' && path === '/simulate/reply') return this.simulateReply(request, response, session.data);

    const taskMatch = /^\/tasks\/([^/]+)(?:\/(conversation|questions|journal|report))?$/.exec(path);
    if (method === 'GET' && taskMatch) {
      const taskId = decodeURIComponent(taskMatch[1]!);
      const page = taskMatch[2];
      if (page === undefined) return this.taskDetail(response, taskId, session.data);
      if (page === 'conversation') return this.conversation(response, taskId, session.data);
      if (page === 'questions') return this.questionsPage(response, taskId, session.data);
      if (page === 'journal') return this.journalPage(response, taskId, url, session.data);
      if (page === 'report') return this.reportPage(response, taskId, url, session.data);
    }
    const streamMatch = /^\/tasks\/([^/]+)\/journal\/stream$/.exec(path);
    if (method === 'GET' && streamMatch) return this.journalStream(request, response, decodeURIComponent(streamMatch[1]!));

    sendHtml(response, 404, layout('不存在', '<p>页面不存在。</p>', session.data));
  }

  private login(request: IncomingMessage, response: ServerResponse): void {
    void readBody(request).then((body) => {
      const form = new URLSearchParams(body);
      const password = form.get('password') ?? '';
      if (!safeEqual(password, this.password)) {
        sendHtml(response, 401, loginPage('口令不正确'));
        return;
      }
      const id = randomToken(24);
      const data: Session = { csrf: randomToken(24), createdAt: Date.now() };
      this.sessions.set(id, data);
      response
        .writeHead(303, {
          location: '/',
          'set-cookie': `${SESSION_COOKIE}=${id}; HttpOnly; SameSite=Strict; Path=/`,
        })
        .end();
    });
  }

  private currentSession(request: IncomingMessage): { id: string; data: Session } | null {
    const cookie = parseCookies(request.headers.cookie)[SESSION_COOKIE];
    if (!cookie) return null;
    const data = this.sessions.get(cookie);
    return data ? { id: cookie, data } : null;
  }

  private checkCsrf(request: IncomingMessage, session: Session, body: string): boolean {
    const header = request.headers['x-csrf-token'];
    if (typeof header === 'string' && safeEqual(header, session.csrf)) return true;
    return safeEqual(new URLSearchParams(body).get('csrf') ?? '', session.csrf);
  }

  /**
   * 平台回调必须验签；mergedBy 是分身账号时由 Twin 按安全事件处理（8.5）。
   * 没有配置 secret 时直接拒绝，不提供无签名的合并入口。
   */
  private async githubWebhook(request: IncomingMessage, response: ServerResponse): Promise<void> {
    if (this.webhookSecret === '') {
      return sendJson(response, 503, { error: '没有配置 TWIN_WEBHOOK_SECRET，拒绝无签名回调' });
    }
    const body = await readBody(request);
    const signature = request.headers['x-hub-signature-256'];
    if (typeof signature !== 'string' || !signature.startsWith('sha256=')) {
      return sendJson(response, 401, { error: '缺少签名' });
    }
    const expected = `sha256=${createHmac('sha256', this.webhookSecret).update(body).digest('hex')}`;
    const left = Buffer.from(signature);
    const right = Buffer.from(expected);
    if (left.length !== right.length || !timingSafeEqual(left, right)) {
      return sendJson(response, 401, { error: '签名不匹配' });
    }
    let payload: unknown;
    try {
      payload = JSON.parse(body);
    } catch {
      return sendJson(response, 400, { error: 'JSON 不合法' });
    }
    if (!isRecord(payload)) return sendJson(response, 400, { error: 'payload 必须是对象' });
    const event = request.headers['x-github-event'];
    if (event !== 'pull_request' || payload['action'] !== 'closed') {
      return sendJson(response, 202, { ignored: true });
    }
    const pullRequest = isRecord(payload['pull_request']) ? payload['pull_request'] : null;
    if (!pullRequest || pullRequest['merged'] !== true) return sendJson(response, 202, { ignored: true });
    const head = isRecord(pullRequest['head']) ? pullRequest['head'] : null;
    const branch = head && typeof head['ref'] === 'string' ? head['ref'] : '';
    const task = branch ? this.twin.store.findTaskByBranch(branch) : null;
    if (!task) return sendJson(response, 202, { ignored: true, reason: '没有匹配的任务分支' });
    const mergedBy = isRecord(pullRequest['merged_by']) && typeof pullRequest['merged_by']['login'] === 'string'
      ? pullRequest['merged_by']['login']
      : '';
    await this.twin.merged(task.taskId, {
      mergedBy,
      url: typeof pullRequest['html_url'] === 'string' ? pullRequest['html_url'] : undefined,
    });
    return sendJson(response, 200, { ok: true, taskId: task.taskId });
  }

  private overview(response: ServerResponse, session: Session): void {
    const tasks = this.twin.store.listTasks();
    const system = this.twin.journal.read(null);
    const notices = system
      .filter((entry) => entry.kind === 'outbound' && isRecord(entry.data) && entry.data['audience'] === 'owner' && entry.data['level'] === 'blocking')
      .slice(-20)
      .reverse();
    const today = dateStamp();
    let modelCalls = 0;
    let cost = 0;
    for (const task of tasks) {
      for (const entry of this.twin.journal.read(task.taskId)) {
        if (entry.ts.startsWith(today) && entry.kind === 'model_call' && isRecord(entry.data)) {
          modelCalls++;
          if (typeof entry.data['costUsd'] === 'number') cost += entry.data['costUsd'];
        }
      }
    }
    const groups = new Map<TaskState, Task[]>();
    for (const task of tasks) {
      const list = groups.get(task.status) ?? [];
      list.push(task);
      groups.set(task.status, list);
    }
    const groupHtml = [...groups.entries()]
      .map(
        ([status, list]) => `<section><h2>${escapeHtml(statusLabel(status))}（${list.length}）</h2><table><thead><tr><th>任务</th><th>提需求的人</th><th>更新</th></tr></thead><tbody>${list
          .map(
            (task) =>
              `<tr><td><a href="/tasks/${encodeURIComponent(task.taskId)}">${escapeHtml(task.taskId)} ${escapeHtml(task.title)}</a></td><td>${escapeHtml(task.requesterId)}</td><td>${escapeHtml(task.updatedAt)}</td></tr>`,
          )
          .join('')}</tbody></table></section>`,
      )
      .join('');
    const content = `
      <h1>总览</h1>
      <p class="muted">今日模型调用 ${modelCalls} 次，费用 $${cost.toFixed(4)}。共 ${tasks.length} 个任务。</p>
      ${notices.length === 0 ? '<p>没有待处理的 blocking 通知。</p>' : `<section class="alert"><h2>需要我处理</h2><ul>${notices.map((entry) => `<li>${escapeHtml(entry.ts)} ${escapeHtml(String(isRecord(entry.data) ? entry.data['detail'] : ''))}</li>`).join('')}</ul></section>`}
      ${groupHtml || '<p>还没有任务。</p>'}
    `;
    sendHtml(response, 200, layout('总览', content, session));
  }

  private taskDetail(response: ServerResponse, taskId: string, session: Session): void {
    const task = this.twin.store.getTask(taskId);
    if (!task) return sendHtml(response, 404, layout('不存在', '<p>任务不存在。</p>', session));
    const events = this.twin.store.listEvents(taskId);
    const plan = this.twin.store.latestPlan(taskId);
    const decisions = this.twin.store.listDecisions(taskId);
    let modelCalls = 0;
    let costUsd = 0;
    for (const entry of this.twin.journal.read(taskId)) {
      if (entry.kind === 'model_call' && isRecord(entry.data)) {
        modelCalls++;
        if (typeof entry.data['costUsd'] === 'number') costUsd += entry.data['costUsd'];
      }
    }
    const actions = [
      task.status === 'awaiting_plan_approval' ? actionButton(taskId, 'approve', '批准计划', session.csrf) : '',
      task.status === 'awaiting_plan_approval' ? actionButton(taskId, 'reject', '退回计划', session.csrf) : '',
      ['stopped', 'taken_over', 'awaiting_owner'].includes(task.status) ? actionButton(taskId, 'resume', '恢复', session.csrf) : '',
      !['closed', 'cancelled'].includes(task.status) ? actionButton(taskId, 'stop', '叫停', session.csrf) : '',
      !['closed', 'cancelled'].includes(task.status) ? actionButton(taskId, 'takeover', '接手', session.csrf) : '',
      !['closed', 'cancelled'].includes(task.status) ? actionButton(taskId, 'cancel', '取消', session.csrf) : '',
    ]
      .filter(Boolean)
      .join(' ');
    const timeline = events
      .map(
        (event) =>
          `<tr><td>${event.eventId}</td><td>${escapeHtml(event.createdAt)}</td><td>${escapeHtml(event.type)}</td><td>${escapeHtml(event.actorKind)}/${escapeHtml(event.actorId)}</td></tr>`,
      )
      .join('');
    const decisionRows = decisions
      .map(
        (decision) =>
          `<tr><td>D-${decision.decisionId}</td><td>${escapeHtml(decision.level)}</td><td>${escapeHtml(decision.ruleId ?? '')}</td><td>${escapeHtml(decision.question)}</td><td>${escapeHtml(decision.chosen)}</td><td>${escapeHtml(decision.status)}</td></tr>`,
      )
      .join('');
    const pendingDecisions = decisions.filter((decision) => decision.status === 'pending_confirm' || decision.status === 'stopped');
    const decisionForm =
      pendingDecisions.length === 0
        ? ''
        : `<form method="post" action="/tasks/${encodeURIComponent(taskId)}/decisions">
            <input type="hidden" name="csrf" value="${escapeHtml(session.csrf)}">
            <h2>逐项确认（7.4）</h2>
            ${pendingDecisions
              .map(
                (decision) =>
                  `<p>D-${decision.decisionId} ${escapeHtml(decision.question)} <select name="decision_${decision.decisionId}"><option value="confirm">同意</option><option value="exclude">不纳入本次合并</option></select></p>`,
              )
              .join('')}
            <button type="submit">提交决定</button>
          </form>`;
    const content = `
      <h1>${escapeHtml(task.taskId)} ${escapeHtml(task.title)}</h1>
      <p><span class="badge">${escapeHtml(statusLabel(task.status))}</span> 提需求的人：${escapeHtml(task.requesterId)} · 渠道：${escapeHtml(task.channel)} · 模型调用 ${modelCalls} 次 · 费用 $${costUsd.toFixed(4)}</p>
      <dl class="facts">
        <dt>分支</dt><dd>${escapeHtml(task.branch ?? '（未创建）')}</dd>
        <dt>基线</dt><dd>${escapeHtml(task.baseCommit ?? '（无）')}</dd>
        <dt>HEAD</dt><dd>${escapeHtml(task.headCommit ?? '（无）')}</dd>
        <dt>测试环境</dt><dd>${escapeHtml(task.testEnvUrl ?? '（未部署）')}</dd>
        <dt>报告版本</dt><dd>${task.reportVersion}</dd>
      </dl>
      <p class="actions">${actions}</p>
      <nav class="tabs">
        <a href="/tasks/${encodeURIComponent(taskId)}/conversation">对话</a>
        <a href="/tasks/${encodeURIComponent(taskId)}/questions">问题</a>
        <a href="/tasks/${encodeURIComponent(taskId)}/journal">执行日志</a>
        <a href="/tasks/${encodeURIComponent(taskId)}/report">修改项报告</a>
      </nav>
      <h2>当前计划</h2>
      ${plan ? `<p>${escapeHtml(plan.summary)}</p><ol>${plan.steps.map((step) => `<li>${escapeHtml(step.id)} ${escapeHtml(step.title)}${step.detail ? `：${escapeHtml(step.detail)}` : ''}</li>`).join('')}</ol>` : '<p>还没有计划。</p>'}
      <h2>决定列表</h2>
      ${decisions.length === 0 ? '<p>没有需要确认的決定。</p>' : `<table><thead><tr><th>#</th><th>级别</th><th>规则</th><th>事项</th><th>做法</th><th>状态</th></tr></thead><tbody>${decisionRows}</tbody></table>`}
      ${decisionForm}
      <h2>状态时间线</h2>
      <table><thead><tr><th>#</th><th>时间</th><th>事件</th><th>角色</th></tr></thead><tbody>${timeline}</tbody></table>
    `;
    sendHtml(response, 200, layout(`${task.taskId} ${task.title}`, content, session));
  }

  private conversation(response: ServerResponse, taskId: string, session: Session): void {
    const task = this.twin.store.getTask(taskId);
    if (!task) return sendHtml(response, 404, layout('不存在', '<p>任务不存在。</p>', session));
    const messages = this.twin.store.listOutbox(taskId);
    const rows = messages
      .map(
        (message) =>
          `<tr><td>${escapeHtml(message.createdAt)}</td><td>${escapeHtml(message.kind)}</td><td>${escapeHtml(message.status)}</td><td><pre>${escapeHtml(message.originalText ?? message.text)}</pre></td><td><pre>${escapeHtml(message.voicedText ?? '')}</pre></td><td>${message.voiceFallback ? '回退原文' : ''}</td></tr>`,
      )
      .join('');
    const replyForm =
      task.status === 'clarifying'
        ? `<form method="post" action="/simulate/reply"><input type="hidden" name="csrf" value="${escapeHtml(session.csrf)}"><input type="hidden" name="task_id" value="${escapeHtml(taskId)}"><label>对方回复 <input name="text" required></label> <button type="submit">发送</button></form>`
        : '';
    const content = `
      <h1>对话 ${escapeHtml(taskId)}</h1>
      ${replyForm}
      <table><thead><tr><th>时间</th><th>类型</th><th>状态</th><th>原文</th><th>改写后</th><th></th></tr></thead><tbody>${rows || '<tr><td colspan="6">没有消息。</td></tr>'}</tbody></table>
    `;
    sendHtml(response, 200, layout(`对话 ${taskId}`, content, session));
  }

  private questionsPage(response: ServerResponse, taskId: string, session: Session): void {
    const questions = this.twin.store.listQuestions(taskId);
    const corrections = this.twin.store.listCorrections(taskId);
    const rows = questions
      .map((question) => {
        const mark =
          question.status === 'sent'
            ? `<form method="post" action="/tasks/${encodeURIComponent(taskId)}/questions/${question.questionId}/mark"><input type="hidden" name="csrf" value="${escapeHtml(session.csrf)}"><input type="hidden" name="mark" value="too_cautious"><button>太小心</button></form>`
            : question.status === 'filtered'
              ? `<form method="post" action="/tasks/${encodeURIComponent(taskId)}/questions/${question.questionId}/mark"><input type="hidden" name="csrf" value="${escapeHtml(session.csrf)}"><input type="hidden" name="mark" value="too_bold"><button>该问</button></form>`
              : '';
        return `<tr><td>${question.questionId}</td><td>${escapeHtml(question.text)}</td><td>${escapeHtml(question.options.join(' / '))}</td><td>${escapeHtml(question.status)}</td><td>${escapeHtml(question.filterReason ?? '')}</td><td>${escapeHtml(question.answer ?? '')}</td><td>${mark}</td></tr>`;
      })
      .join('');
    const content = `
      <h1>问题 ${escapeHtml(taskId)}</h1>
      <p class="muted">发出的和被过滤的候选问题都在这里；标记用于校准 CLR-014。</p>
      <table><thead><tr><th>#</th><th>问题</th><th>选项</th><th>状态</th><th>过滤原因</th><th>回答</th><th>校准</th></tr></thead><tbody>${rows || '<tr><td colspan="7">没有问题。</td></tr>'}</tbody></table>
      <h2>已记录的纠正（${corrections.length}）</h2>
      ${corrections.length === 0 ? '<p>无</p>' : `<ul>${corrections.map((correction) => `<li>${escapeHtml(correction.mark)} → ${correction.targetId}</li>`).join('')}</ul>`}
    `;
    sendHtml(response, 200, layout(`问题 ${taskId}`, content, session));
  }

  private journalPage(response: ServerResponse, taskId: string, url: URL, session: Session): void {
    const kind = url.searchParams.get('kind') ?? '';
    const phase = url.searchParams.get('phase') ?? '';
    const rule = url.searchParams.get('rule') ?? '';
    const page = Math.max(1, Number.parseInt(url.searchParams.get('page') ?? '1', 10) || 1);
    const all = this.twin.journal.read(taskId);
    const filtered = all.filter((entry) => {
      if (kind && entry.kind !== kind) return false;
      if (phase && entry.phase !== phase) return false;
      if (rule && !JSON.stringify(entry.data).includes(rule)) return false;
      return true;
    });
    const limit = 500;
    const totalPages = Math.max(1, Math.ceil(filtered.length / limit));
    const current = filtered.slice((page - 1) * limit, page * limit);
    const verification = this.twin.journal.verify(taskId);
    const rows = current
      .map(
        (entry) =>
          `<tr><td>${entry.seq}</td><td>${escapeHtml(entry.ts)}</td><td>${escapeHtml(entry.kind)}</td><td>${escapeHtml(entry.phase ?? '')}</td><td><pre>${escapeHtml(JSON.stringify(entry.data, null, 2))}</pre></td></tr>`,
      )
      .join('');
    const filters = `<form method="get" class="filters"><label>kind <input name="kind" value="${escapeHtml(kind)}"></label><label>phase <input name="phase" value="${escapeHtml(phase)}"></label><label>rule <input name="rule" value="${escapeHtml(rule)}"></label><button>过滤</button></form>`;
    const content = `
      <h1>执行日志 ${escapeHtml(taskId)}</h1>
      <p class="${verification.ok ? 'ok' : 'alert'}">哈希链：${verification.ok ? '校验通过' : `校验失败：${escapeHtml(verification.message ?? '')}（seq ${verification.brokenAtSeq ?? '?'}）`} · 共 ${all.length} 条</p>
      ${filters}
      <p class="muted">第 ${page}/${totalPages} 页，每页 ${limit} 条。<a href="/tasks/${encodeURIComponent(taskId)}/journal?kind=${encodeURIComponent(kind)}&phase=${encodeURIComponent(phase)}&rule=${encodeURIComponent(rule)}&page=${page + 1}">下一页</a> · <a href="/tasks/${encodeURIComponent(taskId)}/journal/stream">实时</a></p>
      <table><thead><tr><th>seq</th><th>时间</th><th>kind</th><th>phase</th><th>data</th></tr></thead><tbody>${rows || '<tr><td colspan="5">没有记录。</td></tr>'}</tbody></table>
    `;
    sendHtml(response, 200, layout(`执行日志 ${taskId}`, content, session));
  }

  private journalStream(request: IncomingMessage, response: ServerResponse, taskId: string): void {
    response.writeHead(200, {
      'content-type': 'text/event-stream',
      'cache-control': 'no-cache',
      connection: 'keep-alive',
    });
    let lastSeq = 0;
    const timer = setInterval(() => {
      for (const entry of this.twin.journal.readAfter(taskId, lastSeq)) {
        response.write(`data: ${JSON.stringify(entry)}\n\n`);
        lastSeq = entry.seq;
      }
    }, 1000);
    request.on('close', () => clearInterval(timer));
  }

  private reportPage(response: ServerResponse, taskId: string, url: URL, session: Session): void {
    const reports = this.twin.store.listReports(taskId);
    const latest = reports[reports.length - 1];
    const requested = Number.parseInt(url.searchParams.get('version') ?? '', 10);
    const current = Number.isFinite(requested) ? reports.find((report) => report.version === requested) ?? latest : latest;
    const previous = current ? reports.filter((report) => report.version < current.version).at(-1) : undefined;
    const readReport = (path: string | undefined): string => {
      if (!path) return '';
      const fullPath = join(this.twin.project.paths.logsDir, path);
      return existsSync(fullPath) ? readFileSync(fullPath, 'utf8') : '（报告文件不存在）';
    };
    const markdown = readReport(current?.path);
    const previousMarkdown = readReport(previous?.path);
    const history = reports
      .map(
        (report) =>
          `<li><a href="/tasks/${encodeURIComponent(taskId)}/report?version=${report.version}">v${report.version}</a> ${escapeHtml(report.kind)} ${escapeHtml(report.createdAt)} ${report.prBodySynced ? '已同步到 PR' : '未同步 PR'}</li>`,
      )
      .join('');
    const content = `
      <h1>修改项报告 ${escapeHtml(taskId)}</h1>
      <p class="muted">历史版本：</p><ul>${history || '<li>还没有报告。</li>'}</ul>
      <p class="muted">当前显示：${current ? `v${current.version}` : '无'}${previous ? `（与 v${previous.version} 对照）` : ''}</p>
      ${previous ? `<h2>v${previous.version}</h2><pre class="report">${escapeHtml(previousMarkdown)}</pre>` : ''}
      <h2>${current ? `v${current.version}` : '报告'}</h2>
      <pre class="report">${escapeHtml(markdown)}</pre>
    `;
    sendHtml(response, 200, layout(`报告 ${taskId}`, content, session));
  }

  private rulesPage(response: ServerResponse, session: Session): void {
    const ruleList = [...this.twin.rules.rules.values()];
    const hits = new Map<string, number>();
    for (const task of this.twin.store.listTasks()) {
      for (const hit of this.twin.store.listRuleHits(task.taskId)) {
        hits.set(hit.ruleId, (hits.get(hit.ruleId) ?? 0) + 1);
      }
    }
    const rows = ruleList
      .map(
        (rule) =>
          `<tr><td>${escapeHtml(rule.id)}</td><td>${escapeHtml(rule.title)}</td><td>${escapeHtml(rule.check.join('/'))}</td><td>${escapeHtml(rule.status)}</td><td>${hits.get(rule.id) ?? 0}</td></tr>`,
      )
      .join('');
    const proposalsDir = join(this.twin.project.paths.root, 'proposals');
    const proposals = existsSync(proposalsDir) ? readdirSync(proposalsDir) : [];
    const content = `
      <h1>规则</h1>
      <table><thead><tr><th>ID</th><th>标题</th><th>检查</th><th>状态</th><th>命中</th></tr></thead><tbody>${rows}</tbody></table>
      <h2>待处理提案</h2>
      ${proposals.length === 0 ? '<p>无</p>' : `<ul>${proposals.map((name) => `<li>${escapeHtml(name)}</li>`).join('')}</ul>`}
    `;
    sendHtml(response, 200, layout('规则', content, session));
  }

  private selfCheckPage(response: ServerResponse, session: Session): void {
    const checks = this.twin.store.latestSelfChecks();
    const rows = checks
      .map(
        (check) =>
          `<tr><td>${escapeHtml(check.kind)}</td><td>${check.ok ? '通过' : '未通过'}</td><td><pre>${escapeHtml(JSON.stringify(check.detail, null, 2))}</pre></td><td>${escapeHtml(check.effect ?? '')}</td><td>${escapeHtml(check.createdAt)}</td></tr>`,
      )
      .join('');
    const content = `<h1>自检</h1><form method="post" action="/selfcheck/run"><input type="hidden" name="csrf" value="${escapeHtml(session.csrf)}"><button type="submit">重新运行</button></form><table><thead><tr><th>类型</th><th>结果</th><th>详情</th><th>影响</th><th>时间</th></tr></thead><tbody>${rows || '<tr><td colspan="5">还没有自检结果。</td></tr>'}</tbody></table>`;
    sendHtml(response, 200, layout('自检', content, session));
  }

  private simulatePage(response: ServerResponse, session: Session): void {
    if (!this.twin.project.config.console.simulate) {
      return sendHtml(response, 404, layout('不存在', '<p>模拟页面未开启。</p>', session));
    }
    const tasks = this.twin.store.listTasks();
    const options = tasks
      .map((task) => `<option value="${escapeHtml(task.taskId)}">${escapeHtml(task.taskId)} ${escapeHtml(task.title)}（${escapeHtml(task.status)}）</option>`)
      .join('');
    const content = `
      <h1>模拟同事</h1>
      <p class="muted">第一版没有真实渠道。这里发出的事件 actor 标记为 requester，渠道为 console_simulated。</p>
      <section>
        <h2>提需求</h2>
        <form method="post" action="/simulate/requirement">
          <input type="hidden" name="csrf" value="${escapeHtml(session.csrf)}">
          <label>同事 <input name="requester" value="alice" required></label>
          <label>需求 <textarea name="text" rows="4" required placeholder="订单导出要加个 Excel"></textarea></label>
          <button type="submit">发送需求</button>
        </form>
      </section>
      <section>
        <h2>回复</h2>
        <form method="post" action="/simulate/reply">
          <input type="hidden" name="csrf" value="${escapeHtml(session.csrf)}">
          <label>任务 <select name="task_id" required>${options}</select></label>
          <label>回复 <input name="text" required placeholder="AA"></label>
          <button type="submit">发送回复</button>
        </form>
      </section>
      <section>
        <h2>身份询问</h2>
        <p>在回复里发「你是本人吗」即可验证固定模板与本人通知。</p>
      </section>
    `;
    sendHtml(response, 200, layout('模拟同事', content, session));
  }

  private async simulateRequirement(request: IncomingMessage, response: ServerResponse, session: Session): Promise<void> {
    const body = await readBody(request);
    if (!this.checkCsrf(request, session, body)) return sendHtml(response, 403, layout('拒绝', '<p>CSRF 校验失败</p>', session));
    if (!this.twin.project.config.console.simulate) return sendHtml(response, 404, layout('不存在', '<p>未开启</p>', session));
    const form = new URLSearchParams(body);
    const text = (form.get('text') ?? '').trim();
    const requester = (form.get('requester') ?? 'alice').trim() || 'alice';
    if (text === '') return sendHtml(response, 400, layout('参数错误', '<p>需求不能为空。</p>', session));
    const task = await this.twin.submitRequirement({
      title: text.slice(0, 40),
      requesterId: requester,
      channel: 'console_simulated',
      text,
    });
    return redirect(response, `/tasks/${encodeURIComponent(task.taskId)}`);
  }

  private async simulateReply(request: IncomingMessage, response: ServerResponse, session: Session): Promise<void> {
    const body = await readBody(request);
    if (!this.checkCsrf(request, session, body)) return sendHtml(response, 403, layout('拒绝', '<p>CSRF 校验失败</p>', session));
    if (!this.twin.project.config.console.simulate) return sendHtml(response, 404, layout('不存在', '<p>未开启</p>', session));
    const form = new URLSearchParams(body);
    const taskId = form.get('task_id') ?? '';
    const text = (form.get('text') ?? '').trim();
    if (taskId === '' || text === '') return sendHtml(response, 400, layout('参数错误', '<p>任务和回复不能为空。</p>', session));
    await this.twin.requesterReply(taskId, text);
    return redirect(response, `/tasks/${encodeURIComponent(taskId)}/conversation`);
  }

  private async taskAction(request: IncomingMessage, response: ServerResponse, path: string, session: Session): Promise<void> {
    const body = await readBody(request);
    if (!this.checkCsrf(request, session, body)) return sendHtml(response, 403, layout('拒绝', '<p>CSRF 校验失败</p>', session));
    const markMatch = /^\/tasks\/([^/]+)\/questions\/(\d+)\/mark$/.exec(path);
    if (markMatch) {
      const taskId = decodeURIComponent(markMatch[1]!);
      const questionId = Number.parseInt(markMatch[2]!, 10);
      const mark = new URLSearchParams(body).get('mark');
      if (mark !== 'too_cautious' && mark !== 'too_bold') {
        return sendHtml(response, 400, layout('参数错误', '<p>标记不正确。</p>', session));
      }
      const question = this.twin.store.listQuestions(taskId).find((item) => item.questionId === questionId);
      if (!question) return sendHtml(response, 404, layout('不存在', '<p>问题不存在。</p>', session));
      const targetKind = question.status === 'sent' ? 'question_sent' : 'question_filtered';
      this.twin.store.addCorrection(taskId, targetKind, questionId, mark, null);
      return redirect(response, `/tasks/${encodeURIComponent(taskId)}/questions`);
    }
    const actionMatch = /^\/tasks\/([^/]+)\/(approve|reject|stop|takeover|resume|cancel|decisions)$/.exec(path);
    if (!actionMatch) return sendHtml(response, 404, layout('不存在', '<p>操作不存在。</p>', session));
    const taskId = decodeURIComponent(actionMatch[1]!);
    const action = actionMatch[2]!;
    const form = new URLSearchParams(body);
    if (action === 'decisions') {
      const decisions = [...form.entries()]
        .filter(([key]) => key.startsWith('decision_'))
        .map(([key, value]) => ({ decision_id: Number.parseInt(key.slice('decision_'.length), 10), action: value }));
      await this.twin.ownerAction(taskId, 'decisions_answered', { decisions });
    } else {
      const mapping = {
        approve: 'approve_plan',
        reject: 'reject_plan',
        stop: 'stop',
        takeover: 'takeover',
        resume: 'resume',
        cancel: 'cancel',
      } as const;
      await this.twin.ownerAction(taskId, mapping[action as keyof typeof mapping]);
    }
    return redirect(response, `/tasks/${encodeURIComponent(taskId)}`);
  }
}

function layout(title: string, content: string, session: Session | null): string {
  const nav = session
    ? `<nav class="top"><a href="/">总览</a><a href="/rules">规则</a><a href="/selfcheck">自检</a><a href="/simulate">模拟同事</a><form method="post" action="/logout" class="inline"><input type="hidden" name="csrf" value="${escapeHtml(session.csrf)}"><button type="submit">退出</button></form></nav>`
    : '';
  return `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>someone-else · ${escapeHtml(title)}</title>
<style>
  body { font-family: -apple-system, "Segoe UI", "Microsoft YaHei", sans-serif; margin: 0; color: #1f2328; background: #f6f8fa; }
  header { background: #24292f; color: #fff; padding: 10px 20px; display: flex; align-items: center; gap: 16px; }
  header strong { font-weight: 600; }
  .top { display: flex; gap: 14px; align-items: center; }
  .top a { color: #fff; text-decoration: none; }
  main { max-width: 1200px; margin: 24px auto; padding: 0 20px; }
  h1 { font-size: 22px; } h2 { font-size: 17px; margin-top: 24px; }
  table { width: 100%; border-collapse: collapse; background: #fff; margin: 8px 0 16px; }
  th, td { border: 1px solid #d0d7de; padding: 6px 8px; text-align: left; vertical-align: top; font-size: 13px; }
  th { background: #f0f3f6; }
  pre { white-space: pre-wrap; word-break: break-word; margin: 0; font-size: 12px; }
  .report { background: #fff; border: 1px solid #d0d7de; padding: 16px; }
  .muted { color: #57606a; font-size: 13px; }
  .badge { background: #ddf4ff; padding: 2px 8px; border-radius: 10px; }
  .alert { background: #fff8c5; padding: 12px; border: 1px solid #d4a72c; }
  .ok { color: #1a7f37; }
  .actions form, form.inline { display: inline; }
  .actions button, button { cursor: pointer; }
  .tabs { display: flex; gap: 12px; margin: 16px 0; }
  .facts { display: grid; grid-template-columns: 120px 1fr; gap: 4px 12px; background: #fff; padding: 12px; border: 1px solid #d0d7de; }
  .facts dt { color: #57606a; } .facts dd { margin: 0; }
  form label { display: block; margin: 8px 0; }
  input, textarea, select { font: inherit; padding: 4px 6px; min-width: 240px; }
  .filters { background: #fff; padding: 10px; border: 1px solid #d0d7de; }
  .filters label { display: inline-block; margin-right: 12px; }
</style>
</head>
<body>
<header><strong>someone-else</strong>${nav}</header>
<main>${content}</main>
</body>
</html>`;
}

function loginPage(error = ''): string {
  return `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><title>登录 · someone-else</title><style>body{font-family:sans-serif;max-width:360px;margin:80px auto}input{width:100%;padding:6px;margin:8px 0}button{padding:6px 14px}</style></head><body><h1>Console 登录</h1>${error ? `<p style="color:#cf222e">${escapeHtml(error)}</p>` : ''}<form method="post" action="/login"><label>口令 <input type="password" name="password" autofocus required></label><button type="submit">登录</button></form></body></html>`;
}

function actionButton(taskId: string, action: string, label: string, csrf: string): string {
  return `<form method="post" action="/tasks/${encodeURIComponent(taskId)}/${action}"><input type="hidden" name="csrf" value="${escapeHtml(csrf)}"><button type="submit">${escapeHtml(label)}</button></form>`;
}

function sendHtml(response: ServerResponse, status: number, html: string): void {
  response
    .writeHead(status, {
      'content-type': 'text/html; charset=utf-8',
      'x-content-type-options': 'nosniff',
      'x-frame-options': 'DENY',
      'content-security-policy': "default-src 'none'; style-src 'unsafe-inline'; form-action 'self'; base-uri 'none'",
    })
    .end(html);
}

function sendJson(response: ServerResponse, status: number, value: unknown): void {
  response
    .writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'x-content-type-options': 'nosniff' })
    .end(JSON.stringify(value));
}

function redirect(response: ServerResponse, location: string): void {
  response.writeHead(303, { location }).end();
}

function readBody(request: IncomingMessage): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    request.on('data', (chunk: Buffer) => {
      size += chunk.length;
      if (size > MAX_BODY) {
        reject(new Error('请求体过大'));
        request.destroy();
        return;
      }
      chunks.push(chunk);
    });
    request.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    request.on('error', reject);
  });
}

function parseCookies(header: string | undefined): Record<string, string> {
  const result: Record<string, string> = {};
  if (!header) return result;
  for (const part of header.split(';')) {
    const index = part.indexOf('=');
    if (index < 0) continue;
    result[part.slice(0, index).trim()] = part.slice(index + 1).trim();
  }
  return result;
}

function safeEqual(a: string, b: string): boolean {
  const left = Buffer.from(a);
  const right = Buffer.from(b);
  if (left.length !== right.length) return false;
  let diff = 0;
  for (let i = 0; i < left.length; i++) diff |= left[i]! ^ right[i]!;
  return diff === 0;
}

function statusLabel(status: TaskState): string {
  const labels: Record<TaskState, string> = {
    clarifying: '澄清中',
    planning: '制定计划',
    awaiting_plan_approval: '待批准计划',
    developing: '开发中',
    checking: '检查中',
    deploying: '部署测试环境',
    delivering: '生成报告',
    delivered: '待合并',
    partial: '部分完成',
    awaiting_owner: '等本人处理',
    stopped: '已叫停',
    taken_over: '本人已接手',
    cancelled: '已取消',
    closed: '已关闭',
  };
  return labels[status];
}
