import type { Journal } from '../journal/journal.ts';

export interface DeliveryResult {
  ok: boolean;
  detail: string;
}

export interface Notifier {
  send(channel: string, recipient: string, text: string): Promise<DeliveryResult>;
}

/** 第一版没有真实渠道：把出站写进系统日志，Console 从 outbox 展示对话。 */
export class JournalNotifier implements Notifier {
  private readonly journal: Journal;

  constructor(journal: Journal) {
    this.journal = journal;
  }

  async send(channel: string, recipient: string, text: string): Promise<DeliveryResult> {
    this.journal.append({
      taskId: null,
      kind: 'outbound',
      data: { channel, recipient, text, simulated: true },
    });
    return { ok: true, detail: 'journal' };
  }
}

export class WebhookNotifier implements Notifier {
  private readonly urls: Record<string, string>;
  private readonly timeoutMs: number;

  constructor(urls: Record<string, string>, timeoutMs = 10_000) {
    this.urls = urls;
    this.timeoutMs = timeoutMs;
  }

  async send(channel: string, recipient: string, text: string): Promise<DeliveryResult> {
    const url = this.urls[channel];
    if (!url) return { ok: false, detail: `渠道 ${channel} 没有配置 webhook` };
    try {
      const response = await fetch(url, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ channel, recipient, text }),
        signal: AbortSignal.timeout(this.timeoutMs),
      });
      return { ok: response.ok, detail: `HTTP ${response.status}` };
    } catch (error) {
      return { ok: false, detail: error instanceof Error ? error.message : String(error) };
    }
  }
}

export class CompositeNotifier implements Notifier {
  private readonly routes: Record<string, Notifier>;
  private readonly fallback: Notifier;

  constructor(routes: Record<string, Notifier>, fallback: Notifier) {
    this.routes = routes;
    this.fallback = fallback;
  }

  async send(channel: string, recipient: string, text: string): Promise<DeliveryResult> {
    return (this.routes[channel] ?? this.fallback).send(channel, recipient, text);
  }
}

export interface OwnerNotifier {
  notify(level: 'info' | 'delivery' | 'blocking', taskId: string | null, detail: string): void;
}

/** 本人通知落系统日志；Console 的总览读这里，后续可以换成邮件/IM。 */
export class JournalOwnerNotifier implements OwnerNotifier {
  private readonly journal: Journal;

  constructor(journal: Journal) {
    this.journal = journal;
  }

  notify(level: 'info' | 'delivery' | 'blocking', taskId: string | null, detail: string): void {
    this.journal.append({
      taskId: null,
      kind: 'outbound',
      data: { audience: 'owner', level, taskId, detail },
    });
  }
}
