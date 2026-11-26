import type { RuleSet } from '../rules/types.ts';
import type { Journal } from '../journal/journal.ts';
import type { OutboxMessage, Task } from '../core/types.ts';
import type { Store } from '../core/store.ts';
import { applyGlossary, isChannelDisclosed, samplesFor, type Persona } from './persona.ts';
import { removeBannedSentences, validateRewrite, type IdentityClassifier, type VoiceRewriter } from './voice.ts';
import type { Notifier, OwnerNotifier } from './notifier.ts';

export interface SenderDeps {
  store: Store;
  journal: Journal;
  rules: RuleSet;
  persona: Persona;
  notifier: Notifier;
  ownerNotifier: OwnerNotifier;
  voice?: VoiceRewriter;
  identity?: IdentityClassifier;
}

export interface DeliveryReport {
  outboxId: number;
  status: 'sent' | 'blocked' | 'failed';
  detail: string;
  fallback: boolean;
  text: string;
}

/**
 * 出站全在这里发生：披露检查 → 口吻改写 → 事实校验 → 投递。
 * 原文和改写后文本都写日志，Console 可以对照（4.3）。
 */
export class Sender {
  private readonly deps: SenderDeps;

  constructor(deps: SenderDeps) {
    this.deps = deps;
  }

  async deliverPending(limit = 50): Promise<DeliveryReport[]> {
    const reports: DeliveryReport[] = [];
    for (const message of this.deps.store.pendingOutbox(limit)) {
      reports.push(await this.deliver(message));
    }
    return reports;
  }

  /** 对方直接问身份时：固定模板回复并通知本人，不阻塞任务（CH-001）。 */
  async handleInbound(task: Task, text: string): Promise<boolean> {
    if (!this.deps.identity) return false;
    const asked = await this.deps.identity.isIdentityQuestion(text);
    if (!asked) return false;
    const template = this.deps.rules.templates['identity_truth'] ?? '';
    const outboxId = this.deps.store.addOutbox({
      taskId: task.taskId,
      kind: 'identity_truth',
      channel: task.channel,
      recipient: task.requesterId,
      text: template,
    });
    this.deps.journal.append({
      taskId: task.taskId,
      kind: 'decision',
      data: {
        ruleId: 'PER-004',
        outcome: 'identity_question',
        action: 'identity_truth',
        outboxId,
      },
    });
    this.deps.ownerNotifier.notify('delivery', task.taskId, `对方询问了身份，已用固定模板回复（任务 ${task.taskId}）`);
    return true;
  }

  async deliver(message: OutboxMessage): Promise<DeliveryReport> {
    const task = this.deps.store.requireTask(message.taskId);
    if (message.status !== 'pending') {
      return { outboxId: message.outboxId, status: 'failed', detail: `状态 ${message.status}，不重复投递`, fallback: false, text: message.text };
    }

    if (!isChannelDisclosed(this.deps.persona, message.channel)) {
      const detail = `渠道 ${message.channel} 未在 disclosure.yaml 登记为已披露，拒绝投递`;
      this.deps.store.markOutbox(message.outboxId, 'blocked', detail);
      this.deps.store.addRuleHit({
        taskId: task.taskId,
        ruleId: 'PER-003',
        checkKind: 'code',
        outcome: 'blocked',
        detail: { channel: message.channel, outboxId: message.outboxId },
      });
      this.deps.journal.append({
        taskId: task.taskId,
        kind: 'error',
        data: { module: 'sender', message: detail, outboxId: message.outboxId },
      });
      this.deps.ownerNotifier.notify('blocking', task.taskId, detail);
      return { outboxId: message.outboxId, status: 'blocked', detail, fallback: false, text: message.text };
    }

    const original = applyGlossary(message.text, this.deps.persona);
    let finalText = original;
    let fallback = false;
    let voiceError: string | null = null;

    if (message.kind !== 'identity_truth' && this.deps.voice) {
      const scene = message.kind === 'ask_requester' ? 'clarify' : 'delivery';
      try {
        const rewritten = applyGlossary(
          await this.deps.voice.rewrite({
            text: original,
            scene,
            style: this.deps.persona.style,
            samples: samplesFor(this.deps.persona, scene),
            glossary: this.deps.persona.glossary,
          }),
          this.deps.persona,
        );
        const banned = this.deps.rules.selfReferenceDeny;
        const validation = validateRewrite(original, rewritten, banned);
        if (rewritten.trim() === '') {
          fallback = true;
          voiceError = '改写结果为空';
        } else if (validation.ok) {
          finalText = rewritten;
        } else if (validation.banned.length > 0) {
          // 禁用词：重写一次，仍命中就删句后发原文。
          const retry = applyGlossary(
            await this.deps.voice.rewrite({
              text: original,
              scene,
              style: this.deps.persona.style,
              samples: samplesFor(this.deps.persona, scene),
              glossary: this.deps.persona.glossary,
            }),
            this.deps.persona,
          );
          const second = validateRewrite(original, retry, banned);
          if (second.ok) {
            finalText = retry;
          } else {
            finalText = removeBannedSentences(removeBannedSentences(retry, banned), banned);
            fallback = true;
            voiceError = second.reason;
          }
        } else {
          // 事实字段被改：直接丢弃改写，发原文（PER-001）。
          fallback = true;
          voiceError = validation.reason;
        }
        if (fallback) {
          this.deps.store.addRuleHit({
            taskId: task.taskId,
            ruleId: voiceError === '命中 self_reference_deny' ? 'PER-002' : 'PER-001',
            checkKind: 'code',
            outcome: 'rewrite_rejected',
            detail: { outboxId: message.outboxId, reason: voiceError, original, rewritten },
          });
        }
      } catch (error) {
        fallback = true;
        voiceError = error instanceof Error ? error.message : String(error);
      }
    }

    if (fallback && this.deps.rules.selfReferenceDeny.some((word) => finalText.includes(word))) {
      finalText = removeBannedSentences(finalText, this.deps.rules.selfReferenceDeny);
    }
    // 最后一道保险：原文本身含禁用词时也不能发出去。
    if (this.deps.rules.selfReferenceDeny.some((word) => finalText.includes(word))) {
      finalText = this.deps.rules.selfReferenceDeny.reduce((text, word) => text.split(word).join(''), finalText).trim();
      if (finalText === '') finalText = '收到，我确认一下再回你。';
    }

    this.deps.store.updateOutboxVoice(message.outboxId, original, finalText, fallback);
    const delivery = await this.deps.notifier.send(message.channel, message.recipient, finalText);
    this.deps.journal.append({
      taskId: task.taskId,
      kind: 'outbound',
      data: {
        outboxId: message.outboxId,
        kind: message.kind,
        channel: message.channel,
        recipient: message.recipient,
        original,
        voiced: finalText,
        fallback,
        voiceError,
        delivery,
      },
    });
    if (delivery.ok) {
      this.deps.store.markOutbox(message.outboxId, 'sent');
      return { outboxId: message.outboxId, status: 'sent', detail: delivery.detail, fallback, text: finalText };
    }
    this.deps.store.markOutbox(message.outboxId, 'failed', delivery.detail);
    this.deps.ownerNotifier.notify('delivery', task.taskId, `投递失败：${delivery.detail}`);
    return { outboxId: message.outboxId, status: 'failed', detail: delivery.detail, fallback, text: finalText };
  }
}
