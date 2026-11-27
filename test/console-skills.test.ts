import test from 'node:test';
import assert from 'node:assert/strict';
import { deflateRawSync } from 'node:zlib';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { ConsoleDatabase } from '../src/console/database.js';
import { createConsole } from '../src/console/server.js';
import { DockerClient } from '../src/console/docker.js';
import { defaultSettings, normalizeSettings, settingsFromEnv, settingsToEnv, validateSettings } from '../src/console/settings.js';
import { loadConfig } from '../src/config.js';
import { SKILL_LIMITS, type SkillFile } from '../src/skill-contract.js';

function skillMd(name: string, desc = 'Synthetic skill description.', body = '# Instructions\nFollow steps.'): string {
  return `---\nname: ${name}\ndescription: ${desc}\n---\n\n${body}\n`;
}

function makeZip(files: Array<{ name: string; content: string }>): Buffer {
  const locals: Buffer[] = [];
  const cds: Buffer[] = [];
  let offset = 0;
  const crc32 = (buf: Buffer) => {
    let crc = 0xffffffff;
    for (const b of buf) {
      crc ^= b;
      for (let i = 0; i < 8; i++) crc = (crc & 1) !== 0 ? 0xedb88320 ^ (crc >>> 1) : crc >>> 1;
    }
    return (crc ^ 0xffffffff) >>> 0;
  };
  for (const file of files) {
    const raw = Buffer.from(file.content, 'utf8');
    const comp = deflateRawSync(raw);
    const name = Buffer.from(file.name, 'utf8');
    const c = crc32(raw);
    const lfh = Buffer.alloc(30);
    lfh.writeUInt32LE(0x04034b50, 0);
    lfh.writeUInt16LE(20, 4);
    lfh.writeUInt16LE(0x800, 6);
    lfh.writeUInt16LE(8, 8);
    lfh.writeUInt32LE(c, 14);
    lfh.writeUInt32LE(comp.length, 18);
    lfh.writeUInt32LE(raw.length, 22);
    lfh.writeUInt16LE(name.length, 26);

    const cdh = Buffer.alloc(46);
    cdh.writeUInt32LE(0x02014b50, 0);
    cdh.writeUInt16LE(20, 4);
    cdh.writeUInt16LE(20, 6);
    cdh.writeUInt16LE(0x800, 8);
    cdh.writeUInt16LE(8, 10);
    cdh.writeUInt32LE(c, 16);
    cdh.writeUInt32LE(comp.length, 20);
    cdh.writeUInt32LE(raw.length, 24);
    cdh.writeUInt16LE(name.length, 28);
    cdh.writeUInt32LE(offset, 42);
    locals.push(lfh, name, comp);
    cds.push(cdh, name);
    offset += 30 + name.length + comp.length;
  }
  const cd = Buffer.concat(cds);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(files.length, 8);
  eocd.writeUInt16LE(files.length, 10);
  eocd.writeUInt32LE(cd.length, 12);
  eocd.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, cd, eocd]);
}

function fixture(t: test.TestContext) {
  const dir = mkdtempSync(join(tmpdir(), 'skills-console-'));
  const file = join(dir, 'console.sqlite3');
  const key = join(dir, 'master.key');
  const db = new ConsoleDatabase(file, key);
  t.after(() => {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  });
  const bot = db.createBot({ name: 'Group Bot', targetType: 'group', targetId: '10001', config: { allowCommands: true } });
  const other = db.createBot({ name: 'No Cmd Bot', targetType: 'group', targetId: '10002', config: { allowCommands: false } });
  return { db, bot, other, dir, file };
}

test('skillCreatorOnly settings round-trip cleanly with secure defaults', () => {
  assert.equal(defaultSettings().skillCreatorOnly, true);
  assert.equal(normalizeSettings({ model: 'example' }).skillCreatorOnly, true);
  for (const skillCreatorOnly of [true, false]) {
    const settings = validateSettings({ skillCreatorOnly });
    const env = settingsToEnv(settings, { type: 'group', id: '10001' });
    assert.equal(env.SKILL_CREATOR_ONLY, String(skillCreatorOnly));
    assert.equal(loadConfig(env).skillCreatorOnly, skillCreatorOnly);
    assert.equal(settingsFromEnv(env).skillCreatorOnly, skillCreatorOnly);
  }
});

test('global and instance skills encrypt bundles, enforce collisions, rollback, and promote', t => {
  const { db, bot, file } = fixture(t);

  const g1 = db.skills.createGlobal({
    files: [{ path: 'SKILL.md', content: skillMd('shared-helper', 'Global helper.', 'secret-synthetic-marker-1') }],
  });
  assert.equal(g1.revision, 1);

  // Encrypted at rest.
  const disk = Buffer.concat([readFileSync(file), readFileSync(file + '-wal')]);
  assert.equal(disk.includes(Buffer.from('secret-synthetic-marker-1')), false);

  db.skills.setGlobalBinding(bot.id, g1.id, true);
  assert.equal(db.skills.workerManifest(bot.id).skills.length, 1);

  // Creating enabled instance skill with same name conflicts with bound global skill.
  assert.throws(
    () => db.skills.createInstance(bot.id, { files: [{ path: 'SKILL.md', content: skillMd('shared-helper') }] }),
    /名称冲突/,
  );

  const inst = db.skills.createInstance(bot.id, {
    files: [
      { path: 'SKILL.md', content: skillMd('gold-price', 'V1 gold lookup') },
      { path: 'scripts/query.py', content: 'print(1)\n' },
    ],
  });
  assert.equal(inst.hasScripts, true);

  const updated = db.skills.updateInstance(bot.id, inst.id, 1, {
    files: [{ path: 'SKILL.md', content: skillMd('gold-price', 'V2 gold lookup') }],
  });
  assert.equal(updated.revision, 2);
  assert.equal(updated.hasScripts, false);

  const rolled = db.skills.rollbackInstance(bot.id, inst.id, 2, 1);
  assert.equal(rolled.revision, 3);
  assert.equal(rolled.description, 'V1 gold lookup');
  assert.equal(rolled.hasScripts, true);

  const promoted = db.skills.promoteInstanceToGlobal(bot.id, inst.id);
  assert.equal(promoted.scope, 'global');
  assert.equal(promoted.name, 'gold-price');
});

test('chat skill manage enforces creator ownership, allowCommands for scripts, idempotency, and limit', t => {
  const { db, bot, other } = fixture(t);
  const globalSkill = db.skills.createGlobal({ files: [{ path: 'SKILL.md', content: skillMd('global-doc') }] });
  db.skills.setGlobalBinding(bot.id, globalSkill.id, true);

  // Script skill rejected when allowCommands=false on `other`.
  assert.throws(
    () =>
      db.skills.manage(
        other.id,
        'op-no-cmd',
        {
          operation: 'create',
          sourceMessageId: 'msg-1',
          files: [
            { path: 'SKILL.md', content: skillMd('gold-price') },
            { path: 'scripts/fetch.py', content: 'print(1)\n' },
          ] satisfies SkillFile[],
        },
        '2001',
      ),
    /允许|命令执行权限/,
  );

  // Creator 2001 creates instance skill via chat.
  const created = db.skills.manage(
    bot.id,
    'op-create-1',
    {
      operation: 'create',
      sourceMessageId: 'msg-1',
      files: [
        { path: 'SKILL.md', content: skillMd('gold-price', 'Check spot gold') },
        { path: 'scripts/fetch.py', content: 'print("gold")\n' },
      ],
    },
    '2001',
  ) as { result: { skill: { id: string; revision: number } }; snapshot: { skills: unknown[] } };

  const skillId = created.result.skill.id;
  assert.equal(created.snapshot.skills.length, 2);

  // Replay with same operationId returns cached idempotent result.
  const replay = db.skills.manage(
    bot.id,
    'op-create-1',
    {
      operation: 'create',
      sourceMessageId: 'msg-1',
      files: [
        { path: 'SKILL.md', content: skillMd('gold-price', 'Check spot gold') },
        { path: 'scripts/fetch.py', content: 'print("gold")\n' },
      ],
    },
    '2001',
  ) as { result: { skill: { id: string } } };
  assert.equal(replay.result.skill.id, skillId);

  // Non-creator cannot modify or delete when skillCreatorOnly=true.
  assert.throws(
    () =>
      db.skills.manage(
        bot.id,
        'op-steal',
        { operation: 'update', sourceMessageId: 'msg-2', skillId, expectedRevision: 1, skillMd: skillMd('gold-price', 'Hacked') },
        '2002',
      ),
    /创建者/,
  );

  // Cannot modify global skill from chat.
  assert.throws(
    () =>
      db.skills.manage(
        bot.id,
        'op-global',
        { operation: 'delete', sourceMessageId: 'msg-2', skillId: globalSkill.id, expectedRevision: 1 },
        '2001',
      ),
    /全局技能/,
  );

  // Creator can incrementally update SKILL.md while preserving scripts/fetch.py.
  const updated = db.skills.manage(
    bot.id,
    'op-update-1',
    {
      operation: 'update',
      sourceMessageId: 'msg-3',
      skillId,
      expectedRevision: 1,
      skillMd: skillMd('gold-price', 'Check spot + Chow Tai Fook gold'),
    },
    '2001',
  ) as { result: { skill: { revision: number; files: Array<{ path: string }> } } };
  assert.equal(updated.result.skill.revision, 2);
  assert.deepEqual(updated.result.skill.files.map(f => f.path).sort(), ['SKILL.md', 'scripts/fetch.py']);

  // Allow non-creator updates when skillCreatorOnly=false.
  db.updateBot(bot.id, { expectedRevision: bot.desiredRevision, config: { skillCreatorOnly: false } });
  const sharedEdit = db.skills.manage(
    bot.id,
    'op-shared-edit',
    {
      operation: 'update',
      sourceMessageId: 'msg-4',
      skillId,
      expectedRevision: 2,
      skillMd: skillMd('gold-price', 'Updated by peer'),
    },
    '2002',
  ) as { result: { skill: { revision: number } } };
  assert.equal(sharedEdit.result.skill.revision, 3);

  // Enforce max enabled limit per bot.
  for (let i = 0; i < SKILL_LIMITS.maxEnabledPerBot - 2; i++) {
    db.skills.createInstance(bot.id, { files: [{ path: 'SKILL.md', content: skillMd(`extra-${i}`) }] });
  }
  assert.throws(
    () => db.skills.createInstance(bot.id, { files: [{ path: 'SKILL.md', content: skillMd('overflow-skill') }] }),
    /最多同时启用/,
  );
});

class FakeDocker extends DockerClient {
  constructor() {
    super({ socketPath: 'unused', image: 'unused', network: 'unused', consoleUrl: 'unused' });
  }
  override async inspect() {
    return null;
  }
  override async create() {}
  override async start() {}
}

test('skill HTTP endpoints enforce auth, CSRF, zip import, and worker token scoping', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'skills-http-'));
  const { app, db } = await createConsole({ dataDir: dir, docker: new FakeDocker(), timers: false, staticDir: '/nonexistent' });
  try {
    const setup = await app.inject({
      method: 'POST',
      url: '/api/setup',
      headers: { 'x-console-request': '1' },
      payload: { password: 'long-synthetic-password' },
    });
    const cookie = String(setup.headers['set-cookie']).split(';')[0]!;
    const bot = db.createBot({ name: 'Example', targetType: 'group', targetId: '10001', config: { allowCommands: true } });
    const other = db.createBot({ name: 'Other', targetType: 'group', targetId: '10002', config: {} });

    assert.equal((await app.inject('/api/skills')).statusCode, 401);
    assert.equal(
      (await app.inject({ method: 'POST', url: '/api/skills', headers: { cookie }, payload: { files: [] } })).statusCode,
      403,
    );

    const zipBuf = makeZip([
      { name: 'weather-check/SKILL.md', content: skillMd('weather-check', 'Weather lookup') },
      { name: 'weather-check/references/api.md', content: '# API\nExample' },
    ]);
    const imported = await app.inject({
      method: 'POST',
      url: '/api/skills/import-zip',
      headers: { cookie, 'x-console-request': '1', 'content-type': 'application/zip' },
      payload: zipBuf,
    });
    assert.equal(imported.statusCode, 201, imported.body);
    const skillId = imported.json().id;

    const bind = await app.inject({
      method: 'PUT',
      url: `/api/bots/${bot.id}/skills/bindings/${skillId}`,
      headers: { cookie, 'x-console-request': '1' },
      payload: { enabled: true },
    });
    assert.equal(bind.statusCode, 200);
    assert.equal(bind.json().enabledCount, 1);

    assert.equal(
      (await app.inject({ url: `/internal/workers/${bot.id}/skills`, headers: { authorization: `Bearer ${other.workerToken}` } }))
        .statusCode,
      401,
    );

    const manifest = await app.inject({
      url: `/internal/workers/${bot.id}/skills`,
      headers: { authorization: `Bearer ${bot.workerToken}` },
    });
    assert.equal(manifest.statusCode, 200);
    assert.equal(manifest.json().skills.length, 1);

    const bundle = await app.inject({
      url: `/internal/workers/${bot.id}/skills/bundle`,
      headers: { authorization: `Bearer ${bot.workerToken}` },
    });
    assert.equal(bundle.statusCode, 200);
    assert.equal(bundle.json().skills[0].files.length, 2);

    const applied = await app.inject({
      method: 'POST',
      url: `/internal/workers/${bot.id}/skills/applied`,
      headers: { authorization: `Bearer ${bot.workerToken}` },
      payload: { snapshotHash: manifest.json().snapshotHash, count: 1 },
    });
    assert.equal(applied.statusCode, 200);

    const botView = await app.inject({ url: `/api/bots/${bot.id}/skills`, headers: { cookie } });
    assert.equal(botView.json().sync.synced, true);
  } finally {
    await app.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
