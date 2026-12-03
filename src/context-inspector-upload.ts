import type { ContextSnapshot, PromptPreview, ReplyDecisionSnapshot } from './context-inspector-contract.js';
import { sanitizeInspection, boundContextSnapshot } from './context-inspector.js';
import { workerRequest, type ManagedIdentity } from './managed-worker.js';
import { logEvent } from './logging.js';
import type { Logger } from './types.js';

type Upload = { path: string; body: unknown; bytes: number; time: number };

/** Independent, bounded best-effort transport. No upload is awaited by the agent or QQ sender. */
export class ContextInspectorUpload {
  private readonly queue: Upload[] = [];
  private bytes = 0;
  private closed = false;
  private flight?: Promise<void>;
  private readonly controller = new AbortController();
  private readonly timer: NodeJS.Timeout;
  private pending = 0;

  constructor(private readonly identity: ManagedIdentity, private readonly logger: Logger,
    private readonly secrets: readonly string[] = [], private readonly send: typeof workerRequest = workerRequest) {
    this.timer = setInterval(() => { void this.flush(); }, 1000); this.timer.unref();
  }

  context(snapshot: ContextSnapshot): void {
    this.defer(() => this.enqueue('context-snapshots', { snapshots: [boundContextSnapshot(sanitizeInspection(snapshot, this.secrets))] }));
  }
  decision(snapshot: ReplyDecisionSnapshot): void {
    this.defer(() => this.enqueue('reply-decisions', { decisions: [sanitizeInspection(snapshot, this.secrets)] }));
  }
  preview(preview: PromptPreview): void {
    this.defer(() => this.enqueue('prompt-preview', { preview: sanitizeInspection(preview, this.secrets) }));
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
  private enqueue(path: string, body: unknown): void {
    const bytes = Buffer.byteLength(JSON.stringify(body));
    if (bytes > 1024 * 1024 + 1024) { this.warn('record_too_large'); return; }
    while (this.queue.length && (this.bytes + bytes > 16 * 1024 * 1024 || this.queue.length >= 200)) {
      this.bytes -= this.queue.shift()!.bytes; this.warn('queue_full');
    }
    this.queue.push({ path, body, bytes, time: Date.now() }); this.bytes += bytes;
    void this.flush();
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
          // New arrivals can evict the in-flight item; never remove a different record.
          if (this.queue[0] === next) { this.queue.shift(); this.bytes -= next.bytes; }
        } catch (error) {
          if(this.closed)return;
          const code=error instanceof Error?/^Management request failed \((\d{3})\)\.$/u.exec(error.message)?.[1]:undefined;
          const permanent=code!==undefined&&Number(code)>=400&&Number(code)<500&&![408,425,429].includes(Number(code));
          logEvent(this.logger, 'warn', 'context.inspection.upload_failed', { path: next.path, ...(code?{status:Number(code)}:{}) });
          if(!permanent)return;
          if(this.queue[0]===next){this.queue.shift();this.bytes-=next.bytes;}
        }
      }
    })().finally(() => { this.flight = undefined; });
    return this.flight;
  }
  async close(): Promise<void> {
    this.closed = true; clearInterval(this.timer); this.controller.abort();
    await this.flight; this.queue.length = 0; this.bytes = 0;
  }
}
