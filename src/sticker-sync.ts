import { createHash, randomUUID } from 'node:crypto';
import { constants, closeSync, existsSync, fstatSync, mkdirSync, openSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { chmod, readdir, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { StickerRecord, WorkerStickerManifest } from './sticker-contract.js';
import type { Logger } from './types.js';
import { logEvent } from './logging.js';
import { inspectSticker, stickerSnapshotHash } from './sticker-package.js';

const hash = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex');
const HASH = /^[a-f0-9]{64}$/;
const EXT = /^(?:png|jpg|gif|webp)$/;

export interface StickerSyncOptions {
  dataDir: string;
  fetchManifest(signal: AbortSignal): Promise<WorkerStickerManifest>;
  fetchBlob(sha256: string, signal: AbortSignal): Promise<{ content: string }>;
  reportApplied?(state: { snapshotHash: string; count: number }, signal: AbortSignal): Promise<unknown>;
  logger: Logger;
  pollMs?: number;
}

/** Content-addressed snapshots survive Console outages and change between turns. */
export class StickerSync {
  readonly rootDir: string;
  readonly blobsDir: string;
  private readonly indexPath: string;
  private manifest: WorkerStickerManifest | undefined;
  private reportedHash: string | null = null;
  private reportedCount = -1;
  private needsGc = true;
  private flight: Promise<void> | undefined;
  private timer: NodeJS.Timeout | undefined;
  private readonly controller = new AbortController();

  constructor(private readonly options: StickerSyncOptions) {
    this.rootDir = join(options.dataDir, 'stickers');
    this.blobsDir = join(this.rootDir, 'blobs');
    this.indexPath = join(this.rootDir, 'current.json');
    mkdirSync(this.blobsDir, { recursive: true, mode: 0o755 });
    try {
      const cached = JSON.parse(readFileSync(this.indexPath, 'utf8')) as WorkerStickerManifest;
      this.validate(cached);
      for (const sticker of cached.stickers) this.read(sticker);
      this.manifest = cached;
    } catch { /* A missing or corrupt cache is repaired by the next sync. */ }
  }

  get state() { return { snapshotHash: this.manifest?.snapshotHash ?? null, count: this.manifest?.stickers.length ?? 0 }; }
  get stickers(): StickerRecord[] { return structuredClone(this.manifest?.stickers ?? []); }

  private path(sticker: StickerRecord): string { return join(this.blobsDir, `${sticker.sha256}.${sticker.ext}`); }
  private read(sticker: StickerRecord): Buffer {
    const descriptor = openSync(this.path(sticker), constants.O_RDONLY | constants.O_NOFOLLOW);
    let bytes: Buffer;
    try {
      const stat = fstatSync(descriptor);
      if (!stat.isFile() || stat.size !== sticker.sizeBytes) throw new Error('Invalid cached sticker.');
      bytes = readFileSync(descriptor);
    } finally { closeSync(descriptor); }
    if (bytes.length !== sticker.sizeBytes || hash(bytes) !== sticker.sha256) throw new Error('Sticker cache integrity check failed.');
    return bytes;
  }
  private validate(manifest: WorkerStickerManifest): void {
    if (!manifest || !HASH.test(manifest.snapshotHash) || !Array.isArray(manifest.stickers) || manifest.stickers.length > 200)
      throw new Error('Invalid sticker snapshot.');
    if (stickerSnapshotHash(manifest.stickers) !== manifest.snapshotHash || manifest.stickers.reduce((total, sticker) => total + sticker.sizeBytes, 0) > 200 * 1024 * 1024)
      throw new Error('Sticker snapshot integrity or capacity check failed.');
    const ids = new Set<string>();
    for (const sticker of manifest.stickers) {
      if (!sticker || typeof sticker.stickerId !== 'string' || ids.has(sticker.stickerId) || !HASH.test(sticker.sha256)
        || !EXT.test(sticker.ext) || !Number.isSafeInteger(sticker.sizeBytes) || sticker.sizeBytes < 1 || sticker.sizeBytes > 5 * 1024 * 1024
        || !sticker.enabled || typeof sticker.name !== 'string' || !sticker.name || sticker.name.length > 64
        || typeof sticker.description !== 'string' || sticker.description.length > 500 || !Array.isArray(sticker.tags)
        || sticker.tags.length > 12 || sticker.tags.some(tag => typeof tag !== 'string')
        || typeof sticker.summary !== 'string' || sticker.summary.length > 32)
        throw new Error('Invalid sticker snapshot entry.');
      ids.add(sticker.stickerId);
    }
  }

  /** Snapshot the bytes before accepting delivery, so later GC cannot affect queued sends. */
  resolve(idOrName: string): { record: StickerRecord; file: string } {
    const records = this.manifest?.stickers ?? [];
    const exact = records.find(sticker => sticker.stickerId === idOrName);
    const matches = exact ? [exact] : records.filter(sticker => sticker.name === idOrName);
    if (matches.length !== 1) throw new Error(matches.length ? 'Sticker name is ambiguous; use its stable stickerId.' : 'Sticker is unavailable; search the current sticker library.');
    const record = matches[0]!;
    return { record: structuredClone(record), file: `base64://${this.read(record).toString('base64')}` };
  }

  start(): void {
    if (this.timer || this.controller.signal.aborted) return;
    void this.sync();
    this.timer = setInterval(() => { void this.sync(); }, this.options.pollMs ?? 5000);
    this.timer.unref();
  }
  async close(): Promise<void> {
    clearInterval(this.timer); this.timer = undefined;
    this.controller.abort();
    await this.flight;
  }
  async sync(signal?: AbortSignal): Promise<void> {
    if (this.controller.signal.aborted || signal?.aborted) return;
    if (this.flight) return this.flight;
    const combined = signal ? AbortSignal.any([signal, this.controller.signal]) : this.controller.signal;
    this.flight = (async () => {
      try {
        const next = await this.options.fetchManifest(combined);
        this.validate(next);
        const changed = next.snapshotHash !== this.manifest?.snapshotHash;
        if (changed) {
          this.needsGc = true;
          for (const sticker of next.stickers) {
            combined.throwIfAborted();
            try { this.read(sticker); continue; } catch { /* Fetch missing or damaged blobs. */ }
            const blob = await this.options.fetchBlob(sticker.sha256, combined);
            if (!blob || typeof blob.content !== 'string' || blob.content.length > 7 * 1024 * 1024) throw new Error('Invalid sticker blob.');
            const bytes = Buffer.from(blob.content, 'base64');
            if (bytes.length !== sticker.sizeBytes || hash(bytes) !== sticker.sha256) throw new Error('Sticker download integrity check failed.');
            const media = inspectSticker(bytes);
            if (media.ext !== sticker.ext || media.mimeType !== sticker.mimeType || media.width !== sticker.width || media.height !== sticker.height || media.isAnimated !== sticker.isAnimated)
              throw new Error('Sticker media metadata mismatch.');
            const path = this.path(sticker), temporary = `${path}.${randomUUID()}.tmp`;
            try {
              await writeFile(temporary, bytes, { flag: 'wx', mode: 0o444 });
              combined.throwIfAborted();
              renameSync(temporary, path); await chmod(path, 0o444);
            } finally { await rm(temporary, { force: true }); }
          }
          combined.throwIfAborted();
          const temporary = `${this.indexPath}.${randomUUID()}.tmp`;
          try {
            writeFileSync(temporary, JSON.stringify(next), { flag: 'wx', mode: 0o444 });
            renameSync(temporary, this.indexPath);
          } finally { if (existsSync(temporary)) await rm(temporary, { force: true }); }
          this.manifest = structuredClone(next);
          logEvent(this.options.logger, 'info', 'stickers.snapshot.applied', { snapshot_hash: next.snapshotHash, count: next.stickers.length });
        }
        if (this.needsGc) {
          await this.gc();
          this.needsGc = false;
        }
        if (!combined.aborted && this.options.reportApplied
          && (this.reportedHash !== next.snapshotHash || this.reportedCount !== next.stickers.length)) {
          await this.options.reportApplied({ snapshotHash: next.snapshotHash, count: next.stickers.length }, combined);
          this.reportedHash = next.snapshotHash;
          this.reportedCount = next.stickers.length;
        }
      } catch {
        this.needsGc = true;
        if (!combined.aborted) logEvent(this.options.logger, 'warn', 'stickers.sync.failed');
      }
    })().finally(() => { this.flight = undefined; });
    return this.flight;
  }
  private async gc(): Promise<void> {
    const keep = new Set((this.manifest?.stickers ?? []).map(sticker => `${sticker.sha256}.${sticker.ext}`));
    for (const name of await readdir(this.blobsDir)) {
      if (/^[a-f0-9]{64}\.(?:png|jpg|gif|webp)(?:\.[a-f0-9-]+\.tmp)?$/.test(name) && !keep.has(name))
        await rm(join(this.blobsDir, name), { force: true });
    }
  }
}
