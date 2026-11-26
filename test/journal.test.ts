import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, utimesSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { Journal } from '../src/journal/journal.ts';
import { tempRoot } from './helpers.ts';

test('追加、哈希链校验和断链检测', () => {
  const dir = tempRoot('twin-journal-');
  const journal = new Journal(dir, []);
  journal.append({ taskId: 'T-0001', kind: 'inbound', data: { text: '需求' } });
  journal.append({ taskId: 'T-0001', kind: 'tool_call', data: { tool: 'read_file' } });
  journal.append({ taskId: 'T-0001', kind: 'transition', data: { to: 'clarifying' } });

  const verified = journal.verify('T-0001');
  assert.equal(verified.ok, true);
  assert.equal(verified.entries, 3);

  const path = join(dir, 'T-0001', 'journal.jsonl');
  const lines = readFileSync(path, 'utf8').split('\n').filter(Boolean);
  const second = JSON.parse(lines[1]!);
  second.data = { tool: 'write_file' };
  lines[1] = JSON.stringify(second);
  writeFileSync(path, `${lines.join('\n')}\n`);

  const broken = journal.verify('T-0001');
  assert.equal(broken.ok, false);
  assert.equal(broken.brokenAtSeq, 2);
});

test('删除中间一行会被发现', () => {
  const dir = tempRoot('twin-journal-');
  const journal = new Journal(dir, []);
  for (let i = 0; i < 3; i++) journal.append({ taskId: 'T-0002', kind: 'tool_call', data: { i } });
  const path = join(dir, 'T-0002', 'journal.jsonl');
  const lines = readFileSync(path, 'utf8').split('\n').filter(Boolean);
  writeFileSync(path, `${[lines[0], lines[2]].join('\n')}\n`);
  const result = journal.verify('T-0002');
  assert.equal(result.ok, false);
});

test('日志自动脱敏，并记录一次 error', () => {
  const dir = tempRoot('twin-journal-');
  const journal = new Journal(dir, ['super-secret-value']);
  journal.append({
    taskId: 'T-0003',
    kind: 'tool_call',
    data: { token: 'ghp_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaa', note: 'super-secret-value' },
  });
  const records = journal.read('T-0003');
  const first = records[0]!;
  const text = JSON.stringify(first.data);
  assert.ok(text.includes('[REDACTED:github_token]'));
  assert.ok(text.includes('[REDACTED:env_value]'));
  assert.ok(records.some((record) => record.kind === 'error'));
});

test('大块内容写 blob，日志只存路径和哈希', () => {
  const dir = tempRoot('twin-journal-');
  const journal = new Journal(dir, []);
  const blob = journal.appendBlob('T-0004', 'x'.repeat(1024));
  assert.equal(blob.bytes, 1024);
  assert.match(blob.path, /T-0004\/blobs\/[0-9a-f]{64}/);
  assert.equal(readFileSync(join(dir, blob.path), 'utf8').length, 1024);
});

test('system 日志单独存放', () => {
  const dir = tempRoot('twin-journal-');
  const journal = new Journal(dir, []);
  journal.append({ taskId: null, kind: 'outbound', data: { audience: 'owner' } });
  assert.equal(journal.read(null).length, 1);
  assert.equal(journal.relativePath(null), 'system/journal.jsonl');
});

test('保留期清理不删未关闭任务', () => {
  const dir = tempRoot('twin-journal-');
  const journal = new Journal(dir, []);
  journal.append({ taskId: 'T-OLD1', kind: 'check', data: {} });
  journal.append({ taskId: 'T-OLD2', kind: 'check', data: {} });
  const old = new Date(0);
  utimesSync(join(dir, 'T-OLD1'), old, old);
  utimesSync(join(dir, 'T-OLD2'), old, old);
  const removed = journal.prune(1, (taskId) => taskId === 'T-OLD2');
  assert.deepEqual(removed, ['T-OLD1']);
  assert.equal(journal.read('T-OLD2').length, 1);
});
