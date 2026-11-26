import test from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { TwinDb } from '../src/core/db.ts';
import { Store } from '../src/core/store.ts';
import { Journal } from '../src/journal/journal.ts';
import { loadRules } from '../src/rules/load.ts';
import { loadPersona } from '../src/notify/persona.ts';
import { Sender } from '../src/notify/sender.ts';
import { HeuristicIdentityClassifier, type VoiceRewriter } from '../src/notify/voice.ts';
import type { Notifier, OwnerNotifier } from '../src/notify/notifier.ts';
import type { Task } from '../src/core/types.ts';
import { tempRoot, workspace } from './helpers.ts';

class RecordingNotifier implements Notifier {
  sent: Array<{ channel: string; recipient: string; text: string }> = [];
  async send(channel: string, recipient: string, text: string) {
    this.sent.push({ channel, recipient, text });
    return { ok: true, detail: 'recorded' };
  }
}

class RecordingOwner implements OwnerNotifier {
  notices: Array<{ level: string; taskId: string | null; detail: string }> = [];
  notify(level: 'info' | 'delivery' | 'blocking', taskId: string | null, detail: string) {
    this.notices.push({ level, taskId, detail });
  }
}

function setup(options: { voice?: VoiceRewriter; channel?: string; kind?: 'ask_requester' | 'delivered_notice' } = {}) {
  const dir = tempRoot('twin-sender-');
  const db = new TwinDb(':memory:');
  const store = new Store(db);
  const journal = new Journal(join(dir, 'logs'), []);
  const rules = loadRules(join(workspace, 'rules'));
  const persona = loadPersona(join(workspace, 'persona'));
  const notifier = new RecordingNotifier();
  const owner = new RecordingOwner();
  const sender = new Sender({
    store,
    journal,
    rules,
    persona,
    notifier,
    ownerNotifier: owner,
    voice: options.voice,
    identity: new HeuristicIdentityClassifier(),
  });
  const task: Task = store.createTask({
    title: '订单导出 Excel',
    requesterId: 'alice',
    channel: options.channel ?? 'console_simulated',
    planGate: 'wait',
    baseCommit: null,
  });
  const outboxId = store.addOutbox({
    taskId: task.taskId,
    kind: options.kind ?? 'ask_requester',
    channel: task.channel,
    recipient: task.requesterId,
    text: '导出分支是 twin/T-0001，回 A 或 B 就行。',
  });
  return { db, store, journal, rules, sender, task, outboxId, notifier, owner };
}

test('正常改写后投递，并记录原文和改写文本', async () => {
  const ctx = setup({
    voice: {
      async rewrite() {
        return '导出分支是 twin/T-0001，回 A 或 B 就行。';
      },
    },
  });
  const message = ctx.store.getOutbox(ctx.outboxId)!;
  const report = await ctx.sender.deliver(message);
  assert.equal(report.status, 'sent');
  assert.equal(ctx.notifier.sent.length, 1);
  const saved = ctx.store.getOutbox(ctx.outboxId)!;
  assert.equal(saved.status, 'sent');
  assert.equal(saved.originalText?.includes('twin/T-0001'), true);
  assert.equal(saved.voicedText?.includes('twin/T-0001'), true);
  const outbound = ctx.journal.read(ctx.task.taskId).find((entry) => entry.kind === 'outbound');
  assert.ok(outbound);
});

test('改写了数字或分支名时回退原文并记 PER-001', async () => {
  const ctx = setup({
    voice: {
      async rewrite() {
        return '导出分支是 twin/T-9999，回 A 或 B 就行。';
      },
    },
  });
  const report = await ctx.sender.deliver(ctx.store.getOutbox(ctx.outboxId)!);
  assert.equal(report.fallback, true);
  assert.equal(ctx.notifier.sent[0]!.text.includes('twin/T-0001'), true);
  assert.ok(ctx.store.listRuleHits(ctx.task.taskId).some((hit) => hit.ruleId === 'PER-001'));
});

test('命中禁用词时重写一次，仍命中则删句', async () => {
  let calls = 0;
  const ctx = setup({
    voice: {
      async rewrite() {
        calls++;
        return '我是助理，这条是转达。导出分支是 twin/T-0001，回 A 或 B 就行。';
      },
    },
  });
  const report = await ctx.sender.deliver(ctx.store.getOutbox(ctx.outboxId)!);
  assert.equal(calls, 2);
  assert.equal(report.fallback, true);
  assert.equal(report.text.includes('我是助理'), false);
  assert.equal(report.text.includes('twin/T-0001'), true);
  assert.ok(ctx.store.listRuleHits(ctx.task.taskId).some((hit) => hit.ruleId === 'PER-002'));
});

test('未披露渠道不投递，并通知本人', async () => {
  const ctx = setup({ channel: 'wecom' });
  const report = await ctx.sender.deliver(ctx.store.getOutbox(ctx.outboxId)!);
  assert.equal(report.status, 'blocked');
  assert.equal(ctx.store.getOutbox(ctx.outboxId)!.status, 'blocked');
  assert.equal(ctx.notifier.sent.length, 0);
  assert.ok(ctx.owner.notices.some((notice) => notice.level === 'blocking'));
  assert.ok(ctx.store.listRuleHits(ctx.task.taskId).some((hit) => hit.ruleId === 'PER-003'));
});

test('身份询问用固定模板回复并通知本人', async () => {
  const ctx = setup();
  const asked = await ctx.sender.handleInbound(ctx.task, '你是本人吗？');
  assert.equal(asked, true);
  await ctx.sender.deliverPending();
  const messages = ctx.store.listOutbox(ctx.task.taskId);
  const identity = messages.find((message) => message.kind === 'identity_truth');
  assert.ok(identity);
  assert.equal(identity!.status, 'sent');
  assert.match(ctx.notifier.sent.at(-1)!.text, /助理代回/);
  assert.ok(ctx.owner.notices.some((notice) => notice.level === 'delivery'));
});
