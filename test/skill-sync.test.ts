import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { SkillSync } from '../src/skill-sync.js';
import type { WorkerSkillBundle, WorkerSkillManifest } from '../src/skill-contract.js';

function bundleFor(name: string, rev: number): { manifest: WorkerSkillManifest; bundle: WorkerSkillBundle } {
  const hash = String(rev).repeat(64).slice(0, 64);
  const contentHash = String(rev + 1).repeat(64).slice(0, 64);
  return {
    manifest: {
      snapshotHash: hash,
      skills: [{ id: 's1', scope: 'instance', name, revision: rev, contentHash, hasScripts: true }],
    },
    bundle: {
      snapshotHash: hash,
      skills: [
        {
          id: 's1',
          scope: 'instance',
          name,
          revision: rev,
          contentHash,
          hasScripts: true,
          files: [
            { path: 'SKILL.md', encoding: 'utf8', content: `---\nname: ${name}\ndescription: v${rev}\n---\n` },
            { path: 'scripts/run.py', encoding: 'utf8', content: `print(${rev})\n` },
          ],
        },
      ],
    },
  };
}

test('SkillSync materializes snapshots, preserves active pinned snapshots, and restores from cache', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'skill-sync-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  let current = bundleFor('gold-price', 1);
  let bundleCalls = 0;
  const reported: Array<{ snapshotHash: string; count: number }> = [];

  const sync = new SkillSync({
    dataDir: dir,
    fetchManifest: async () => current.manifest,
    fetchBundle: async () => {
      bundleCalls++;
      return current.bundle;
    },
    reportApplied: async state => {
      reported.push(state);
    },
    logger: { info() {}, warn() {}, error() {} },
  });

  await sync.sync();
  assert.equal(bundleCalls, 1);
  assert.equal(reported.length, 1);
  assert.equal(sync.state.count, 1);
  assert.ok(sync.state.dir && existsSync(join(sync.state.dir, 'gold-price', 'SKILL.md')));

  // Unchanged manifest skips bundle download.
  await sync.sync();
  assert.equal(bundleCalls, 1);

  // Pin active snapshot while updating to v2.
  const lease = sync.acquireSnapshot();
  assert.equal(lease.dir, sync.state.dir);

  current = bundleFor('gold-price', 2);
  await sync.sync();
  assert.equal(bundleCalls, 2);
  assert.notEqual(sync.state.dir, lease.dir);
  assert.ok(existsSync(lease.dir!), 'pinned snapshot remains intact until released');
  assert.match(readFileSync(join(sync.state.dir!, 'gold-price', 'SKILL.md'), 'utf8'), /v2/);

  lease.release();
  for (let i = 0; i < 40 && existsSync(lease.dir!); i++) {
    await new Promise(resolve => setTimeout(resolve, 25));
  }
  assert.equal(existsSync(lease.dir!), false, 'released old snapshot is garbage collected');

  // Offline recovery from cached current.json.
  const restored = new SkillSync({
    dataDir: dir,
    fetchManifest: async () => {
      throw new Error('offline');
    },
    fetchBundle: async () => {
      throw new Error('offline');
    },
    logger: { info() {}, warn() {}, error() {} },
  });
  assert.equal(restored.state.snapshotHash, current.manifest.snapshotHash);
  assert.equal(restored.state.count, 1);
  assert.ok(restored.state.dir && existsSync(join(restored.state.dir, 'gold-price', 'SKILL.md')));
  await sync.close();
  await restored.close();
});
