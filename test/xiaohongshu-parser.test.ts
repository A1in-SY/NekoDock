import assert from 'node:assert/strict';
import test from 'node:test';
import { fetchXiaohongshuMedia, fetchXiaohongshuNote, parseXiaohongshuNote } from '../src/plugins/xiaohongshu/api.js';
import { normalizeXiaohongshuResource, xiaohongshuResources } from '../src/plugins/xiaohongshu/recognize.js';

const id = 'abcdef012345678901234567';
const otherId = 'abcdef012345678901234568';
const canonical = `https://www.xiaohongshu.com/explore/${id}`;
const mobile = `https://www.xiaohongshu.com/discovery/item/${id}`;
const image = 'https://sns-webpic-qc.xhscdn.com/example.jpg?sign=demo';
const short = 'https://xhslink.com/o/Demo';
const signal = new AbortController().signal;
const resource = normalizeXiaohongshuResource(canonical)!;

function hydration(value: object): string {
  return `<script nonce="test">window.__INITIAL_STATE__ = ${JSON.stringify(value)};</script>`;
}

test('识别文本、分享卡片和小红书短链，保留同一笔记的分享参数', () => {
  const result = xiaohongshuResources({ message: [
    { type: 'text', data: { text: `${canonical}；http://xhslink.cn/a/Demo，${short}。https://xhslink.com/m/Demo` } },
    { type: 'json', data: { data: JSON.stringify({ meta: { news: { qqdocurl: `${mobile}?xsec_token=demo%3D&amp;xsec_source=app_share&amp;share_id=discard` } } }) } },
  ] });
  assert.deepEqual(result.map(value => [value.kind, value.url]), [
    ['note', `${mobile}?xsec_token=demo%3D&xsec_source=app_share`],
    ['short', 'https://xhslink.cn/a/Demo'], ['short', short], ['short', 'https://xhslink.com/m/Demo'],
  ]);
  for (const value of [
    canonical.replace('www.xiaohongshu.com', 'www.xiaohongshu.com.example.test'),
    `https://user@www.xiaohongshu.com/explore/${id}`, `https://www.xiaohongshu.com:8443/explore/${id}`,
    'https://www.xiaohongshu.com/explore', 'https://xhslink.com/o/Demo/anything',
  ]) assert.equal(normalizeXiaohongshuResource(value), null);
});

test('桌面图文按笔记标识提取，原位保留无效图片并安全处理 undefined', () => {
  const state = hydration({ note: { noteDetailMap: {
    [otherId]: { note: { type: 'video', title: '推荐内容' } },
    [id]: { note: { type: 'normal', title: '测试图文', desc: '引号 "、大括号 } 和 undefined', extra: 'REPLACE_ME',
      user: { nickname: '测试作者' }, imageList: [{ urlDefault: image }, { url: 'https://other.example.test/a' },
        { infoList: [{ imageScene: 'WB_DFT', url: '//sns-webpic-qc.xhscdn.com/third.jpg' }] }], time: 1_761_234_567_000 } },
  } } }).replace('"REPLACE_ME"', 'undefined');
  const note = parseXiaohongshuNote(state, resource);
  assert.equal(note.kind, 'image');
  assert.equal(note.description, '引号 "、大括号 } 和 undefined');
  assert.equal(note.author, '测试作者');
  assert.equal(note.publishedAt, 1_761_234_567);
  assert.deepEqual(note.images, [image, undefined, 'https://sns-webpic-qc.xhscdn.com/third.jpg']);
  assert.deepEqual(note.videoCandidates, []);
});

test('移动视频返回公开的 MP4 候选及宽高、大小和时长', () => {
  const signed = 'https://sns-video-al.xhscdn.com/stream/test.mp4?t=123&sign=demo';
  const state = hydration({ noteData: { data: { noteData: { noteId: id, type: 'video', title: '测试视频',
    user: { nickName: '作者' }, cover: { url: image }, video: { media: { stream: {
      h264: [{ format: 'mp4', masterUrl: signed, backupUrls: [signed, 'http://sns-video-hw.xhscdn.net/backup.mp4', 'https://other.example.test/a.mp4'],
        width: 720, height: 1280, size: 5000, duration: 31500 }, { format: 'm3u8', masterUrl: 'https://sns-video-al.xhscdn.com/live.m3u8' }],
      h265: [{ masterUrl: 'https://sns-video-bd.xhscdn.com/second.mp4', width: 360, height: 640 }],
    } } } } } } });
  const note = parseXiaohongshuNote(state, normalizeXiaohongshuResource(mobile)!);
  assert.equal(note.kind, 'video');
  assert.equal(note.author, '作者');
  assert.equal(note.durationSeconds, 31.5);
  assert.deepEqual(note.images, [image]);
  assert.deepEqual(note.videoCandidates.map(({ url, codec, width, height, sizeBytes }) => [url, codec, width, height, sizeBytes]), [
    [signed, 'h264', 720, 1280, 5000], ['https://sns-video-hw.xhscdn.net/backup.mp4', 'h264', 720, 1280, 5000],
    ['https://sns-video-bd.xhscdn.com/second.mp4', 'h265', 360, 640, undefined],
  ]);
});

test('短链 Location 和 Found 跳转都保留 xsec 参数，输出使用笔记 Canonical URL', async () => {
  const noteHtml = hydration({ noteData: { data: { noteData: { noteId: id, type: 'normal', title: '测试笔记' } } } });
  const target = `${mobile}?xsec_token=demo&xsec_source=app_share`;
  for (const shortResponse of [new Response(null, { status: 302, headers: { location: `${target}&share_id=discard` } }),
    new Response(`<a href='${target.replaceAll('&', '&amp;')}'>Found</a>`),
  ]) {
    const calls: string[] = [];
    const fetcher: typeof fetch = async (url, init) => {
      calls.push(String(url));
      assert.equal(init?.redirect, 'manual');
      return calls.length === 1 ? shortResponse : new Response(noteHtml);
    };
    const note = await fetchXiaohongshuNote(normalizeXiaohongshuResource(short)!, fetcher, signal);
    assert.deepEqual(calls, [short, target]);
    assert.equal(note.url, canonical);
  }
});

test('拒绝链接和媒体的站外跳转、错误页和不相关的笔记', async () => {
  let calls = 0;
  const rejected: typeof fetch = async () => { calls++; return new Response(null, { status: 302, headers: { location: 'http://127.0.0.1/internal' } }); };
  await assert.rejects(fetchXiaohongshuNote(normalizeXiaohongshuResource(short)!, rejected, signal), /XIAOHONGSHU_REDIRECT_REJECTED/u);
  await assert.rejects(fetchXiaohongshuMedia(image, rejected, signal), /XIAOHONGSHU_MEDIA_URL_REJECTED/u);
  assert.equal(calls, 2);
  await assert.rejects(fetchXiaohongshuNote(resource, async () => new Response(null, { status: 302, headers: { location: '/login' } }), signal), /XIAOHONGSHU_ACCESS_RESTRICTED/u);
  assert.throws(() => parseXiaohongshuNote(`<meta property="og:title" content="小红书登录"><meta property="og:image" content="${image}">`, resource), /XIAOHONGSHU_RESPONSE_INVALID/u);
  assert.throws(() => parseXiaohongshuNote(hydration({ noteData: { data: { noteData: { noteId: otherId, type: 'video' } } } }), resource), /XIAOHONGSHU_RESPONSE_INVALID/u);
  assert.throws(() => parseXiaohongshuNote(hydration({ noteData: { data: { noteData: { type: 'normal', title: '未绑定的笔记' } } } }), resource), /XIAOHONGSHU_RESPONSE_INVALID/u);
  assert.throws(() => parseXiaohongshuNote(hydration({ noteData: { data: { noteData: { noteId: id, type: 'normal' } } } }), resource), /XIAOHONGSHU_RESPONSE_INVALID/u);
});

test('网络和响应体读取失败可以重试，取消保留原原因', async () => {
  const expectRetryable = { code: 'XIAOHONGSHU_NETWORK_FAILED', retryable: true };
  await assert.rejects(fetchXiaohongshuNote(resource, async () => { throw new Error('test network failure'); }, signal), expectRetryable);
  await assert.rejects(fetchXiaohongshuNote(resource, async () => new Response(new ReadableStream({
    start(controller) { controller.error(new Error('test stream failure')); },
  })), signal), expectRetryable);
  const cancelled = new Error('cancelled by caller');
  await assert.rejects(fetchXiaohongshuNote(resource, async () => new Response(), AbortSignal.abort(cancelled)), cancelled);
});

test('清理正文话题标记和 og:title 站点后缀，并保留作者 ID 与头像', () => {
  const avatar = 'https://sns-avatar-qc.xhscdn.com/avatar/demo.jpg';
  const userId = '5f1234567890abcdef123456';
  const state = hydration({ note: { noteDetailMap: {
    [id]: { note: { type: 'normal', title: '周末探店', desc: '很好吃 #美食推荐[话题]# #咖啡[话题]#',
      user: { userId, nickname: '作者名', avatar }, imageList: [{ urlDefault: image }] } },
  } } });
  const note = parseXiaohongshuNote(state, resource);
  assert.equal(note.description, '很好吃 #美食推荐 #咖啡');
  assert.equal(note.authorId, userId);
  assert.equal(note.avatar, avatar);
  const og = parseXiaohongshuNote(`<meta property="og:url" content="${canonical}"><meta property="og:title" content="分享标题 - 小红书"><meta property="og:description" content="摘要 #日常[话题]#"><meta property="og:video" content="https://sns-video-al.xhscdn.com/v.mp4"><meta property="og:image" content="${image}">`, resource);
  assert.equal(og.title, '分享标题');
  assert.equal(og.description, '摘要 #日常');
});
