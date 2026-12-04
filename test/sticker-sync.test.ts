import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { StickerSync } from '../src/sticker-sync.js';
import { inspectSticker, stickerSnapshotHash } from '../src/sticker-package.js';
import { searchStickers, stickerDirectory } from '../src/sticker-search.js';
import type { StickerRecord, WorkerStickerManifest } from '../src/sticker-contract.js';

const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jFuoAAAAASUVORK5CYII=', 'base64');
const logger = { info() {}, warn() {}, error() {} };
function record(overrides: Partial<StickerRecord> = {}): StickerRecord {
  return { ...inspectSticker(png), stickerId: 'sticker-1', scope: 'instance', botId: 'bot-1', name: 'cat-shocked', description: 'A shocked cat', tags: ['cat', 'shock'], group: 'cats', summary: '[动画表情]', enabled: true, createdBy: 'console', createdAt: 1, updatedAt: 1, revision: 1, ...overrides };
}
function manifest(stickers: StickerRecord[]): WorkerStickerManifest { return { stickers, snapshotHash: stickerSnapshotHash(stickers) }; }

test('StickerSync hot updates metadata without downloading unchanged blobs; GC preserves accepted byte snapshots', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'nekodock-stickers-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  let current = manifest([record()]), calls = 0;
  const reports: string[] = [];
  const options = { dataDir: dir, logger, fetchManifest: async () => current, fetchBlob: async () => { calls++; return { content: png.toString('base64') }; }, reportApplied: async (state: { snapshotHash: string }) => { reports.push(state.snapshotHash); } };
  const sync = new StickerSync(options);
  await sync.sync();
  assert.equal(calls, 1);
  const file = join(sync.blobsDir, `${record().sha256}.png`);
  assert.equal(statSync(file).mode & 0o222, 0);
  const accepted = sync.resolve('cat-shocked');
  assert.equal(accepted.file, `base64://${png.toString('base64')}`);
  current = manifest([record({ description: 'A surprised orange cat', revision: 2 })]);
  await sync.sync();
  assert.equal(calls, 1);
  assert.equal(sync.resolve('sticker-1').record.description, 'A surprised orange cat');
  await sync.close();
  const offline = new StickerSync({ ...options, fetchManifest: async () => { throw new Error('offline'); } });
  await offline.sync();
  assert.equal(offline.resolve('cat-shocked').record.description, 'A surprised orange cat');
  await offline.close();
  current = manifest([]);
  const next = new StickerSync(options);
  await next.sync();
  assert.equal(next.state.count, 0);
  assert.equal(existsSync(file), false);
  assert.equal(accepted.file, `base64://${png.toString('base64')}`);
  assert.throws(() => next.resolve('cat-shocked'), /unavailable/);
  assert.equal(reports.at(-1), current.snapshotHash);
  await next.close();
});

test('StickerSync rejects corrupt downloads, changed manifests and symlinked cache entries without replacing valid state', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'nekodock-sticker-integrity-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  let current = manifest([record()]), corrupt = true;
  const sync = new StickerSync({ dataDir: dir, logger, fetchManifest: async () => current, fetchBlob: async () => ({ content: (corrupt ? Buffer.from('invalid') : png).toString('base64') }) });
  await sync.sync();
  assert.equal(sync.state.snapshotHash, null);
  corrupt = false; await sync.sync();
  const applied = sync.state.snapshotHash;
  current = { ...manifest([]), snapshotHash: applied! };
  await sync.sync();
  assert.equal(sync.state.count, 1);
  const cached = join(sync.blobsDir, `${record().sha256}.png`), outside = join(dir, 'outside.png');
  writeFileSync(outside, png); unlinkSync(cached); symlinkSync(outside, cached);
  assert.throws(() => sync.resolve('sticker-1'));
  assert.deepEqual(readFileSync(outside), png);
  await sync.close();
});

test('sticker search ranks names and tags, supports filters, and keeps large directories compact', () => {
  const list = [record(), record({ stickerId: 'sticker-2', name: 'happy', description: 'A happy cat', tags: ['joy'], group: 'happy' })];
  assert.deepEqual(searchStickers(list, { query: 'cat' }).map(item => item.stickerId), ['sticker-1', 'sticker-2']);
  assert.equal(searchStickers(list, { tag: 'joy', group: 'happy' })[0]!.name, 'happy');
  assert.equal(searchStickers(list, { query: 'cat impossible' }).length, 0);
  assert.throws(() => searchStickers(list, { limit: 100 }));
  assert.match(stickerDirectory(list), /A shocked cat/);
  const large = Array.from({ length: 31 }, (_, i) => record({ stickerId: String(i) }));
  assert.match(stickerDirectory(large), /Groups/);
  assert.doesNotMatch(stickerDirectory(large), /A shocked cat/);
});

test('a successful unchanged manifest reclaims blobs left by an interrupted update after Console rollback', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'nekodock-sticker-orphans-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const gif = Buffer.from('R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7', 'base64');
  const second = Buffer.from(gif); second[13] = 1;
  const downloaded = { ...record({ stickerId: 'downloaded', name: 'downloaded' }), ...inspectSticker(gif) };
  const missing = { ...record({ stickerId: 'missing', name: 'missing' }), ...inspectSticker(second) };
  const original = manifest([record()]);
  let current = original;
  const sync = new StickerSync({ dataDir: dir, logger, fetchManifest: async () => current,
    fetchBlob: async sha => { if (sha === missing.sha256) throw new Error('Console unavailable'); return { content: (sha === downloaded.sha256 ? gif : png).toString('base64') }; } });
  t.after(() => sync.close());
  await sync.sync();
  current = manifest([record(), downloaded, missing]);
  await sync.sync();
  assert.equal(sync.state.snapshotHash, original.snapshotHash);
  const orphan = join(sync.blobsDir, `${downloaded.sha256}.gif`);
  assert.equal(existsSync(orphan), true);
  current = original;
  await sync.sync();
  assert.equal(existsSync(orphan), false);
  assert.equal(sync.resolve('sticker-1').file, `base64://${png.toString('base64')}`);
});

test('unchanged manifest polls do not repeatedly report applied status to Console', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'nekodock-sticker-quiet-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const current = manifest([record()]);
  let reported = 0;
  const sync = new StickerSync({
    dataDir: dir,
    logger,
    fetchManifest: async () => current,
    fetchBlob: async () => ({ content: png.toString('base64') }),
    reportApplied: async () => { reported++; },
  });
  t.after(() => sync.close());
  await sync.sync();
  await sync.sync();
  await sync.sync();
  assert.equal(reported, 1);
});
