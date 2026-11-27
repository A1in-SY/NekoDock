import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { BridgeStore } from '../src/store.js';
import { MemoryStore } from '../src/memory-store.js';
import { buildMemoryRecall } from '../src/memory-recall.js';
import { cleanRecallQuery, estimateMemoryTokens, memoryRelevance } from '../src/memory-search.js';
import type { MemoryChange, MemoryItem } from '../src/memory-contract.js';
import type { PendingBatch } from '../src/types.js';

function fixture() {
  const dir = mkdtempSync(join(tmpdir(), 'memory-recall-'));
  const file = join(dir, 'bridge.sqlite3');
  const chat = new BridgeStore(file, { type: 'group', id: '10001' });
  const store = new MemoryStore(file);
  store.enableChatProjection();
  store.initialize(true);
  const incoming = (id: string, text: string, sender = '2001', senderName = 'Alice', time = Math.floor(Date.now() / 1000)) =>
    chat.insert({ messageId: id, senderId: sender, senderName, time, text, replyTo: null, trigger: false, rawJson: '{}' });
  const publish = (changes: MemoryChange[]) => {
    const job = store.request('manual', `pub:${Math.random()}`)!;
    store.claim();
    const batch = store.batch(job.id)!;
    store.publish(job.id, batch.throughSeq, changes);
  };
  return { chat, store, incoming, publish, close() { store.close(); chat.close(); rmSync(dir, { recursive: true, force: true }); } };
}

test('cleanRecallQuery strips protocol wrappers and length-normalized relevance favors focused facts', () => {
  assert.equal(cleanRecallQuery('[@10000001] [引用 999] 看下装机配置降价了吗 [图片]'), '看下装机配置降价了吗');
  assert.equal(cleanRecallQuery('[图片]'), '');
  assert.equal(cleanRecallQuery('[JSON {"ver":"1.0","prompt":"[QQ小程序]新闻"}]'), '');
  assert.ok(estimateMemoryTokens('喜欢无糖咖啡和猫') < 30);

  const focused = memoryRelevance('装机配置降价', 'hardware/pc-build 计划配一台新电脑装机玩大作，希望配置和显卡降价。');
  const bloated = memoryRelevance('装机配置降价', `chat/diary 群聊流水账：${'大家聊了很多天气新闻美食游戏比赛和八卦，'.repeat(30)}顺便提了一句配置降价。`);
  assert.ok(focused > bloated, `focused (${focused}) should outscore bloated (${bloated})`);
});

test('hybrid recall prioritizes semantic hits, injects compact core profiles, and never starves on UTF-8 byte cap', async () => {
  const f = fixture();
  try {
    const baseTime = Math.floor(Date.now() / 1000) - 3600;
    f.incoming('m1', '我平时做后端开发，叫我小A就行', '2001', 'Alice', baseTime);
    f.incoming('m2', '我想配一台新电脑玩3A大作，希望显卡快点降价', '2001', 'Alice', baseTime + 10);
    f.incoming('m3', '今天大家聊比赛聊新闻聊吃的', '2001', 'Alice', baseTime + 20);
    f.publish([
      { operation: 'upsert', scope: 'person', subjectUserId: '2001', kind: 'fact', tier: 'core', topic: 'profile/role', content: '后端开发工程师，群友常称「小A」。', sources: [{ sourceId: 'in:m1', quote: '我平时做后端开发，叫我小A就行' }] },
      { operation: 'upsert', scope: 'person', subjectUserId: '2001', kind: 'preference', tier: 'detail', topic: 'hardware/new-pc-plan', content: '打算配一台新电脑玩 3A 大作，关注显卡等硬件降价。', sources: [{ sourceId: 'in:m2', quote: '我想配一台新电脑玩3A大作，希望显卡快点降价' }] },
      { operation: 'upsert', scope: 'conversation', subjectUserId: null, kind: 'event', tier: 'detail', topic: 'chat/noisy-summary', content: '今天群聊提到了比赛、新闻、美食，大家讨论了很多日常话题，顺口说了一句装机配置降价。' + '补充闲聊背景。'.repeat(40), sources: [{ sourceId: 'in:m3', quote: '今天大家聊比赛聊新闻聊吃的' }] },
    ]);
    const targetPlan = f.store.search({ query: '3A' })[0]!;
    assert.equal(targetPlan.topic, 'hardware/new-pc-plan');

    const batch: PendingBatch = {
      throughSeq: 10,
      replyAllowed: true,
      replies: null,
      nextReplyIndex: 0,
      messages: [{ seq: 10, messageId: 'q1', senderId: '2001', senderName: 'Alice', time: baseTime + 500, text: '[@999999] 看下装机的各个配置最近是降价还是升价', replyTo: null, trigger: true, rawJson: '{}' }],
    };
    const result = await buildMemoryRecall({
      memoryStore: f.store,
      recallTokens: 3000,
      embeddings: { searchScored: async () => [{ item: targetPlan, score: 0.72 }] },
    }, batch);

    assert.ok(result.bundle);
    assert.equal(result.bundle.coreProfiles.length, 1);
    assert.equal(result.bundle.coreProfiles[0]!.topic, 'profile/role');
    assert.ok(!('sources' in result.bundle.coreProfiles[0]!));
    assert.ok(!('id' in result.bundle.coreProfiles[0]!));
    assert.equal(result.bundle.items[0]!.topic, 'hardware/new-pc-plan', 'semantic match must rank first and never be starved');
    assert.ok(result.stats.estimatedTokens < 800);
  } finally { f.close(); }
});

test('token-based budget fits 8 compact Chinese detail memories whose raw UTF-8 JSON exceeds 3000 bytes', async () => {
  const f = fixture();
  try {
    const baseTime = Math.floor(Date.now() / 1000) - 3600;
    const changes: MemoryChange[] = [];
    for (let i = 1; i <= 8; i++) {
      const quote = `我喜欢咖啡豆产区编号${i}的风味和手冲方式`;
      f.incoming(`c${i}`, quote, '2001', 'Alice', baseTime + i);
      changes.push({
        operation: 'upsert', scope: 'person', subjectUserId: '2001', kind: 'preference', tier: 'detail',
        topic: `coffee/origin-${i}`,
        content: `偏好咖啡豆产区编号${i}，平时习惯手冲，喜欢浅烘果酸风味和清爽余韵。`,
        sources: [{ sourceId: `in:c${i}`, quote }],
      });
    }
    f.publish(changes);
    const batch: PendingBatch = {
      throughSeq: 20, replyAllowed: true, replies: null, nextReplyIndex: 0,
      messages: [{ seq: 20, messageId: 'q', senderId: '2001', senderName: 'Alice', time: baseTime + 500, text: '手冲咖啡豆产区推荐', replyTo: null, trigger: true, rawJson: '{}' }],
    };
    const result = await buildMemoryRecall({ memoryStore: f.store, recallTokens: 3000 }, batch);
    assert.ok(result.bundle);
    assert.equal(result.bundle.items.length, 8, 'all 8 compact memories should fit comfortably within 3000 tokens');
    assert.ok(result.stats.estimatedTokens < 2000);
  } finally { f.close(); }
});

test('standalone image trigger skips noisy detail recall while keeping speaker core profile', async () => {
  const f = fixture();
  try {
    f.incoming('m1', '我不吃香菜', '2001', 'Alice');
    f.incoming('m2', '发了一堆图片合集', '2001', 'Alice');
    f.publish([
      { operation: 'upsert', scope: 'person', subjectUserId: '2001', kind: 'preference', tier: 'core', topic: 'diet/cilantro', content: '不吃香菜。', sources: [{ sourceId: 'in:m1', quote: '我不吃香菜' }] },
      { operation: 'upsert', scope: 'conversation', subjectUserId: null, kind: 'event', tier: 'detail', topic: 'chat/images', content: '群里发过很多图片。', sources: [{ sourceId: 'in:m2', quote: '发了一堆图片合集' }] },
    ]);
    const batch: PendingBatch = {
      throughSeq: 10, replyAllowed: true, replies: null, nextReplyIndex: 0,
      messages: [{ seq: 10, messageId: 'img', senderId: '2001', senderName: 'Alice', time: Math.floor(Date.now() / 1000), text: '[图片]', replyTo: null, trigger: true, rawJson: '{}' }],
    };
    const result = await buildMemoryRecall({ memoryStore: f.store, recallTokens: 3000 }, batch);
    assert.ok(result.bundle);
    assert.equal(result.bundle.coreProfiles.length, 1);
    assert.equal(result.bundle.items.length, 0, 'standalone [图片] must not trigger keyword recall on "图片"');
  } finally { f.close(); }
});

test('mentioning another participant by alias or @mention brings their core and detail memories into recall', async () => {
  const f = fixture();
  try {
    f.incoming('m1', '大家叫我小陈，我是法务', '2002', 'Bob');
    f.incoming('m2', '我打算装新机玩赛车游戏', '2002', 'Bob');
    f.publish([
      { operation: 'upsert', scope: 'person', subjectUserId: '2002', kind: 'fact', tier: 'core', topic: 'profile/nicknames', content: '群友常称「小陈」，职业是法务。', sources: [{ sourceId: 'in:m1', quote: '大家叫我小陈，我是法务' }] },
      { operation: 'upsert', scope: 'person', subjectUserId: '2002', kind: 'preference', tier: 'detail', topic: 'hardware/racing-pc', content: '打算配新电脑玩赛车游戏。', sources: [{ sourceId: 'in:m2', quote: '我打算装新机玩赛车游戏' }] },
    ]);
    const batch: PendingBatch = {
      throughSeq: 10, replyAllowed: true, replies: null, nextReplyIndex: 0,
      messages: [{ seq: 10, messageId: 'ask', senderId: '2001', senderName: 'Alice', time: Math.floor(Date.now() / 1000), text: '小陈的新电脑赛车游戏装好了吗', replyTo: null, trigger: true, rawJson: '{}' }],
    };
    const result = await buildMemoryRecall({ memoryStore: f.store, recallTokens: 3000 }, batch);
    assert.ok(result.bundle);
    assert.ok(result.bundle.coreProfiles.some(item => item.subjectUserId === '2002' && item.topic === 'profile/nicknames'));
    assert.ok(result.bundle.items.some(item => item.subjectUserId === '2002' && item.topic === 'hardware/racing-pc'));
  } finally { f.close(); }
});

test('short follow-up borrows context from preceding batch messages and suppresses recent active-context events', async () => {
  const f = fixture();
  try {
    const nowSec = Math.floor(Date.now() / 1000);
    f.incoming('old1', '我显卡准备换4090', '2001', 'Alice', nowSec - 86400);
    f.incoming('recent1', '刚才我去楼下买了杯奶茶', '2001', 'Alice', nowSec - 60);
    f.publish([
      { operation: 'upsert', scope: 'person', subjectUserId: '2001', kind: 'preference', tier: 'detail', topic: 'hardware/gpu-upgrade', content: '准备把显卡升级成 RTX 4090。', sources: [{ sourceId: 'in:old1', quote: '我显卡准备换4090' }] },
      { operation: 'upsert', scope: 'person', subjectUserId: '2001', kind: 'event', tier: 'detail', topic: 'life/milk-tea', content: '刚才下楼买了杯奶茶。', sources: [{ sourceId: 'in:recent1', quote: '刚才我去楼下买了杯奶茶' }] },
    ]);
    // Mark recent1 as already committed in the active Pi session.
    f.store.db.prepare('INSERT INTO chat_context_versions(message_id,session,revision,entry_id) VALUES(?,?,1,?)').run('in:recent1', '/session.jsonl', 'e1');

    const batch: PendingBatch = {
      throughSeq: 12, replyAllowed: true, replies: null, nextReplyIndex: 0,
      messages: [
        { seq: 11, messageId: 'ctx1', senderId: '2001', senderName: 'Alice', time: nowSec - 10, text: '4090显卡和奶茶怎么选', replyTo: null, trigger: false, rawJson: '{}' },
        { seq: 12, messageId: 'short1', senderId: '2001', senderName: 'Alice', time: nowSec, text: '你觉得呢', replyTo: null, trigger: true, rawJson: '{}' },
      ],
    };
    const result = await buildMemoryRecall({
      memoryStore: f.store,
      recallTokens: 3000,
      sessionId: () => '/session.jsonl',
    }, batch);
    assert.ok(result.bundle);
    assert.ok(result.bundle.items.some(item => item.topic === 'hardware/gpu-upgrade'), 'short follow-up should recall using batch context');
    assert.ok(!result.bundle.items.some(item => item.topic === 'life/milk-tea'), 'event already in recent active context should be suppressed');
  } finally { f.close(); }
});
