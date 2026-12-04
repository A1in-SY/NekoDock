import type { ContextSnapshot, PromptPreview, ReplyDecisionSnapshot } from './context-inspector-contract.js';
import { sanitizeInspection, boundContextSnapshot } from './context-inspector.js';
import { workerRequest, type ManagedIdentity } from './managed-worker.js';
import { logEvent } from './logging.js';
import type { Logger } from './types.js';

type Upload = { path: string; body: unknown; bytes: number; time: number };
const DECISION_MAX_BYTES = 256 * 1024;

function boundDecisionSnapshot(snapshot: ReplyDecisionSnapshot): ReplyDecisionSnapshot {
  if (Buffer.byteLength(JSON.stringify(snapshot)) <= DECISION_MAX_BYTES) return snapshot;
  const trimmed: ReplyDecisionSnapshot = { ...snapshot };
  delete trimmed.input;
  if (Buffer.byteLength(JSON.stringify(trimmed)) <= DECISION_MAX_BYTES) return trimmed;
  trimmed.candidates = trimmed.candidates.map(candidate => ({ ...candidate, text: candidate.text.slice(0, 200) }));
  return trimmed;
}

/** Independent, bounded best-effort transport. No upload is awaited by the agent or QQ sender. */
export class ContextInspectorUpload {
  private readonly queue: Upload[] = [];
  private bytes = 0;
  private closed = false;
  private flight?: Promise<void>;
  private readonly controller = new AbortController();
  private readonly timer: NodeJS.Timeout;
  private pending = 0;
  private retryDelayMs = 1000;
  private nextAttemptAt = 0;

  constructor(private readonly identity: ManagedIdentity, private readonly logger: Logger,
    private readonly secrets: readonly string[] = [], private readonly send: typeof workerRequest = workerRequest) {
    this.timer = setInterval(() => {
      if (Date.now() >= this.nextAttemptAt) void this.flush();
    }, 1000);
    this.timer.unref();
  }

  context(snapshot: ContextSnapshot): void {
    this.defer(() => this.enqueue('context-snapshots', { snapshots: [boundContextSnapshot(sanitizeInspection(snapshot, this.secrets))] }));
  }
  decision(snapshot: ReplyDecisionSnapshot): void {
    this.defer(() => this.enqueue('reply-decisions', { decisions: [boundDecisionSnapshot(sanitizeInspection(snapshot, this.secrets))] }));
  }
  preview(preview: PromptPreview): void {
    this.defer(() => this.enqueue('prompt-preview', { preview: sanitizeInspection(preview, this.secrets) }, true));
  }
  private warn(code: string): void { logEvent(this.logger, 'warn', 'context.inspection.dropped', { code }); }
  private defer(action: () => void): void {
    if (this.closed) return;
    if (this.pending >= 32) { this.warn('queue_full'); return; }
    this.pending++;
    setImmediate(() => {
      this.pending--;
      if (this.closed) return;
      try { action(); } catch { this.warn('invalid_or_oversized'); }
    });
  }
  private enqueue(path: string, body: unknown, coalesce = false): void {
    const bytes = Buffer.byteLength(JSON.stringify(body));
    if (bytes > 1024 * 1024 + 1024) { this.warn('record_too_large'); return; }
    if (coalesce) {
      for (let i = this.queue.length - 1; i >= 0; i--) {
        if (this.queue[i]!.path === path) {
          this.bytes -= this.queue[i]!.bytes;
          this.queue.splice(i, 1);
        }
      }
    }
    while (this.queue.length && (this.bytes + bytes > 16 * 1024 * 1024 || this.queue.length >= 200)) {
      this.bytes -= this.queue.shift()!.bytes; this.warn('queue_full');
    }
    this.queue.push({ path, body, bytes, time: Date.now() }); this.bytes += bytes;
    if (Date.now() >= this.nextAttemptAt) void this.flush();
  }
  private flush(): Promise<void> {
    if (this.flight) return this.flight;
    if (this.closed) return Promise.resolve();
    this.flight = (async () => {
      while (!this.closed && this.queue.length) {
        const next = this.queue[0]!;
        if (Date.now() - next.time > 7 * 86400_000) { this.queue.shift(); this.bytes -= next.bytes; continue; }
        try {
          await this.send(this.identity, next.path, next.body, AbortSignal.any([this.controller.signal, AbortSignal.timeout(3000)]));
          this.retryDelayMs = 1000;
          this.nextAttemptAt = 0;
          // New arrivals can evict the in-flight item; never remove a different record.
          if (this.queue[0] === next) { this.queue.shift(); this.bytes -= next.bytes; }
        } catch (error) {
          if (this.closed) return;
          const code = error instanceof Error ? /^Management request failed \((\d{3})\)\.$/u.exec(error.message)?.[1] : undefined;
          const permanent = code !== undefined && Number(code) >= 400 && Number(code) < 500 && ![408, 425, 429].includes(Number(code));
          logEvent(this.logger, 'warn', 'context.inspection.upload_failed', { path: next.path, ...(code ? { status: Number(code) } : {}) });
          if (!permanent) {
            this.nextAttemptAt = Date.now() + this.retryDelayMs;
            this.retryDelayMs = Math.min(30_000, this.retryDelayMs * 2);
            return;
          }
          if (this.queue[0] === next) { this.queue.shift(); this.bytes -= next.bytes; }
        }
      }
    })().finally(() => { this.flight = undefined; });
    return this.flight;
  }
  async close(): Promise<void> {
    clearInterval(this.timer);
    if (!this.closed && this.queue.length && Date.now() >= this.nextAttemptAt) {
      const deadline = setTimeout(() => this.controller.abort(), 1500);
      deadline.unref();
      try { await this.flush(); } finally { clearTimeout(deadline); }
    }
    this.closed = true;
    this.controller.abort();
    await this.flight;
    this.queue.length = 0;
    this.bytes = 0;
  }
}
