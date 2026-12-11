import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { ConsoleDatabase } from '../src/console/database.js';
import type { PluginContent, PluginRunnerJob, PluginSettings } from '../src/plugin-system/contracts.js';
import { validateXiaohongshuConfig } from '../src/plugins/xiaohongshu/config.js';
import { executeXiaohongshuJob } from '../src/plugins/xiaohongshu/runner.js';

const pluginId = 'xiaohongshu';
const noteId = '0123456789abcdef01234567';
const canonicalUrl = `https://www.xiaohongshu.com/explore/${noteId}`;
const shareToken = 'synthetic-share-token';
const directUrl = `${canonicalUrl}?xsec_token=${shareToken}&xsec_source=pc_share`;
const shortUrl = 'https://xhslink.com/a/Synthetic123';
const sourceId = 'synthetic-share';
const disabled = { postEnhance: false, postDisplay: 'off', videoEnhance: false, videoDisplay: 'off', videoAutoSend: false };
const sourcePng = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAIAAAADCAIAAAA2iEnWAAAAFElEQVR4nGPUaLrEwMDAxAAGUAoAG94BgqFCKSEAAAAASUVORK5CYII=', 'base64');

function fixture(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), 'nekodock-xiaohongshu-pipeline-'));
  const db = new ConsoleDatabase(join(root, 'console.sqlite3'), join(root, 'master.key'));
  t.after(() => { db.close(); rmSync(root, { recursive: true, force: true }); });
  const bot = db.createBot({ name: 'Synthetic bot', targetType: 'group', targetId: '1001', config: {} });
  db.setDesiredState(bot.id, 'running');

  return {
    root,
    view: () => db.plugins.view(bot.id, pluginId),
    results: () => db.plugins.snapshot(bot.id).results,
    claim: () => db.plugins.claim(),
    enable: (config: PluginSettings = {}) => db.plugins.update(bot.id, pluginId, { expectedRevision: 0, enabled: true, config }),
    complete: (job: PluginRunnerJob, content: PluginContent) => {
      assert.deepEqual(db.plugins.complete(job.id, job.lease, { content }), { accepted: true });
    },
    share(text = directUrl) {
      db.enqueueNapcatEvent(bot.id, {
        post_type: 'message', message_type: 'group', group_id: '1001', user_id: '2001', self_id: '3001',
        message_id: sourceId, time: 1, message: [{ type: 'text', data: { text } }],
      }, sourceId);
      db.plugins.sync(bot.id, { bindings: [{ messageId: sourceId, conversationId: 'synthetic-conversation' }] });
    },
  };
}

function resolved(type: 'post' | 'video', durationSeconds?: number): PluginContent {
  const content: PluginContent = {
    type, platform: pluginId, resourceId: `note:${noteId}`, url: canonicalUrl,
    title: 'Synthetic note', description: 'Synthetic text', retrieval: { status: 'ready' },
  };
  if (type === 'post') {
    content.blocks = [{ type: 'paragraph', text: 'Synthetic text' }, { type: 'image', image: {
      id: `note:${noteId}:image:1`, url: 'https://sns-webpic-qc.xhscdn.com/synthetic.jpg', role: 'content', status: 'pending',
    } }];
  } else if (durationSeconds !== undefined) content.durationSeconds = durationSeconds;
  return content;
}

test('Console exposes independent Xiaohongshu settings and skips shares when all four are off', t => {
  const f = fixture(t);
  const initial = f.view();
  assert.equal(initial.enabled, false);
  assert.equal(initial.manifest.name, '小红书增强');
  assert.deepEqual([...initial.manifest.resourceTypes].sort(), ['post', 'video']);
  const schema = initial.manifest.configSchema?.properties;
  assert.ok(schema);
  const postGroup = schema.postEnhance?.group;
  const videoGroup = schema.videoEnhance?.group;
  assert.ok(postGroup && videoGroup);
  assert.notEqual(postGroup, videoGroup);
  assert.equal(schema.postDisplay?.group, postGroup);
  assert.deepEqual(schema.postDisplay?.enum, ['off', 'original', 'card']);
  assert.deepEqual(schema.postDisplay?.enumLabels, ['关闭', '原始图文', '排版图片']);
  assert.equal(schema.videoDisplay?.group, videoGroup);
  assert.deepEqual(schema.videoDisplay?.enum, ['off', 'card']);
  assert.equal(schema.videoAutoSend?.group, videoGroup);
  assert.equal(initial.config.postEnhance, true);
  assert.equal(initial.config.postDisplay, 'off');
  assert.equal(initial.config.videoEnhance, true);
  assert.equal(initial.config.videoDisplay, 'off');
  assert.equal(initial.config.videoAutoSend, false);
  assert.equal(initial.config.postMaxImages, 9);
  assert.equal(initial.config.videoMaxDurationSeconds, 300);

  f.enable({ ...disabled, postMaxImages: 3, videoMaxDurationSeconds: 90 });
  assert.equal(f.view().config.postMaxImages, 3);
  assert.equal(f.view().config.videoMaxDurationSeconds, 90);
  f.share();
  assert.equal(f.claim(), null);
  assert.deepEqual(f.view().jobs, []);
});

test('Xiaohongshu configuration validates unified display modes and rejects removed keys', () => {
  const configured = validateXiaohongshuConfig({ postDisplay: 'card', videoDisplay: 'card', postMaxImages: 3 });
  assert.equal(configured.postDisplay, 'card');
  assert.equal(configured.videoDisplay, 'card');
  assert.equal(configured.postMaxImages, 3);
  assert.throws(() => validateXiaohongshuConfig({ postAutoSend: true }));
  assert.throws(() => validateXiaohongshuConfig({ postDisplay: 'unknown' }));
  assert.throws(() => validateXiaohongshuConfig({ videoDisplay: 'original' }));
});

for (const scenario of [
  { name: 'a post when only video actions are on', type: 'post', config: { videoEnhance: true, videoAutoSend: true }, context: false },
  { name: 'a video when only post actions are on', type: 'video', config: { postEnhance: true, postDisplay: 'card' }, context: false },
  { name: 'a context-only post', type: 'post', config: { postEnhance: true }, context: true, operation: 'prepare', mode: 'none' },
  { name: 'a send-only original post', type: 'post', config: { postDisplay: 'original' }, context: false, operation: 'prepare', mode: 'original' },
  { name: 'a send-only rendered post', type: 'post', config: { postDisplay: 'card' }, context: false, operation: 'prepare', mode: 'card' },
  { name: 'a send-only video card', type: 'video', config: { videoDisplay: 'card' }, context: false, operation: 'prepare', mode: 'card' },
  { name: 'a send-only video of unknown duration', type: 'video', config: { videoAutoSend: true }, context: false, operation: 'download' },
  { name: 'a video beyond its configured duration limit', type: 'video', config: { videoEnhance: true, videoAutoSend: true, videoMaxDurationSeconds: 30 }, context: true, duration: 31 },
] as const) {
  test(`Console applies Xiaohongshu controls after classifying ${scenario.name}`, t => {
    const f = fixture(t);
    f.enable({ ...disabled, ...scenario.config });
    f.share();
    const first = f.claim();
    assert.ok(first);
    assert.equal(first.operation, 'resolve');
    assert.equal(first.pluginId, pluginId);
    assert.equal(first.resource.kind, 'note');
    assert.equal(new URL(first.resource.url).searchParams.get('xsec_token'), shareToken);
    assert.doesNotMatch(JSON.stringify(f.view().jobs), /xsec_(?:token|source)|synthetic-share-token/u);

    f.complete(first, resolved(scenario.type, 'duration' in scenario ? scenario.duration : undefined));
    const results = f.results();
    assert.deepEqual(results.map(result => result.kind), scenario.context ? ['enrichment'] : []);
    if (scenario.context) assert.equal(results[0]?.content?.url, canonicalUrl);

    const followup = f.claim();
    if ('operation' in scenario) {
      assert.ok(followup);
      assert.equal(followup.operation, scenario.operation);
      assert.equal(followup.resource.id, `note:${noteId}`);
      assert.equal(followup.resource.kind, first.resource.kind);
      assert.equal(followup.content?.url, canonicalUrl);
      assert.equal(new URL(followup.resource.url).searchParams.get('xsec_token'), shareToken);
      if ('mode' in scenario) assert.deepEqual(followup.presentation, { mode: scenario.mode, provideContext: scenario.context });
    } else assert.equal(followup, null);
    assert.doesNotMatch(JSON.stringify([f.view().jobs, results]), /xsec_(?:token|source)|synthetic-share-token/u);
  });
}

test('short and direct aliases for one Xiaohongshu post produce one enrichment and one prepare job', t => {
  const f = fixture(t);
  f.enable({ ...disabled, postEnhance: true, postDisplay: 'original' });
  f.share(`${shortUrl} ${directUrl}`);
  const seen = new Set<string>();
  for (let index = 0; index < 2; index++) {
    const job = f.claim();
    assert.ok(job);
    assert.equal(job.operation, 'resolve');
    seen.add(job.resource.kind);
    f.complete(job, resolved('post'));
  }
  assert.deepEqual(seen, new Set(['short', 'note']));
  const prepare = f.claim();
  assert.equal(prepare?.operation, 'prepare');
  assert.equal(prepare?.resource.id, `note:${noteId}`);
  assert.deepEqual(prepare?.presentation, { mode: 'original', provideContext: true });
  assert.deepEqual(f.results().map(result => [result.kind, result.content?.resourceId]), [['enrichment', `note:${noteId}`]]);
  assert.equal(f.view().jobs.filter(job => job.operation === 'prepare').length, 1);
  assert.equal(f.claim(), null);
});

test('post preparation uses a refreshed CDN signature while keeping the same source picture', async t => {
  const f = fixture(t);
  f.enable({ ...disabled, postEnhance: true, postDisplay: 'original' });
  f.share();
  const first = f.claim();
  assert.ok(first);
  const cdn = 'https://sns-webpic-qc.xhscdn.com';
  const oldUrl = `${cdn}/202612111215/${'a'.repeat(32)}/synthetic.png?sign=old`;
  const newUrl = `${cdn}/202612111220/${'b'.repeat(32)}/synthetic.png?sign=new`;
  const signal = new AbortController().signal;
  let pageFetches = 0;
  const fetcher: typeof fetch = async url => {
    if (String(url) === newUrl) return new Response(sourcePng, { headers: { 'content-type': 'image/png' } });
    assert.equal(String(url), directUrl);
    const note = { noteId, type: 'normal', title: 'Synthetic note', imageList: [{ url: pageFetches++ === 0 ? oldUrl : newUrl }] };
    const state = { note: { noteDetailMap: { [noteId]: { note } } } };
    return new Response(`<script>window.__INITIAL_STATE__=${JSON.stringify(state)};</script>`);
  };
  const resolve = await executeXiaohongshuJob(first, f.root, signal, fetcher);
  t.after(resolve.cleanup);
  assert.ok(resolve.content);
  f.complete(first, resolve.content);
  const prepare = f.claim();
  assert.ok(prepare);
  const prepared = await executeXiaohongshuJob(prepare, f.root, signal, fetcher);
  t.after(prepared.cleanup);
  const image = prepared.content?.blocks?.find(block => block.type === 'image')?.image;
  assert.equal(image?.url, `${cdn}/synthetic.png`);
  assert.equal(image?.status, 'ready');
  assert.equal(prepared.files?.[0]?.key, image?.assetKey);
  assert.deepEqual(prepared.outputs?.map(output => output.kind), ['reply', 'image']);
  assert.equal(pageFetches, 2);
});

async function renderNote(t: TestContext, imageMaxBytes?: number) {
  const f = fixture(t);
  f.enable({ ...disabled, postEnhance: true, postDisplay: 'card' });
  f.share();
  const first = f.claim();
  assert.ok(first);
  const sourceUrl = 'https://sns-webpic-qc.xhscdn.com/synthetic.jpg';
  const fetcher: typeof fetch = async url => {
    if (String(url) === sourceUrl) return new Response(sourcePng, { headers: { 'content-type': 'image/png' } });
    assert.equal(String(url), directUrl);
    const note = { noteId, type: 'normal', title: 'Synthetic note', desc: 'Synthetic text', imageList: [{ url: sourceUrl }] };
    return new Response(`<script>window.__INITIAL_STATE__=${JSON.stringify({ note: { noteDetailMap: { [noteId]: { note } } } })};</script>`);
  };
  const signal = new AbortController().signal;
  const resolution = await executeXiaohongshuJob(first, f.root, signal, fetcher);
  t.after(resolution.cleanup);
  assert.ok(resolution.content);
  f.complete(first, resolution.content);
  const prepare = f.claim();
  assert.ok(prepare);
  const result = await executeXiaohongshuJob({ ...prepare, imageMaxBytes: imageMaxBytes ?? prepare.imageMaxBytes }, f.root, signal, fetcher);
  t.after(result.cleanup);
  return result;
}

const pillow = spawnSync('python3', ['-c', 'import PIL'], { stdio: 'ignore' }).status === 0;
test('Rendered Xiaohongshu notes send the PNG card and retain the original picture for context', { skip: !pillow }, async t => {
  const result = await renderNote(t);
  const [source, card] = result.files ?? [];
  assert.ok(source && card);
  assert.equal(result.files?.length, 2);
  assert.equal(source.role, 'content');
  assert.deepEqual(await readFile(source.path), sourcePng);
  assert.equal(card.role, 'presentation');
  const bytes = await readFile(card.path);
  assert.equal(bytes.toString('hex', 0, 8), '89504e470d0a1a0a');
  assert.equal(bytes.readUInt32BE(16), 1080);
  assert.deepEqual(result.outputs, [{ kind: 'image', assetKey: card.key, assetRole: 'presentation' }]);
  assert.equal(result.content?.blocks?.find(block => block.type === 'image')?.image.assetKey, source.key);
});

test('A card above the image byte limit falls back to the note text and available pictures', async t => {
  const result = await renderNote(t, sourcePng.length);
  assert.deepEqual(result.files?.map(file => file.role), ['content']);
  assert.deepEqual(result.outputs?.map(output => output.kind), ['reply', 'image']);
  assert.match(result.outputs?.[0]?.text ?? '', /^排版图片生成失败，以下为原始图文。\n[\s\S]*Synthetic text/u);
  assert.equal(result.outputs?.[1]?.assetRole, 'content');
  assert.equal(result.content?.retrieval.status, 'partial');
  assert.equal(result.content?.retrieval.error, 'XIAOHONGSHU_PRESENTATION_FALLBACK');
});

test('Rendered Xiaohongshu video notes send a single PNG video card with cover and avatar', { skip: !pillow }, async t => {
  const f = fixture(t);
  f.enable({ ...disabled, videoEnhance: true, videoDisplay: 'card' });
  f.share();
  const first = f.claim()!;
  const coverUrl = 'https://sns-webpic-qc.xhscdn.com/video-cover.png';
  const avatarUrl = 'https://sns-avatar-qc.xhscdn.com/author-avatar.png';
  const fetcher: typeof fetch = async url => {
    if (String(url) === coverUrl || String(url) === avatarUrl) return new Response(sourcePng, { headers: { 'content-type': 'image/png' } });
    assert.equal(String(url), directUrl);
    const note = {
      noteId, type: 'video', title: '测试视频笔记', desc: '测试视频正文 #日常[话题]#',
      user: { userId: 'u-1', nickname: '视频作者', avatar: avatarUrl },
      cover: { url: coverUrl },
      video: { media: { stream: { h264: [{ format: 'mp4', masterUrl: 'https://sns-video-al.xhscdn.com/v.mp4', width: 720, height: 1280, duration: 45000 }] } } },
    };
    return new Response(`<script>window.__INITIAL_STATE__=${JSON.stringify({ noteData: { data: { noteData: note } } })};</script>`);
  };
  const signal = new AbortController().signal;
  const resolution = await executeXiaohongshuJob(first, f.root, signal, fetcher);
  t.after(resolution.cleanup);
  assert.equal(resolution.content?.type, 'video');
  assert.equal(resolution.content?.authorAvatar?.role, 'avatar');
  f.complete(first, resolution.content!);
  const prepare = f.claim()!;
  assert.equal(prepare.operation, 'prepare');
  assert.equal(prepare.presentation?.mode, 'card');
  const result = await executeXiaohongshuJob(prepare, f.root, signal, fetcher);
  t.after(result.cleanup);
  assert.deepEqual(result.files?.map(file => file.role), ['cover', 'avatar', 'presentation']);
  assert.deepEqual(result.outputs, [{ kind: 'image', assetKey: 'card-0', assetRole: 'presentation' }]);
  const bytes = await readFile(result.files!.at(-1)!.path);
  assert.equal(bytes.toString('hex', 0, 8), '89504e470d0a1a0a');
  assert.equal(bytes.readUInt32BE(16), 1080);
});
