import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { AddressInfo } from 'node:net';
import test from 'node:test';
import { createConsole } from '../src/console/server.js';
import { DockerClient } from '../src/console/docker.js';
import { assertAccepted, piFixture, pngBase64, respond, sendReply, requestHost, bindHost } from './fixtures/pi-e2e.js';

test('managed ingress snapshots background photos and stickers offline for later vision after Worker replacement', { timeout: 65_000 }, async t => {
  const f = await piFixture(t, (call, response) => {
    if (call.results.length) { assertAccepted(call); respond(call, response, 'Internal completion.'); return; }
    assert.deepEqual(call.batch.map(message => message.messageId), ['image-background', 'sticker-background', 'mface-background', 'failed-sticker', 'later-trigger']);
    assert.deepEqual(call.replyTargetMessageIds, ['later-trigger']);
    assert.deepEqual(call.images, [`data:image/png;base64,${pngBase64}`]);
    const ready = call.batch.slice(0, 3).map(message => message.images![0]!);
    assert.equal(new Set(ready.map(image => image.path)).size, 1, 'Repeated content shares one cached image and one vision block.');
    for (const image of ready) assert.match(image.path, /\.qq-images\/[a-f0-9]{64}\.png$/);
    assert.equal(new Set(ready.map(image => (image as { attachmentId?: string }).attachmentId)).size, 3, 'Each message keeps its own attachment association.');
    assert.equal((call.batch[3]!.images![0] as { status?: string }).status, 'failed');
    assert.equal(call.batch[3]!.images![0]!.path, undefined);
    assert.match(call.batch[1]!.text, /表情包/);
    assert.match(call.batch[2]!.text, /表情包/);
    assert.doesNotMatch(JSON.stringify(call.body), /signed-image-token|images\.invalid/);
    sendReply(call, response, [{ type: 'text', text: 'Cached image received.' }]);
  });
  const directory = await mkdtemp(join(tmpdir(), 'managed-image-e2e-console-'));
  let expired = false, downloads = 0;
  const consoleApp = await createConsole({ dataDir: directory, timers: false, staticDir: '/nonexistent',
    docker: new DockerClient({ socketPath: 'unused', image: 'unused', network: 'unused', consoleUrl: 'unused' }),
    incomingImageFetch: async input => {
      assert.match(String(input), /^https:\/\/images\.invalid\/(?:photo|sticker|mface|failed)\?token=signed-image-token$/); downloads++;
      if (String(input).includes('/failed?')) return new Response('', { status: 403 });
      return expired ? new Response('', { status: 403 }) : new Response(Buffer.from(pngBase64, 'base64'));
    } });
  t.after(async () => { await consoleApp.app.close(); await rm(directory, { recursive: true, force: true }); });
  await consoleApp.app.listen({ host: bindHost, port: 0 });
  const connection = consoleApp.db.createNapcatConnection({ name: 'Isolated', wsUrl: f.localWsUrl });
  const bot = consoleApp.db.createBot({ name: 'Example', targetType: 'group', targetId: '1001', connectionId: connection.id,
    config: { model: 'synthetic-model', baseUrl: f.modelUrl, modelApi: 'openai-responses', memoryEnabled: false,
      replyProbability: 0, imageTimeout: 2, voiceEnabled: false, allowCommands: false, allowFileWrites: false } });
  consoleApp.db.setDesiredState(bot.id, 'running'); consoleApp.db.setRuntime(bot.id, { state: 'starting' });
  await consoleApp.gateway.reconcile();
  await f.waitFor(() => consoleApp.gateway.getConnectionStatus(connection.id).online, 'mock QQ login');
  const background = f.event('image-background', '', false);
  f.broadcast({ ...background, message: [{ type: 'image', data: { url: 'https://images.invalid/photo?token=signed-image-token' } }] });
  f.broadcast({ ...background, message_id: 'sticker-background', message: [{ type: 'image', data: { sub_type: 1, summary: '[动画表情]', url: 'https://images.invalid/sticker?token=signed-image-token' } }] });
  f.broadcast({ ...background, message_id: 'mface-background', message: [{ type: 'mface', data: { summary: '[动画表情]', url: 'https://images.invalid/mface?token=signed-image-token' } }] });
  f.broadcast({ ...background, message_id: 'failed-sticker', message: [{ type: 'image', data: { sub_type: 1, summary: '[动画表情]', url: 'https://images.invalid/failed?token=signed-image-token' } }] });
  await f.waitFor(() => {
    const images = consoleApp.db.images.list(bot.id);
    return images.length === 4 && images.filter(image => image.status === 'ready').length === 3 && images.some(image => image.status === 'failed');
  }, 'Console prefetches photos and stickers while Worker offline');
  assert.equal(f.calls.length, 0); assert.equal(f.outgoing.length, 0); expired = true;
  const environment = { CONSOLE_URL: `http://${requestHost}:${(consoleApp.app.server.address() as AddressInfo).port}`,
    BOT_INSTANCE_ID: bot.id, WORKER_TOKEN: bot.workerToken };
  const first = await f.start('1001', environment);
  await f.waitFor(() => consoleApp.db.images.list(bot.id).length === 0, 'Worker confirms durable image transfer');
  assert.equal(consoleApp.db.pendingNapcatEventCount(bot.id), 0); assert.equal(f.calls.length, 0);
  assert.ok(existsSync(join(f.dataPath(), 'bridge.sqlite3')));
  await f.stop(first);
  await f.start('1001', environment);
  await f.waitFor(() => consoleApp.gateway.getBotStatus(bot.id).channelConnected, 'replacement Worker connected');
  f.send('later-trigger', 'What was in that picture?');
  await f.waitFor(() => f.complete(5), 'Pi completes using persisted photos and stickers');
  assert.equal(downloads, 4);
  assert.deepEqual(f.outgoing.flatMap(message => message.params.message.filter(segment => segment.type === 'text').map(segment => segment.data.text)), ['Cached image received.']);
  await f.waitFor(() => consoleApp.db.getConversation(bot.id)?.items.some(item => item.type === 'message.images.updated' &&
    (item.payload.images as Array<{ status: string }>).some(image => image.status === 'ready')) ?? false, 'attachment events uploaded');
});

test('text-only model receives sticker context without inline image content', { timeout: 30_000 }, async t => {
  const f = await piFixture(t, (call, response) => {
    if (call.results.length) { assertAccepted(call); respond(call, response, 'Internal completion.'); return; }
    assert.deepEqual(call.batch.map(message => message.messageId), ['sticker-background', 'later-trigger']);
    assert.deepEqual(call.replyTargetMessageIds, ['later-trigger']);
    assert.deepEqual(call.images, []);
    assert.doesNotMatch(JSON.stringify(call.body), /data:image\//);
    assert.match(call.batch[0]!.text, /表情包/);
    sendReply(call, response, [{ type: 'text', text: 'Text context received.' }]);
  });
  await f.start('1001', { AGENT_SUPPORTS_IMAGES: 'false' });
  await f.waitFor(() => f.connections > 0, 'Worker mock QQ connection');
  f.broadcast({ ...f.event('sticker-background', '', false), message: [{ type: 'mface', data: { summary: '[动画表情]', file: `base64://${pngBase64}` } }] });
  await f.waitFor(() => f.read('1001', db => db.prepare('SELECT COUNT(*) AS n FROM incoming_image_cache WHERE status=?').get('ready')?.n === 1), 'sticker saved without starting a model turn');
  assert.equal(f.calls.length, 0);
  f.send('later-trigger', 'Please answer the text.');
  await f.waitFor(() => f.complete(2), 'text-only model finishes');
});
