import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { gunzipSync } from 'node:zlib';
import { ConsoleDatabase } from '../src/console/database.js';
import { INSPECTION_LIMITS } from '../src/console/context-inspector.js';
import { createConsole } from '../src/console/server.js';
import { DockerClient } from '../src/console/docker.js';
import type { ContextSnapshot, PromptPreview, ReplyDecisionSnapshot } from '../src/context-inspector-contract.js';

function context(runId = 'run-1', requestIndex = 1, startedAt = Date.now()): ContextSnapshot {
  return { schemaVersion: 1, operation: 'run', runId, requestIndex, startedAt, configRevision: 1,
    model: 'synthetic-model', api: 'openai-responses', thinkingLevel: 'off', supportsImages: false,
    durationMs: 12, status: 'completed', contextWindow: 32000, estimatedTokens: 20, contextOccupancy: 20 / 32000,
    systemPrompt: 'Synthetic system prompt.', sections: [], skills: [], tools: [],
    messages: [{ index: 0, role: 'user', content: 'Synthetic input.', estimatedTokens: 4, source: 'new_input' }] };
}
function decision(id = 'decision-1', startedAt = Date.now()): ReplyDecisionSnapshot {
  return { schemaVersion: 1, decisionId: id, configRevision: 1, startedAt, durationMs: 25,
    model: 'synthetic-judge', threshold: 0.75, status: 'completed',
    candidates: [{ messageId: 'message-1', text: 'Synthetic candidate.', score: 0.84, triggered: true }],
    input: { recent_messages: [], candidates: [{ text: 'Synthetic candidate.' }] } };
}
function preview(snapshotHash?: string): PromptPreview {
  return { schemaVersion: 1, configRevision: 1, generatedAt: Date.now(), model: 'synthetic-model',
    api: 'openai-responses', thinkingLevel: 'off', supportsImages: false, contextWindow: 32000,
    estimatedTokens: 10, systemPrompt: 'Synthetic preview.', sections: [], skills: [], tools: [], permissions: {}, currentSnapshotHash: snapshotHash };
}
function database(t: test.TestContext) {
  const dir = mkdtempSync(join(tmpdir(), 'context-inspector-'));
  const path = join(dir, 'console.sqlite3'), db = new ConsoleDatabase(path, join(dir, 'master.key'));
  const raw = new DatabaseSync(path);
  const bot = db.createBot({ name: 'Synthetic instance', targetType: 'group', targetId: '10001', config: { modelApiKey: 'synthetic-configured-key', proxyUsername: 'synthetic-user', proxyPassword: 'synthetic-proxy-password' } });
  t.after(() => { raw.close(); db.close(); rmSync(dir, { recursive: true, force: true }); });
  return { db, bot, raw };
}

test('inspection records are gzip-compressed, idempotent, scoped by instance and independent from chat events', async t => {
  const { db, bot, raw } = database(t), store = db.contextInspector;
  const input = context();
  await store.ingestContexts(bot.id, [context('run-1', 2), input]);
  await store.ingestContexts(bot.id, [{ ...input, systemPrompt: 'Retry must not replace a completed snapshot.' }]);
  assert.deepEqual(store.contexts(bot.id, 'run-1').snapshots.map(item => item.requestIndex), [1, 2]);
  assert.equal(store.contexts(bot.id, 'run-1').snapshots[0]!.systemPrompt, input.systemPrompt);
  const row = raw.prepare('SELECT body,bytes FROM context_snapshots LIMIT 1').get() as { body: Uint8Array; bytes: number };
  assert.equal(row.body[0], 0x1f); assert.equal(row.body[1], 0x8b);
  assert.equal(row.bytes, row.body.byteLength);
  assert.equal(JSON.parse(gunzipSync(row.body).toString()).runId, 'run-1');
  assert.equal(raw.prepare('SELECT COUNT(*) AS n FROM event_projection').get()!.n, 0);
  assert.equal(raw.prepare('SELECT COUNT(*) AS n FROM conversations').get()!.n, 0);
  assert.deepEqual(store.runs(bot.id).runs, [{ runId: 'run-1', operation: 'run', startedAt: input.startedAt, requestCount: 2, model: input.model, configRevision: 1 }]);
  const other = db.createBot({ name: 'Other instance', targetType: 'group', targetId: '10002', config: {} });
  assert.deepEqual(store.contexts(other.id, 'run-1'), { snapshots: [] });
  assert.deepEqual(store.runs(other.id), { runs: [] });
  assert.throws(() => store.contexts('missing', 'run-1'), /实例不存在/u);
});

test('Console ingestion scrubs credentials, binary media, signatures and historical configured secrets', async t => {
  const { db, bot, raw } = database(t);
  db.updateBot(bot.id, { expectedRevision: 1, config: { modelApiKey: 'synthetic-replacement-key' } });
  const secrets = ['synthetic-configured-key', 'synthetic-replacement-key', 'synthetic-proxy-password', 'sk-synthetic-secret', 'th-synthetic-secret', 'synthetic-bearer', 'synthetic-cookie', 'synthetic-signature'];
  const value = context();
  value.systemPrompt = secrets.slice(0, 5).join(' ') + ' Bearer synthetic-bearer Cookie: synthetic-cookie';
  value.messages[0]!.content = [
    { type: 'image', mimeType: 'image/png', data: 'aGVsbG8tbWVkaWE=' },
    { type: 'thinking', text: 'Synthetic reasoning.', signature: 'synthetic-signature' },
    { type: 'text', text: 'data:image/png;base64,aGVsbG8tbWVkaWE=' },
  ];
  await db.contextInspector.ingestContexts(bot.id, [value]);
  const stored = raw.prepare('SELECT body FROM context_snapshots').get() as { body: Uint8Array };
  const serialized = gunzipSync(stored.body).toString();
  for (const secret of [...secrets, 'aGVsbG8tbWVkaWE=']) assert.equal(serialized.includes(secret), false, secret);
  assert.equal(JSON.stringify(db.contextInspector.contexts(bot.id, 'run-1')).includes('synthetic-signature'), false);
  assert.ok(value.systemPrompt.includes('synthetic-configured-key'), 'observations must not mutate the input');
});

test('context retention enforces 50 runs, 200 requests, seven days and shared storage budget', async t => {
  const { db, bot, raw } = database(t), store = db.contextInspector, now = Date.now();
  for (let index = 0; index < 51; index++) await store.ingestContexts(bot.id, [context(`run-${index}`, 1, now - 1000 + index)]);
  assert.equal(raw.prepare('SELECT COUNT(DISTINCT run_id) AS n FROM context_snapshots').get()!.n, 50);
  assert.equal(store.runs(bot.id).runs.length, 50);
  assert.equal(store.contexts(bot.id, 'run-0').snapshots.length, 0);
  for (let index = 1; index <= 201; index++) await store.ingestContexts(bot.id, [context('many-requests', index, now + index)]);
  assert.equal(raw.prepare('SELECT COUNT(*) AS n FROM context_snapshots').get()!.n, 200);
  assert.equal(store.contexts(bot.id, 'many-requests').snapshots.at(0)!.requestIndex, 2);
  await store.ingestContexts(bot.id, [context('expired', 1, now - INSPECTION_LIMITS.retentionMs - 1)]);
  assert.equal(store.contexts(bot.id, 'expired').snapshots.length, 0);
  await store.ingestDecisions(bot.id, [decision('budget-decision', now - 10000)]);
  raw.prepare('UPDATE reply_decision_snapshots SET bytes=? WHERE bot_id=?').run(INSPECTION_LIMITS.storageBytes, bot.id);
  store.cleanup(now);
  assert.equal(store.decisions(bot.id).decisions.length, 0, 'oldest records across both tables are evicted first');
  assert.equal(store.contexts(bot.id, 'many-requests').snapshots.length, 200);
  store.cleanup(now + INSPECTION_LIMITS.retentionMs + 1000);
  assert.equal(raw.prepare('SELECT COUNT(*) AS n FROM context_snapshots').get()!.n, 0);
});

test('Jev snapshots support message lookup, stable cursors, idempotency, all terminal states and retention', async t => {
  const { db, bot, raw } = database(t), store = db.contextInspector;
  const values: ReplyDecisionSnapshot[] = [
    decision(), { ...decision('below'), candidates: [{ messageId: 'message-2', text: 'Synthetic skip.', score: 0.2, triggered: false }] },
    { ...decision('timeout'), status: 'timeout', candidates: [{ messageId: 'message-3', text: 'Synthetic timeout.', triggered: false }] },
  ];
  await store.ingestDecisions(bot.id, values); await store.ingestDecisions(bot.id, values);
  assert.equal(store.decisions(bot.id).decisions.length, 3);
  assert.equal(store.decisions(bot.id, { messageId: 'message-1' }).decisions[0]!.candidates[0]!.score, 0.84);
  const page = store.decisions(bot.id, { limit: 2 });
  assert.ok(page.nextBefore); assert.equal(store.decisions(bot.id, { before: page.nextBefore!, limit: 2 }).decisions.length, 1);
  assert.equal(store.decisions(bot.id, { messageId: 'message-3' }).decisions[0]!.status, 'timeout');
  assert.throws(() => store.decisions(bot.id, { limit: 101 }), /分页/u);
  for (let index = 0; index < 26; index++) await store.ingestDecisions(bot.id, Array.from({ length: 20 }, (_, offset) => decision(`retained-${index * 20 + offset}`)));
  assert.equal(raw.prepare('SELECT COUNT(*) AS n FROM reply_decision_snapshots').get()!.n, 500);
  assert.equal(raw.prepare('SELECT COUNT(*) AS n FROM reply_decision_messages').get()!.n, 500, 'eviction deletes lookup entries');
  assert.equal(raw.prepare('SELECT COUNT(*) AS n FROM event_projection').get()!.n, 0);
  store.cleanup(Date.now() + INSPECTION_LIMITS.retentionMs + 1000);
  assert.equal(store.decisions(bot.id).decisions.length, 0);
  assert.equal(raw.prepare('SELECT COUNT(*) AS n FROM reply_decision_messages').get()!.n, 0);
  await assert.rejects(store.ingestDecisions(bot.id, [{ ...decision(), status: 'unknown' }]), /无效/u);
  await assert.rejects(store.ingestContexts(bot.id, [{ ...context(), systemPrompt: 'x'.repeat(INSPECTION_LIMITS.snapshotBytes) }]), /体积上限/u);
});

class FakeDocker extends DockerClient {
  constructor() { super({ socketPath: 'unused', image: 'unused', network: 'unused', consoleUrl: 'unused' }); }
  override async inspect() { return null; }
}

test('inspection HTTP endpoints enforce administrator and Worker authentication and expose preview revision state', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'context-inspector-http-'));
  const { app, db } = await createConsole({ dataDir: dir, docker: new FakeDocker(), timers: false, staticDir: '/nonexistent' });
  t.after(async () => { await app.close(); rmSync(dir, { recursive: true, force: true }); });
  const bot = db.createBot({ name: 'Synthetic HTTP instance', targetType: 'group', targetId: '10001', config: {} });
  const adminPaths = [`/api/bots/${bot.id}/runs/run-1/context`, `/api/bots/${bot.id}/reply-decisions`, `/api/bots/${bot.id}/prompt-preview`, `/api/bots/${bot.id}/context-runs`];
  for (const path of adminPaths) assert.equal((await app.inject(path)).statusCode, 401);
  const setup = await app.inject({ method: 'POST', url: '/api/setup', headers: { 'x-console-request': '1' }, payload: { password: 'synthetic-long-password' } });
  const cookie = setup.headers['set-cookie']!.toString().split(';')[0]!, admin = { cookie }, worker = { authorization: `Bearer ${bot.workerToken}` };
  assert.deepEqual((await app.inject({ url: adminPaths[0], headers: admin })).json(), { snapshots: [] });
  for (const path of ['context-snapshots', 'reply-decisions', 'prompt-preview']) assert.equal((await app.inject({ method: 'POST', url: `/internal/workers/${bot.id}/${path}`, payload: {} })).statusCode, 401);
  const upload = await app.inject({ method: 'POST', url: `/internal/workers/${bot.id}/context-snapshots`, headers: worker, payload: { snapshots: [context()] } });
  assert.equal(upload.statusCode, 200, upload.body);
  assert.equal((await app.inject({ url: adminPaths[0], headers: admin })).json().snapshots.length, 1);
  const index = (await app.inject({ url: adminPaths[3], headers: admin })).json();
  assert.equal(index.runs.length, 1); assert.equal(index.runs[0].runId, 'run-1');
  assert.equal(JSON.stringify(index).includes('Synthetic system prompt.'), false);
  assert.equal(JSON.stringify(index).includes('Synthetic input.'), false);
  assert.equal((await app.inject({ url: '/api/bots/missing/context-runs', headers: admin })).statusCode, 404);
  assert.equal((await app.inject({ url: '/api/bots/missing/runs/run-1/context', headers: admin })).statusCode, 404);
  assert.equal((await app.inject({ url: `/api/bots/${bot.id}/reply-decisions?limit=1000`, headers: admin })).statusCode, 400);
  const hash = db.skills.workerManifest(bot.id).snapshotHash;
  db.skills.markApplied(bot.id, { snapshotHash: hash, count: 0 });
  const posted = await app.inject({ method: 'POST', url: `/internal/workers/${bot.id}/prompt-preview`, headers: worker, payload: { preview: preview(hash) } });
  assert.equal(posted.statusCode, 200, posted.body);
  assert.equal((await app.inject({ url: adminPaths[2], headers: admin })).json().status, 'stopped');
  db.setDesiredState(bot.id, 'running'); db.setRuntime(bot.id, { state: 'running' });
  db.ingestHeartbeat(bot.id, { revision: 1, connected: true, processing: false, drained: true, events: [] });
  assert.equal((await app.inject({ url: adminPaths[2], headers: admin })).json().status, 'current');
  db.updateBot(bot.id, { expectedRevision: 1, config: { persona: 'Saved synthetic persona.' } });
  const pending = (await app.inject({ url: adminPaths[2], headers: admin })).json();
  assert.equal(pending.status, 'pending'); assert.equal(pending.preview.configRevision, 1); assert.equal(pending.desiredRevision, 2);
  await db.contextInspector.ingestPreview(bot.id, { ...preview(hash), configRevision: 2 });
  const unavailable = (await app.inject({ url: adminPaths[2], headers: admin })).json();
  assert.equal(unavailable.status, 'unavailable'); assert.equal(unavailable.preview, null);
  // Sticker-enabled bot reports unavailable when preview hash mismatches applied state, pending when synced=false, and current once synced.
  const stickerBot = db.createBot({ name: 'Sticker preview bot', targetType: 'group', targetId: '10003', config: { stickerEnabled: true } });
  const skillHash = db.skills.workerManifest(stickerBot.id).snapshotHash;
  const stickerHash = db.stickers.workerManifest(stickerBot.id).snapshotHash;
  db.skills.markApplied(stickerBot.id, { snapshotHash: skillHash, count: 0 });
  db.setDesiredState(stickerBot.id, 'running'); db.setRuntime(stickerBot.id, { state: 'running' });
  db.ingestHeartbeat(stickerBot.id, { revision: 1, connected: true, processing: false, drained: true, events: [] });
  const staleStickerHash = '0'.repeat(64);
  await db.contextInspector.ingestPreview(stickerBot.id, { ...preview(skillHash), stickerSnapshotHash: staleStickerHash });
  assert.equal((await app.inject({ url: `/api/bots/${stickerBot.id}/prompt-preview`, headers: admin })).json().status, 'unavailable');
  db.stickers.markApplied(stickerBot.id, { snapshotHash: staleStickerHash, count: 0 });
  assert.equal((await app.inject({ url: `/api/bots/${stickerBot.id}/prompt-preview`, headers: admin })).json().status, 'pending');
  db.stickers.markApplied(stickerBot.id, { snapshotHash: stickerHash, count: 0 });
  await db.contextInspector.ingestPreview(stickerBot.id, { ...preview(skillHash), stickerSnapshotHash: stickerHash });
  assert.equal((await app.inject({ url: `/api/bots/${stickerBot.id}/prompt-preview`, headers: admin })).json().status, 'current');
});
