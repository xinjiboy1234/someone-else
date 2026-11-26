import type { DatabaseSync } from 'node:sqlite';
import { rowToNumber, type TwinDb } from './db.ts';
import type {
  ActorKind,
  CandidateQuestion,
  Decision,
  DecisionLevel,
  DecisionStatus,
  EventType,
  OutboxKind,
  OutboxMessage,
  OutboxStatus,
  Plan,
  PlanGate,
  QuestionRecord,
  QuestionStatus,
  ReportRecord,
  StoredEvent,
  Task,
  TaskState,
} from './types.ts';
import { nowIso } from '../util/misc.ts';

type Row = Record<string, unknown>;

export interface CreateTaskInput {
  title: string;
  requesterId: string;
  channel: string;
  planGate: PlanGate;
  baseCommit?: string | null;
}

export interface NewOutbox {
  taskId: string;
  kind: OutboxKind;
  channel: string;
  recipient: string;
  text: string;
}

export interface NewDecision {
  taskId: string;
  level: DecisionLevel;
  ruleId?: string | null;
  question: string;
  chosen: string;
  status: DecisionStatus;
  source: 'decision' | 'assumption';
  commitRef?: string | null;
  revertHint?: string | null;
}

export interface RuleHitInput {
  taskId: string | null;
  ruleId: string;
  checkKind: 'code' | 'model';
  outcome: string;
  detail: unknown;
}

export class Store {
  private readonly database: DatabaseSync;

  constructor(db: TwinDb) {
    this.database = db.db;
  }

  nextTaskId(): string {
    const row = this.database
      .prepare("SELECT MAX(CAST(SUBSTR(task_id, 3) AS INTEGER)) AS n FROM tasks")
      .get() as Row | undefined;
    const next = rowToNumber(row?.['n'] ?? 0) + 1;
    return `T-${String(next).padStart(4, '0')}`;
  }

  createTask(input: CreateTaskInput): Task {
    const taskId = this.nextTaskId();
    const ts = nowIso();
    this.database
      .prepare(
        `INSERT INTO tasks (task_id, title, requester_id, channel, status, plan_gate, branch, base_commit, head_commit, test_env_url, report_version, created_at, updated_at, closed_at)
         VALUES (?, ?, ?, ?, 'clarifying', ?, NULL, ?, NULL, NULL, 0, ?, ?, NULL)`,
      )
      .run(taskId, input.title, input.requesterId, input.channel, input.planGate, input.baseCommit ?? null, ts, ts);
    const task = this.getTask(taskId);
    if (!task) throw new Error(`创建任务 ${taskId} 失败`);
    return task;
  }

  getTask(taskId: string): Task | null {
    const row = this.database
      .prepare(
        `SELECT task_id AS taskId, title, requester_id AS requesterId, channel, status, plan_gate AS planGate,
                branch, base_commit AS baseCommit, head_commit AS headCommit, test_env_url AS testEnvUrl,
                report_version AS reportVersion, created_at AS createdAt, updated_at AS updatedAt, closed_at AS closedAt
         FROM tasks WHERE task_id = ?`,
      )
      .get(taskId) as Row | undefined;
    return row ? mapTask(row) : null;
  }

  requireTask(taskId: string): Task {
    const task = this.getTask(taskId);
    if (!task) throw new Error(`任务 ${taskId} 不存在`);
    return task;
  }

  findTaskByBranch(branch: string): Task | null {
    const row = this.database
      .prepare(
        `SELECT task_id AS taskId, title, requester_id AS requesterId, channel, status, plan_gate AS planGate,
                branch, base_commit AS baseCommit, head_commit AS headCommit, test_env_url AS testEnvUrl,
                report_version AS reportVersion, created_at AS createdAt, updated_at AS updatedAt, closed_at AS closedAt
         FROM tasks WHERE branch = ? LIMIT 1`,
      )
      .get(branch) as Row | undefined;
    return row ? mapTask(row) : null;
  }

  listTasks(status?: TaskState): Task[] {
    const sql = `SELECT task_id AS taskId, title, requester_id AS requesterId, channel, status, plan_gate AS planGate,
                        branch, base_commit AS baseCommit, head_commit AS headCommit, test_env_url AS testEnvUrl,
                        report_version AS reportVersion, created_at AS createdAt, updated_at AS updatedAt, closed_at AS closedAt
                 FROM tasks ${status ? 'WHERE status = ?' : ''}
                 ORDER BY updated_at DESC, task_id DESC`;
    const rows = (status ? this.database.prepare(sql).all(status) : this.database.prepare(sql).all()) as Row[];
    return rows.map(mapTask);
  }

  updateTask(taskId: string, fields: Partial<Pick<Task, 'status' | 'branch' | 'baseCommit' | 'headCommit' | 'testEnvUrl' | 'reportVersion' | 'closedAt'>>): void {
    const mapping: Record<string, string> = {
      status: 'status',
      branch: 'branch',
      baseCommit: 'base_commit',
      headCommit: 'head_commit',
      testEnvUrl: 'test_env_url',
      reportVersion: 'report_version',
      closedAt: 'closed_at',
    };
    const sets: string[] = [];
    const values: Array<string | number | null> = [];
    for (const [key, column] of Object.entries(mapping)) {
      const value = fields[key as keyof typeof fields];
      if (value === undefined) continue;
      sets.push(`${column} = ?`);
      values.push(value as string | number | null);
    }
    sets.push('updated_at = ?');
    values.push(nowIso());
    values.push(taskId);
    this.database.prepare(`UPDATE tasks SET ${sets.join(', ')} WHERE task_id = ?`).run(...values);
  }

  appendEvent(taskId: string, type: EventType, actorKind: ActorKind, actorId: string, payload: Record<string, unknown>): StoredEvent {
    const ts = nowIso();
    const result = this.database
      .prepare('INSERT INTO events (task_id, type, actor_kind, actor_id, payload_json, created_at) VALUES (?, ?, ?, ?, ?, ?)')
      .run(taskId, type, actorKind, actorId, JSON.stringify(payload), ts);
    return {
      eventId: rowToNumber(result.lastInsertRowid),
      taskId,
      type,
      actorKind,
      actorId,
      payload,
      createdAt: ts,
    };
  }

  listEvents(taskId: string): StoredEvent[] {
    const rows = this.database
      .prepare(
        `SELECT event_id AS eventId, task_id AS taskId, type, actor_kind AS actorKind, actor_id AS actorId,
                payload_json AS payloadJson, created_at AS createdAt
         FROM events WHERE task_id = ? ORDER BY event_id`,
      )
      .all(taskId) as Row[];
    return rows.map((row) => ({
      eventId: rowToNumber(row['eventId']),
      taskId: String(row['taskId']),
      type: String(row['type']) as EventType,
      actorKind: String(row['actorKind']) as ActorKind,
      actorId: String(row['actorId']),
      payload: parseJsonObject(row['payloadJson']),
      createdAt: String(row['createdAt']),
    }));
  }

  listAllEvents(limit = 200): StoredEvent[] {
    const rows = this.database
      .prepare(
        `SELECT event_id AS eventId, task_id AS taskId, type, actor_kind AS actorKind, actor_id AS actorId,
                payload_json AS payloadJson, created_at AS createdAt
         FROM events ORDER BY event_id DESC LIMIT ?`,
      )
      .all(limit) as Row[];
    return rows.reverse().map((row) => ({
      eventId: rowToNumber(row['eventId']),
      taskId: String(row['taskId']),
      type: String(row['type']) as EventType,
      actorKind: String(row['actorKind']) as ActorKind,
      actorId: String(row['actorId']),
      payload: parseJsonObject(row['payloadJson']),
      createdAt: String(row['createdAt']),
    }));
  }

  savePlan(taskId: string, plan: Plan): number {
    const row = this.database
      .prepare('SELECT COALESCE(MAX(version), 0) AS v FROM plans WHERE task_id = ?')
      .get(taskId) as Row;
    const version = rowToNumber(row['v']) + 1;
    this.database
      .prepare('INSERT INTO plans (task_id, version, summary, steps_json, status, created_at) VALUES (?, ?, ?, ?, ?, ?)')
      .run(taskId, version, plan.summary, JSON.stringify(plan.steps), 'draft', nowIso());
    return version;
  }

  latestPlan(taskId: string): (Plan & { version: number }) | null {
    const row = this.database
      .prepare('SELECT version, summary, steps_json AS stepsJson FROM plans WHERE task_id = ? ORDER BY version DESC LIMIT 1')
      .get(taskId) as Row | undefined;
    if (!row) return null;
    return {
      version: rowToNumber(row['version']),
      summary: String(row['summary']),
      steps: parseJsonArray(row['stepsJson']) as Plan['steps'],
    };
  }

  addDecision(input: NewDecision): number {
    const result = this.database
      .prepare(
        `INSERT INTO decisions (task_id, level, rule_id, question, chosen, status, source, commit_ref, revert_hint, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        input.taskId,
        input.level,
        input.ruleId ?? null,
        input.question,
        input.chosen,
        input.status,
        input.source,
        input.commitRef ?? null,
        input.revertHint ?? null,
        nowIso(),
      );
    return rowToNumber(result.lastInsertRowid);
  }

  listDecisions(taskId: string): Decision[] {
    const rows = this.database
      .prepare(
        `SELECT decision_id AS decisionId, task_id AS taskId, level, rule_id AS ruleId, question, chosen, status,
                source, commit_ref AS commitRef, revert_hint AS revertHint, created_at AS createdAt
         FROM decisions WHERE task_id = ? ORDER BY decision_id`,
      )
      .all(taskId) as Row[];
    return rows.map((row) => ({
      decisionId: rowToNumber(row['decisionId']),
      taskId: String(row['taskId']),
      level: String(row['level']) as DecisionLevel,
      ruleId: row['ruleId'] === null ? null : String(row['ruleId']),
      question: String(row['question']),
      chosen: String(row['chosen']),
      status: String(row['status']) as DecisionStatus,
      source: String(row['source']) as 'decision' | 'assumption',
      commitRef: row['commitRef'] === null ? null : String(row['commitRef']),
      revertHint: row['revertHint'] === null ? null : String(row['revertHint']),
      createdAt: String(row['createdAt']),
    }));
  }

  setDecisionStatus(decisionId: number, status: DecisionStatus, chosen?: string): void {
    if (chosen === undefined) {
      this.database.prepare('UPDATE decisions SET status = ? WHERE decision_id = ?').run(status, decisionId);
      return;
    }
    this.database
      .prepare('UPDATE decisions SET status = ?, chosen = ? WHERE decision_id = ?')
      .run(status, chosen, decisionId);
  }

  addQuestion(taskId: string, round: number, question: CandidateQuestion, status: QuestionStatus, filterReason: QuestionRecord['filterReason'] = null): number {
    const result = this.database
      .prepare(
        `INSERT INTO questions (task_id, round, text, options_json, recommended, kind, cost_if_wrong, status, filter_reason, answer, hit_id, created_at, answered_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, NULL, ?, NULL)`,
      )
      .run(
        taskId,
        round,
        question.text,
        JSON.stringify(question.options),
        question.recommended,
        question.kind,
        question.costIfWrong,
        status,
        filterReason,
        nowIso(),
      );
    return rowToNumber(result.lastInsertRowid);
  }

  listQuestions(taskId: string): QuestionRecord[] {
    const rows = this.database
      .prepare(
        `SELECT question_id AS questionId, task_id AS taskId, round, text, options_json AS optionsJson,
                recommended, kind, cost_if_wrong AS costIfWrong, status, filter_reason AS filterReason,
                answer, hit_id AS hitId, created_at AS createdAt, answered_at AS answeredAt
         FROM questions WHERE task_id = ? ORDER BY question_id`,
      )
      .all(taskId) as Row[];
    return rows.map((row) => ({
      questionId: rowToNumber(row['questionId']),
      taskId: String(row['taskId']),
      round: rowToNumber(row['round']),
      text: String(row['text']),
      options: parseJsonArray(row['optionsJson']).map(String),
      recommended: String(row['recommended']),
      kind: String(row['kind']) as 'requirement' | 'implementation',
      costIfWrong: String(row['costIfWrong']) as 'low' | 'high',
      status: String(row['status']) as QuestionStatus,
      filterReason: row['filterReason'] === null ? null : (String(row['filterReason']) as QuestionRecord['filterReason']),
      answer: row['answer'] === null ? null : String(row['answer']),
      hitId: row['hitId'] === null ? null : rowToNumber(row['hitId']),
      createdAt: String(row['createdAt']),
      answeredAt: row['answeredAt'] === null ? null : String(row['answeredAt']),
    }));
  }

  countQuestions(taskId: string, statuses: QuestionStatus[] = ['sent', 'answered']): number {
    const placeholders = statuses.map(() => '?').join(', ');
    const row = this.database
      .prepare(`SELECT COUNT(*) AS n FROM questions WHERE task_id = ? AND status IN (${placeholders})`)
      .get(taskId, ...statuses) as Row;
    return rowToNumber(row['n']);
  }

  answerQuestion(questionId: number, answer: string): void {
    this.database
      .prepare("UPDATE questions SET status = 'answered', answer = ?, answered_at = ? WHERE question_id = ?")
      .run(answer, nowIso(), questionId);
  }

  addOutbox(input: NewOutbox): number {
    const result = this.database
      .prepare(
        `INSERT INTO outbox (task_id, kind, channel, recipient, text, original_text, voiced_text, voice_fallback, status, error, created_at, sent_at)
         VALUES (?, ?, ?, ?, ?, NULL, NULL, 0, 'pending', NULL, ?, NULL)`,
      )
      .run(input.taskId, input.kind, input.channel, input.recipient, input.text, nowIso());
    return rowToNumber(result.lastInsertRowid);
  }

  getOutbox(outboxId: number): OutboxMessage | null {
    const row = this.database
      .prepare(
        `SELECT outbox_id AS outboxId, task_id AS taskId, kind, channel, recipient, text, original_text AS originalText,
                voiced_text AS voicedText, voice_fallback AS voiceFallback, status, error, created_at AS createdAt, sent_at AS sentAt
         FROM outbox WHERE outbox_id = ?`,
      )
      .get(outboxId) as Row | undefined;
    return row ? mapOutbox(row) : null;
  }

  listOutbox(taskId: string): OutboxMessage[] {
    const rows = this.database
      .prepare(
        `SELECT outbox_id AS outboxId, task_id AS taskId, kind, channel, recipient, text, original_text AS originalText,
                voiced_text AS voicedText, voice_fallback AS voiceFallback, status, error, created_at AS createdAt, sent_at AS sentAt
         FROM outbox WHERE task_id = ? ORDER BY outbox_id`,
      )
      .all(taskId) as Row[];
    return rows.map(mapOutbox);
  }

  pendingOutbox(limit = 50): OutboxMessage[] {
    const rows = this.database
      .prepare(
        `SELECT outbox_id AS outboxId, task_id AS taskId, kind, channel, recipient, text, original_text AS originalText,
                voiced_text AS voicedText, voice_fallback AS voiceFallback, status, error, created_at AS createdAt, sent_at AS sentAt
         FROM outbox WHERE status = 'pending' ORDER BY outbox_id LIMIT ?`,
      )
      .all(limit) as Row[];
    return rows.map(mapOutbox);
  }

  updateOutboxVoice(outboxId: number, originalText: string, voicedText: string, fallback: boolean): void {
    this.database
      .prepare('UPDATE outbox SET original_text = ?, voiced_text = ?, voice_fallback = ? WHERE outbox_id = ?')
      .run(originalText, voicedText, fallback ? 1 : 0, outboxId);
  }

  markOutbox(outboxId: number, status: OutboxStatus, error: string | null = null): void {
    this.database
      .prepare('UPDATE outbox SET status = ?, error = ?, sent_at = ? WHERE outbox_id = ?')
      .run(status, error, status === 'sent' ? nowIso() : null, outboxId);
  }

  addReport(record: Omit<ReportRecord, 'createdAt'>): void {
    this.database
      .prepare(
        `INSERT INTO reports (task_id, version, kind, base_commit, head_commit, path, sha256, pr_body_synced, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        record.taskId,
        record.version,
        record.kind,
        record.baseCommit,
        record.headCommit,
        record.path,
        record.sha256,
        record.prBodySynced ? 1 : 0,
        nowIso(),
      );
  }

  listReports(taskId: string): ReportRecord[] {
    const rows = this.database
      .prepare(
        `SELECT task_id AS taskId, version, kind, base_commit AS baseCommit, head_commit AS headCommit,
                path, sha256, pr_body_synced AS prBodySynced, created_at AS createdAt
         FROM reports WHERE task_id = ? ORDER BY version`,
      )
      .all(taskId) as Row[];
    return rows.map((row) => ({
      taskId: String(row['taskId']),
      version: rowToNumber(row['version']),
      kind: String(row['kind']) as 'delivered' | 'partial',
      baseCommit: String(row['baseCommit']),
      headCommit: String(row['headCommit']),
      path: String(row['path']),
      sha256: String(row['sha256']),
      prBodySynced: rowToNumber(row['prBodySynced']) === 1,
      createdAt: String(row['createdAt']),
    }));
  }

  latestReport(taskId: string): ReportRecord | null {
    const all = this.listReports(taskId);
    return all.length > 0 ? all[all.length - 1]! : null;
  }

  markReportSynced(taskId: string, version: number, synced: boolean): void {
    this.database
      .prepare('UPDATE reports SET pr_body_synced = ? WHERE task_id = ? AND version = ?')
      .run(synced ? 1 : 0, taskId, version);
  }

  addRuleHit(input: RuleHitInput): number {
    const result = this.database
      .prepare('INSERT INTO rule_hits (task_id, rule_id, check_kind, outcome, detail_json, created_at) VALUES (?, ?, ?, ?, ?, ?)')
      .run(input.taskId, input.ruleId, input.checkKind, input.outcome, JSON.stringify(input.detail), nowIso());
    return rowToNumber(result.lastInsertRowid);
  }

  listRuleHits(taskId: string): Array<{ ruleId: string; checkKind: string; outcome: string; detail: unknown; createdAt: string }> {
    const rows = this.database
      .prepare(
        `SELECT rule_id AS ruleId, check_kind AS checkKind, outcome, detail_json AS detailJson, created_at AS createdAt
         FROM rule_hits WHERE task_id = ? ORDER BY hit_id`,
      )
      .all(taskId) as Row[];
    return rows.map((row) => ({
      ruleId: String(row['ruleId']),
      checkKind: String(row['checkKind']),
      outcome: String(row['outcome']),
      detail: parseJsonValue(row['detailJson']),
      createdAt: String(row['createdAt']),
    }));
  }

  addSelfCheck(kind: 'safety_net' | 'merge_permission', ok: boolean, detail: unknown, effect: string | null): void {
    this.database
      .prepare('INSERT INTO self_checks (kind, ok, detail_json, effect, created_at) VALUES (?, ?, ?, ?, ?)')
      .run(kind, ok ? 1 : 0, JSON.stringify(detail), effect, nowIso());
  }

  latestSelfChecks(): Array<{ checkId: number; kind: string; ok: boolean; detail: unknown; effect: string | null; createdAt: string }> {
    const rows = this.database
      .prepare(
        `SELECT check_id AS checkId, kind, ok, detail_json AS detailJson, effect, created_at AS createdAt
         FROM self_checks WHERE check_id IN (SELECT MAX(check_id) FROM self_checks GROUP BY kind)
         ORDER BY check_id DESC`,
      )
      .all() as Row[];
    return rows.map((row) => ({
      checkId: rowToNumber(row['checkId']),
      kind: String(row['kind']),
      ok: rowToNumber(row['ok']) === 1,
      detail: parseJsonValue(row['detailJson']),
      effect: row['effect'] === null ? null : String(row['effect']),
      createdAt: String(row['createdAt']),
    }));
  }

  updateJournalHead(taskId: string, seq: number, hash: string, bytes: number): void {
    this.database
      .prepare(
        `INSERT INTO journal_heads (task_id, last_seq, last_hash, bytes, updated_at) VALUES (?, ?, ?, ?, ?)
         ON CONFLICT(task_id) DO UPDATE SET last_seq = excluded.last_seq, last_hash = excluded.last_hash,
           bytes = excluded.bytes, updated_at = excluded.updated_at`,
      )
      .run(taskId, seq, hash, bytes, nowIso());
  }

  getJournalHead(taskId: string): { lastSeq: number; lastHash: string; bytes: number } | null {
    const row = this.database
      .prepare('SELECT last_seq AS lastSeq, last_hash AS lastHash, bytes FROM journal_heads WHERE task_id = ?')
      .get(taskId) as Row | undefined;
    if (!row) return null;
    return {
      lastSeq: rowToNumber(row['lastSeq']),
      lastHash: String(row['lastHash']),
      bytes: rowToNumber(row['bytes']),
    };
  }

  addCorrection(taskId: string, targetKind: 'question_sent' | 'question_filtered', targetId: number, mark: 'too_cautious' | 'too_bold', note: string | null): void {
    this.database
      .prepare('INSERT INTO corrections (task_id, target_kind, target_id, mark, note, created_at) VALUES (?, ?, ?, ?, ?, ?)')
      .run(taskId, targetKind, targetId, mark, note, nowIso());
  }

  listCorrections(taskId: string): Array<{ correctionId: number; targetKind: string; targetId: number; mark: string; note: string | null; createdAt: string }> {
    const rows = this.database
      .prepare(
        `SELECT correction_id AS correctionId, target_kind AS targetKind, target_id AS targetId, mark, note, created_at AS createdAt
         FROM corrections WHERE task_id = ? ORDER BY correction_id`,
      )
      .all(taskId) as Row[];
    return rows.map((row) => ({
      correctionId: rowToNumber(row['correctionId']),
      targetKind: String(row['targetKind']),
      targetId: rowToNumber(row['targetId']),
      mark: String(row['mark']),
      note: row['note'] === null ? null : String(row['note']),
      createdAt: String(row['createdAt']),
    }));
  }

  findFamiliarAnswer(requesterId: string, keywords: string[], sinceIso: string): { answer: string; text: string; createdAt: string } | null {
    const rows = this.database
      .prepare(
        `SELECT q.text AS text, q.answer AS answer, q.created_at AS createdAt
         FROM questions q JOIN tasks t ON t.task_id = q.task_id
         WHERE t.requester_id = ? AND q.status = 'answered' AND q.answer IS NOT NULL AND q.created_at >= ?
         ORDER BY q.question_id DESC LIMIT 50`,
      )
      .all(requesterId, sinceIso) as Row[];
    for (const row of rows) {
      const text = String(row['text']);
      if (keywords.some((keyword) => keyword.length > 0 && text.includes(keyword))) {
        return { answer: String(row['answer']), text, createdAt: String(row['createdAt']) };
      }
    }
    return null;
  }

  addSession(sessionId: string, taskId: string, phase: string, path: string): void {
    this.database
      .prepare('INSERT INTO sessions (session_id, task_id, phase, path, created_at) VALUES (?, ?, ?, ?, ?)')
      .run(sessionId, taskId, phase, path, nowIso());
  }

  savePullRequest(taskId: string, number: number, url: string): void {
    this.database
      .prepare(
        `INSERT INTO pull_requests (task_id, number, url, created_at) VALUES (?, ?, ?, ?)
         ON CONFLICT(task_id) DO UPDATE SET number = excluded.number, url = excluded.url`,
      )
      .run(taskId, number, url, nowIso());
  }

  getPullRequest(taskId: string): { number: number; url: string } | null {
    const row = this.database
      .prepare('SELECT number, url FROM pull_requests WHERE task_id = ?')
      .get(taskId) as Row | undefined;
    if (!row) return null;
    return { number: rowToNumber(row['number']), url: String(row['url']) };
  }

  addErrorLogSeed(): void {
    this.database.prepare("INSERT OR REPLACE INTO meta (key, value) VALUES ('schema_version', '1')").run();
  }
}

function mapTask(row: Row): Task {
  return {
    taskId: String(row['taskId']),
    title: String(row['title']),
    requesterId: String(row['requesterId']),
    channel: String(row['channel']),
    status: String(row['status']) as TaskState,
    planGate: String(row['planGate']) as PlanGate,
    branch: row['branch'] === null ? null : String(row['branch']),
    baseCommit: row['baseCommit'] === null ? null : String(row['baseCommit']),
    headCommit: row['headCommit'] === null ? null : String(row['headCommit']),
    testEnvUrl: row['testEnvUrl'] === null ? null : String(row['testEnvUrl']),
    reportVersion: rowToNumber(row['reportVersion']),
    createdAt: String(row['createdAt']),
    updatedAt: String(row['updatedAt']),
    closedAt: row['closedAt'] === null ? null : String(row['closedAt']),
  };
}

function mapOutbox(row: Row): OutboxMessage {
  return {
    outboxId: rowToNumber(row['outboxId']),
    taskId: String(row['taskId']),
    kind: String(row['kind']) as OutboxKind,
    channel: String(row['channel']),
    recipient: String(row['recipient']),
    text: String(row['text']),
    originalText: row['originalText'] === null ? null : String(row['originalText']),
    voicedText: row['voicedText'] === null ? null : String(row['voicedText']),
    voiceFallback: rowToNumber(row['voiceFallback']) === 1,
    status: String(row['status']) as OutboxStatus,
    error: row['error'] === null ? null : String(row['error']),
    createdAt: String(row['createdAt']),
    sentAt: row['sentAt'] === null ? null : String(row['sentAt']),
  };
}

function parseJsonObject(value: unknown): Record<string, unknown> {
  const parsed = parseJsonValue(value);
  return typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : {};
}

function parseJsonArray(value: unknown): unknown[] {
  const parsed = parseJsonValue(value);
  return Array.isArray(parsed) ? parsed : [];
}

function parseJsonValue(value: unknown): unknown {
  try {
    return JSON.parse(String(value));
  } catch {
    return null;
  }
}
