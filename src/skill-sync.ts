import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { mkdir, readdir, rename, rm, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { randomUUID } from 'node:crypto';
import type { WorkerSkillBundle, WorkerSkillManifest } from './skill-contract.js';
import { isScriptPath, normalizeSkillPath } from './skill-package.js';
import { logEvent } from './logging.js';
import type { Logger } from './types.js';

export interface SkillSyncOptions {
  dataDir: string;
  fetchManifest: (signal: AbortSignal) => Promise<WorkerSkillManifest>;
  fetchBundle: (signal: AbortSignal) => Promise<WorkerSkillBundle>;
  reportApplied?: (state: { snapshotHash: string; count: number }, signal: AbortSignal) => Promise<unknown>;
  logger: Logger;
  pollMs?: number;
}

interface CurrentSnapshotState {
  snapshotHash: string;
  count: number;
}

const VALID_NAME_RE = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
const VALID_HASH_RE = /^(?:empty|[a-f0-9]{64})$/;

/** Maintain immutable read-only skill snapshots on disk for zero-restart hot updates. */
export class SkillSync {
  readonly rootDir: string;
  readonly snapshotsDir: string;
  private readonly statePath: string;
  private currentHash: string | null = null;
  private currentCount = 0;
  private currentDir: string | undefined;
  private readonly activeRefs = new Map<string, number>();
  private flight: Promise<void> | undefined;
  private timer: NodeJS.Timeout | undefined;
  private closed = false;
  private controller = new AbortController();

  constructor(private readonly options: SkillSyncOptions) {
    this.rootDir = join(options.dataDir, 'skills');
    this.snapshotsDir = join(this.rootDir, 'snapshots');
    this.statePath = join(this.rootDir, 'current.json');
    mkdirSync(this.snapshotsDir, { recursive: true, mode: 0o755 });
    this.restoreCached();
  }

  get state(): { snapshotHash: string | null; count: number; dir: string | undefined } {
    return { snapshotHash: this.currentHash, count: this.currentCount, dir: this.currentDir };
  }

  private restoreCached(): void {
    try {
      if (!existsSync(this.statePath)) return;
      const parsed = JSON.parse(readFileSync(this.statePath, 'utf8')) as Partial<CurrentSnapshotState>;
      if (typeof parsed.snapshotHash !== 'string' || !VALID_HASH_RE.test(parsed.snapshotHash)) return;
      if (!Number.isSafeInteger(parsed.count) || (parsed.count as number) < 0) return;
      if (parsed.snapshotHash === 'empty' || parsed.count === 0) {
        this.currentHash = parsed.snapshotHash;
        this.currentCount = 0;
        this.currentDir = undefined;
        return;
      }
      const dir = join(this.snapshotsDir, parsed.snapshotHash);
      if (!existsSync(dir)) return;
      this.currentHash = parsed.snapshotHash;
      this.currentCount = parsed.count as number;
      this.currentDir = dir;
    } catch {
      // Corrupt cache recovers cleanly on the first Console sync.
    }
  }

  start(): void {
    if (this.closed || this.timer) return;
    void this.sync();
    const interval = this.options.pollMs ?? 5_000;
    this.timer = setInterval(() => {
      void this.sync();
    }, interval);
    this.timer.unref();
  }

  async close(): Promise<void> {
    this.closed = true;
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = undefined;
    }
    this.controller.abort();
    await this.flight?.catch(() => {});
  }

  async sync(signal?: AbortSignal): Promise<void> {
    if (this.closed || signal?.aborted) return;
    if (this.flight) return this.flight;
    const combined = signal ? AbortSignal.any([this.controller.signal, signal]) : this.controller.signal;
    this.flight = (async () => {
      try {
        const manifest = await this.options.fetchManifest(combined);
        if (!VALID_HASH_RE.test(manifest.snapshotHash)) return;
        if (manifest.snapshotHash !== this.currentHash) {
          const bundle = await this.options.fetchBundle(combined);
          if (combined.aborted || this.closed) return;
          await this.applyBundle(bundle);
        }
        if (this.currentHash !== null && this.options.reportApplied && !combined.aborted) {
          await this.options.reportApplied({ snapshotHash: this.currentHash, count: this.currentCount }, combined).catch(() => {});
        }
      } catch {
        if (!combined.aborted && !this.closed) {
          logEvent(this.options.logger, 'warn', 'skills.sync.failed');
        }
      }
    })().finally(() => {
      this.flight = undefined;
    });
    return this.flight;
  }

  async applyBundle(bundle: WorkerSkillBundle): Promise<void> {
    if (!bundle || !VALID_HASH_RE.test(bundle.snapshotHash) || !Array.isArray(bundle.skills)) {
      throw new Error('Invalid worker skill bundle.');
    }
    let nextDir: string | undefined;
    if (bundle.skills.length > 0) {
      const targetDir = join(this.snapshotsDir, bundle.snapshotHash);
      if (!existsSync(targetDir)) {
        const tempDir = join(this.snapshotsDir, `.tmp-${randomUUID()}`);
        await mkdir(tempDir, { recursive: true, mode: 0o755 });
        try {
          for (const skill of bundle.skills) {
            if (!VALID_NAME_RE.test(skill.name) || skill.name.length > 64) {
              throw new Error(`Invalid skill name in bundle: ${skill.name}`);
            }
            const skillDir = join(tempDir, skill.name);
            await mkdir(skillDir, { recursive: true, mode: 0o755 });
            for (const file of skill.files) {
              const rel = normalizeSkillPath(file.path);
              const dest = resolve(skillDir, rel);
              if (!dest.startsWith(`${skillDir}/`)) throw new Error(`Skill file resolves outside target: ${rel}`);
              await mkdir(dirname(dest), { recursive: true, mode: 0o755 });
              const data = file.encoding === 'base64' ? Buffer.from(file.content, 'base64') : Buffer.from(file.content, 'utf8');
              const mode = isScriptPath(rel) ? 0o555 : 0o444;
              await writeFile(dest, data, { mode });
            }
          }
          try {
            await rename(tempDir, targetDir);
          } catch {
            if (!existsSync(targetDir)) throw new Error('Failed to commit skill snapshot directory.');
            await rm(tempDir, { recursive: true, force: true });
          }
        } catch (error) {
          await rm(tempDir, { recursive: true, force: true }).catch(() => {});
          throw error;
        }
      }
      nextDir = targetDir;
    }

    const tmpState = `${this.statePath}.${randomUUID()}.tmp`;
    const nextState: CurrentSnapshotState = {
      snapshotHash: bundle.snapshotHash,
      count: bundle.skills.length,
    };
    writeFileSync(tmpState, JSON.stringify(nextState), { mode: 0o644 });
    renameSync(tmpState, this.statePath);

    this.currentHash = bundle.snapshotHash;
    this.currentCount = bundle.skills.length;
    this.currentDir = nextDir;

    logEvent(this.options.logger, 'info', 'skills.snapshot.applied', {
      snapshot_hash: bundle.snapshotHash,
      count: bundle.skills.length,
    });
    await this.gcSnapshots();
  }

  acquireSnapshot(): { dir?: string; release(): void } {
    const hash = this.currentHash;
    const dir = this.currentDir;
    if (!hash || !dir) return { dir: undefined, release() {} };
    this.activeRefs.set(hash, (this.activeRefs.get(hash) ?? 0) + 1);
    let released = false;
    return {
      dir,
      release: () => {
        if (released) return;
        released = true;
        const left = (this.activeRefs.get(hash) ?? 1) - 1;
        if (left <= 0) this.activeRefs.delete(hash);
        else this.activeRefs.set(hash, left);
        if (hash !== this.currentHash && !this.activeRefs.has(hash)) {
          void rm(join(this.snapshotsDir, hash), { recursive: true, force: true }).catch(() => {});
        }
      },
    };
  }

  private async gcSnapshots(): Promise<void> {
    try {
      const entries = await readdir(this.snapshotsDir, { withFileTypes: true });
      for (const entry of entries) {
        if (!entry.isDirectory() || entry.name.startsWith('.tmp-')) continue;
        if (entry.name === this.currentHash) continue;
        if ((this.activeRefs.get(entry.name) ?? 0) > 0) continue;
        await rm(join(this.snapshotsDir, entry.name), { recursive: true, force: true }).catch(() => {});
      }
    } catch {
      // Cleanup is best-effort.
    }
  }
}
