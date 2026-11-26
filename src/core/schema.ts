/**
 * SQLite 结构。执行日志是文件（logs/），数据库只存索引和业务记录。
 * 这里合并了原设计的基础表和本方案新增的 questions / reports /
 * journal_heads / self_checks / corrections。
 */
export const SCHEMA_SQL = `
PRAGMA journal_mode = WAL;
PRAGMA foreign_keys = ON;

CREATE TABLE IF NOT EXISTS meta (
  key   TEXT PRIMARY KEY,
  value TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS tasks (
  task_id       TEXT PRIMARY KEY,
  title         TEXT NOT NULL,
  requester_id  TEXT NOT NULL,
  channel       TEXT NOT NULL,
  status        TEXT NOT NULL,
  plan_gate     TEXT NOT NULL CHECK (plan_gate IN ('auto', 'wait')),
  branch        TEXT,
  base_commit   TEXT,
  head_commit   TEXT,
  test_env_url  TEXT,
  report_version INTEGER NOT NULL DEFAULT 0,
  created_at    TEXT NOT NULL,
  updated_at    TEXT NOT NULL,
  closed_at     TEXT
);
CREATE INDEX IF NOT EXISTS tasks_by_status ON tasks (status, updated_at);

CREATE TABLE IF NOT EXISTS events (
  event_id    INTEGER PRIMARY KEY AUTOINCREMENT,
  task_id     TEXT NOT NULL REFERENCES tasks (task_id) ON DELETE CASCADE,
  type        TEXT NOT NULL,
  actor_kind  TEXT NOT NULL CHECK (actor_kind IN ('requester', 'owner', 'agent', 'system', 'platform')),
  actor_id    TEXT NOT NULL,
  payload_json TEXT NOT NULL,
  created_at  TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS events_by_task ON events (task_id, event_id);

CREATE TABLE IF NOT EXISTS plans (
  task_id     TEXT NOT NULL REFERENCES tasks (task_id) ON DELETE CASCADE,
  version     INTEGER NOT NULL,
  summary     TEXT NOT NULL,
  steps_json  TEXT NOT NULL,
  status      TEXT NOT NULL DEFAULT 'draft',
  created_at  TEXT NOT NULL,
  PRIMARY KEY (task_id, version)
);

CREATE TABLE IF NOT EXISTS decisions (
  decision_id  INTEGER PRIMARY KEY AUTOINCREMENT,
  task_id      TEXT NOT NULL REFERENCES tasks (task_id) ON DELETE CASCADE,
  level        TEXT NOT NULL CHECK (level IN ('L0', 'L1', 'L2', 'L3')),
  rule_id      TEXT,
  question     TEXT NOT NULL,
  chosen       TEXT NOT NULL,
  status       TEXT NOT NULL CHECK (status IN ('confirmed', 'pending_confirm', 'excluded', 'stopped')),
  source       TEXT NOT NULL CHECK (source IN ('decision', 'assumption')),
  commit_ref   TEXT,
  revert_hint  TEXT,
  created_at   TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS decisions_by_task ON decisions (task_id, decision_id);

CREATE TABLE IF NOT EXISTS questions (
  question_id   INTEGER PRIMARY KEY AUTOINCREMENT,
  task_id       TEXT NOT NULL REFERENCES tasks (task_id) ON DELETE CASCADE,
  round         INTEGER NOT NULL,
  text          TEXT NOT NULL,
  options_json  TEXT NOT NULL,
  recommended   TEXT NOT NULL,
  kind          TEXT NOT NULL CHECK (kind IN ('requirement', 'implementation')),
  cost_if_wrong TEXT NOT NULL CHECK (cost_if_wrong IN ('low', 'high')),
  status        TEXT NOT NULL CHECK (status IN ('sent', 'answered', 'filtered', 'stopped')),
  filter_reason TEXT CHECK (filter_reason IN ('answerable', 'implementation', 'low_cost', 'budget')),
  answer        TEXT,
  hit_id        INTEGER REFERENCES rule_hits (hit_id),
  created_at    TEXT NOT NULL,
  answered_at   TEXT
);
CREATE INDEX IF NOT EXISTS questions_by_task ON questions (task_id, round);

CREATE TABLE IF NOT EXISTS rule_hits (
  hit_id      INTEGER PRIMARY KEY AUTOINCREMENT,
  task_id     TEXT REFERENCES tasks (task_id) ON DELETE CASCADE,
  rule_id     TEXT NOT NULL,
  check_kind  TEXT NOT NULL,
  outcome     TEXT NOT NULL,
  detail_json TEXT NOT NULL,
  created_at  TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS outbox (
  outbox_id     INTEGER PRIMARY KEY AUTOINCREMENT,
  task_id       TEXT NOT NULL REFERENCES tasks (task_id) ON DELETE CASCADE,
  kind          TEXT NOT NULL,
  channel       TEXT NOT NULL,
  recipient     TEXT NOT NULL,
  text          TEXT NOT NULL,
  original_text TEXT,
  voiced_text   TEXT,
  voice_fallback INTEGER NOT NULL DEFAULT 0,
  status        TEXT NOT NULL CHECK (status IN ('pending', 'sent', 'failed', 'blocked')),
  error         TEXT,
  created_at    TEXT NOT NULL,
  sent_at       TEXT
);
CREATE INDEX IF NOT EXISTS outbox_pending ON outbox (status, outbox_id);

CREATE TABLE IF NOT EXISTS reports (
  task_id       TEXT NOT NULL REFERENCES tasks (task_id) ON DELETE CASCADE,
  version       INTEGER NOT NULL,
  kind          TEXT NOT NULL CHECK (kind IN ('delivered', 'partial')),
  base_commit   TEXT NOT NULL,
  head_commit   TEXT NOT NULL,
  path          TEXT NOT NULL,
  sha256        TEXT NOT NULL,
  pr_body_synced INTEGER NOT NULL DEFAULT 0,
  created_at    TEXT NOT NULL,
  PRIMARY KEY (task_id, version)
);

CREATE TABLE IF NOT EXISTS pull_requests (
  task_id    TEXT PRIMARY KEY REFERENCES tasks (task_id) ON DELETE CASCADE,
  number     INTEGER NOT NULL,
  url        TEXT NOT NULL,
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS journal_heads (
  task_id   TEXT PRIMARY KEY,
  last_seq  INTEGER NOT NULL,
  last_hash TEXT NOT NULL,
  bytes     INTEGER NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS self_checks (
  check_id    INTEGER PRIMARY KEY AUTOINCREMENT,
  kind        TEXT NOT NULL CHECK (kind IN ('safety_net', 'merge_permission')),
  ok          INTEGER NOT NULL,
  detail_json TEXT NOT NULL,
  effect      TEXT,
  created_at  TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS sessions (
  session_id TEXT PRIMARY KEY,
  task_id    TEXT NOT NULL REFERENCES tasks (task_id) ON DELETE CASCADE,
  phase      TEXT NOT NULL,
  path       TEXT NOT NULL,
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS corrections (
  correction_id INTEGER PRIMARY KEY AUTOINCREMENT,
  task_id       TEXT REFERENCES tasks (task_id) ON DELETE CASCADE,
  target_kind   TEXT NOT NULL CHECK (target_kind IN ('question_sent', 'question_filtered')),
  target_id     INTEGER NOT NULL,
  mark          TEXT NOT NULL CHECK (mark IN ('too_cautious', 'too_bold')),
  note          TEXT,
  created_at    TEXT NOT NULL
);
`;
