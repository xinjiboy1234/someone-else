import {
  closeSync,
  existsSync,
  fsyncSync,
  mkdirSync,
  openSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  writeFileSync,
  writeSync,
} from 'node:fs';
import { dirname, join, relative } from 'node:path';
import { sha256, nowIso, truncate } from '../util/misc.ts';
import { collectSecretValues, redactValue } from '../util/redact.ts';
import type { JournalEntry, JournalKind, Phase } from '../core/types.ts';

const GENESIS = '0'.repeat(64);
const MAX_INLINE_BYTES = 8 * 1024;

export class JournalWriteError extends Error {
  readonly taskId: string | null;

  constructor(taskId: string | null, cause: unknown) {
    super(`执行日志写入失败（task=${taskId ?? 'system'}）：${cause instanceof Error ? cause.message : String(cause)}`);
    this.name = 'JournalWriteError';
    this.taskId = taskId;
  }
}

export interface JournalAppendInput {
  taskId: string | null;
  kind: JournalKind;
  phase?: Phase;
  attempt?: number;
  data: unknown;
}

export interface JournalRecord extends JournalEntry {
  hash: string;
}

export class Journal {
  readonly logsDir: string;
  private readonly secretValues: string[];
  private readonly heads = new Map<string, { seq: number; hash: string }>();

  constructor(logsDir: string, secretValues: string[] = collectSecretValues()) {
    this.logsDir = logsDir;
    this.secretValues = secretValues;
    mkdirSync(join(logsDir, 'system'), { recursive: true });
  }

  append(input: JournalAppendInput): JournalRecord {
    const key = input.taskId ?? 'system';
    const head = this.head(key);
    const seq = head.seq + 1;
    const redacted = redactValue(input.data, this.secretValues);
    const base = {
      ts: nowIso(),
      taskId: input.taskId,
      seq,
      ...(input.phase ? { phase: input.phase } : {}),
      ...(input.attempt !== undefined ? { attempt: input.attempt } : {}),
      kind: input.kind,
      data: redacted.value,
      prevHash: head.hash,
    };
    const hash = sha256(canonicalJson(base));
    const record: JournalRecord = { ...base, hash };
    const line = `${JSON.stringify(record)}\n`;
    const path = this.pathFor(input.taskId);
    try {
      mkdirSync(dirname(path), { recursive: true });
      const fd = openSync(path, 'a');
      try {
        writeSync(fd, line, null, 'utf8');
        fsyncSync(fd);
      } finally {
        closeSync(fd);
      }
    } catch (error) {
      throw new JournalWriteError(input.taskId, error);
    }
    this.heads.set(key, { seq, hash });
    if (redacted.hits.length > 0) {
      this.appendRedactionNotice(input.taskId, redacted.hits);
    }
    return record;
  }

  appendBlob(taskId: string | null, content: string | Buffer): { path: string; sha256: string; bytes: number } {
    const buffer = Buffer.isBuffer(content) ? content : Buffer.from(content, 'utf8');
    const digest = sha256(buffer);
    const relativePath = join(taskId ?? 'system', 'blobs', digest).replace(/\\/g, '/');
    const fullPath = join(this.logsDir, relativePath);
    mkdirSync(dirname(fullPath), { recursive: true });
    if (!existsSync(fullPath)) writeFileSync(fullPath, buffer);
    return { path: relativePath, sha256: digest, bytes: buffer.length };
  }

  maybeBlob(taskId: string | null, data: unknown): unknown {
    const text = typeof data === 'string' ? data : JSON.stringify(data);
    if (text === undefined || Buffer.byteLength(text, 'utf8') <= MAX_INLINE_BYTES) return data;
    const blob = this.appendBlob(taskId, text);
    return { blob: blob.path, sha256: blob.sha256, bytes: blob.bytes, preview: truncate(text, 2048) };
  }

  read(taskId: string | null): JournalRecord[] {
    const path = this.pathFor(taskId);
    if (!existsSync(path)) return [];
    const lines = readFileSync(path, 'utf8').split('\n').filter((line) => line.trim() !== '');
    const records: JournalRecord[] = [];
    for (const line of lines) {
      try {
        records.push(JSON.parse(line) as JournalRecord);
      } catch {
        // 坏行保留在原文件里，由 verify 报告。
      }
    }
    return records;
  }

  readAfter(taskId: string | null, seq: number, limit = 500): JournalRecord[] {
    return this.read(taskId).filter((entry) => entry.seq > seq).slice(0, limit);
  }

  page(taskId: string | null, offset: number, limit = 500): { entries: JournalRecord[]; total: number } {
    const entries = this.read(taskId);
    return { entries: entries.slice(offset, offset + limit), total: entries.length };
  }

  verify(taskId: string | null): { ok: boolean; entries: number; brokenAtSeq: number | null; message: string | null } {
    const path = this.pathFor(taskId);
    if (!existsSync(path)) return { ok: true, entries: 0, brokenAtSeq: null, message: null };
    const raw = readFileSync(path, 'utf8').split('\n').filter((line) => line.trim() !== '');
    let previousHash = GENESIS;
    let expectedSeq = 1;
    for (const line of raw) {
      let record: JournalRecord;
      try {
        record = JSON.parse(line) as JournalRecord;
      } catch {
        return { ok: false, entries: raw.length, brokenAtSeq: expectedSeq, message: '存在无法解析的记录' };
      }
      if (record.seq !== expectedSeq) {
        return {
          ok: false,
          entries: raw.length,
          brokenAtSeq: record.seq,
          message: `seq 不连续：期望 ${expectedSeq}，实际 ${record.seq}`,
        };
      }
      if (record.prevHash !== previousHash) {
        return {
          ok: false,
          entries: raw.length,
          brokenAtSeq: record.seq,
          message: `prevHash 不匹配（seq ${record.seq}）`,
        };
      }
      const { hash: _hash, ...base } = record;
      const computed = sha256(canonicalJson(base));
      if (computed !== record.hash) {
        return {
          ok: false,
          entries: raw.length,
          brokenAtSeq: record.seq,
          message: `记录内容被修改（seq ${record.seq}）`,
        };
      }
      previousHash = record.hash;
      expectedSeq++;
    }
    return { ok: true, entries: raw.length, brokenAtSeq: null, message: null };
  }

  summary(taskId: string): Record<string, unknown> {
    const entries = this.read(taskId);
    const counts: Record<string, number> = {};
    let costUsd = 0;
    let inputTokens = 0;
    let outputTokens = 0;
    let blocks = 0;
    let last: string | null = null;
    for (const entry of entries) {
      counts[entry.kind] = (counts[entry.kind] ?? 0) + 1;
      last = entry.ts;
      if (entry.kind === 'model_call' && isObject(entry.data)) {
        if (typeof entry.data['costUsd'] === 'number') costUsd += entry.data['costUsd'];
        if (typeof entry.data['inputTokens'] === 'number') inputTokens += entry.data['inputTokens'];
        if (typeof entry.data['outputTokens'] === 'number') outputTokens += entry.data['outputTokens'];
      }
      if (entry.kind === 'tool_blocked') blocks++;
    }
    const summary = {
      taskId,
      entries: entries.length,
      kinds: counts,
      modelCalls: counts['model_call'] ?? 0,
      toolCalls: counts['tool_call'] ?? 0,
      blockedCalls: blocks,
      costUsd: Number(costUsd.toFixed(6)),
      inputTokens,
      outputTokens,
      firstTs: entries[0]?.ts ?? null,
      lastTs: last,
    };
    const path = join(this.logsDir, taskId, 'summary.json');
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, `${JSON.stringify(summary, null, 2)}\n`, 'utf8');
    return summary;
  }

  prune(retentionDays: number, keepTask: (taskId: string) => boolean): string[] {
    if (retentionDays <= 0) return [];
    const cutoff = Date.now() - retentionDays * 24 * 60 * 60 * 1000;
    const removed: string[] = [];
    let names: string[];
    try {
      names = readdirSync(this.logsDir, { withFileTypes: true })
        .filter((entry) => entry.isDirectory() && entry.name !== 'system')
        .map((entry) => entry.name);
    } catch {
      return [];
    }
    for (const taskId of names) {
      if (keepTask(taskId)) continue;
      const statPath = join(this.logsDir, taskId);
      try {
        const mtime = statSync(statPath).mtimeMs;
        if (mtime < cutoff) {
          rmSync(statPath, { recursive: true, force: true });
          removed.push(taskId);
        }
      } catch {
        // 单个任务清理失败不影响其他任务。
      }
    }
    return removed;
  }

  relativePath(taskId: string | null): string {
    return relative(this.logsDir, this.pathFor(taskId)).replace(/\\/g, '/');
  }

  size(taskId: string | null): number {
    const path = this.pathFor(taskId);
    try {
      return statSync(path).size;
    } catch {
      return 0;
    }
  }

  private pathFor(taskId: string | null): string {
    return taskId === null
      ? join(this.logsDir, 'system', 'journal.jsonl')
      : join(this.logsDir, taskId, 'journal.jsonl');
  }

  private head(key: string): { seq: number; hash: string } {
    const cached = this.heads.get(key);
    if (cached) return cached;
    const path = key === 'system' ? this.pathFor(null) : this.pathFor(key);
    let seq = 0;
    let hash = GENESIS;
    if (existsSync(path)) {
      const lines = readFileSync(path, 'utf8').split('\n').filter((line) => line.trim() !== '');
      const last = lines[lines.length - 1];
      if (last) {
        try {
          const parsed = JSON.parse(last) as JournalRecord;
          seq = parsed.seq;
          hash = parsed.hash;
        } catch {
          throw new JournalWriteError(key === 'system' ? null : key, '日志末行无法解析，拒绝继续追加');
        }
      }
    }
    const head = { seq, hash };
    this.heads.set(key, head);
    return head;
  }

  private appendRedactionNotice(taskId: string | null, hits: string[]): void {
    try {
      const record = this.append({
        taskId,
        kind: 'error',
        data: { module: 'journal', message: 'redaction_applied', types: hits },
      });
      // 只为了把顺序写进日志，避免递归。
      void record;
    } catch {
      // 脱敏提示写不进去时，不能让原始内容泄露，直接吞掉。
    }
  }
}

function canonicalJson(value: unknown): string {
  return JSON.stringify(value);
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}
