import test from 'node:test';
import assert from 'node:assert/strict';
import { filterStickers, reactionBadges, stickerContentUrl, stickerSyncLabel, stickerTags, stickerUploadName } from '../src/stickers-state.ts';
import type { StickerLibraryView, StickerView } from '../src/stickers-state.ts';

const cat: StickerView = { stickerId: 'stable-cat', scope: 'global', name: '摸鱼猫', description: '橘猫震惊，适合吐槽', tags: ['猫', '震惊'], group: '猫猫', enabled: true, sizeBytes: 100, width: 1, height: 1, isAnimated: true };
const dog: StickerView = { ...cat, stickerId: 'dog', name: 'dog-laugh', description: 'laughing dog', tags: ['笑'], group: '日常' };

test('library filters combine keywords, tags and groups without losing animation metadata', () => {
  assert.deepEqual(filterStickers([cat, dog], '橘猫 震惊', '猫猫', '震惊'), [cat]);
  assert.deepEqual(filterStickers([cat, dog], 'DOG', '', ''), [dog]);
  assert.deepEqual(filterStickers([cat, dog], '', '猫猫', '笑'), []);
  assert.equal(filterStickers([cat], '', '', '')[0]!.isAnimated, true);
  assert.deepEqual(stickerTags('猫，震惊,猫\n可爱'), ['猫', '震惊', '可爱']);
  assert.equal(stickerUploadName('摸鱼猫.GIF'), '摸鱼猫');
  assert.equal(stickerUploadName('x'.repeat(80) + '.webp').length, 64);
});

test('content routes respect scope and stable identifiers', () => {
  assert.equal(stickerContentUrl(cat), '/api/stickers/stable-cat/content');
  assert.equal(stickerContentUrl({ stickerId: 'a/b', scope: 'instance', botId: 'synthetic bot' }), '/api/bots/synthetic%20bot/stickers/a%2Fb/content');
  const view: StickerLibraryView = { global: [], instance: [], sync: { snapshotHash: 'new', appliedHash: 'old', enabledCount: 3, limit: 200, synced: false } };
  assert.equal(stickerSyncLabel(view), '已启用 3 / 200 张 · 等待 Worker 热同步');
  assert.match(stickerSyncLabel({ ...view, sync: { ...view.sync, synced: true } }), /Worker 已同步/u);
});

test('reaction badge projection retains self highlights and rejects malformed counts', () => {
  assert.deepEqual(reactionBadges([{ emojiId: '76', emoji: '👍', count: 2, selfReacted: true }, { emojiId: '66', count: 0 }, { emojiId: 'bad', count: NaN }, null]), [{ emojiId: '76', emoji: '👍', count: 2, selfReacted: true }]);
  assert.deepEqual(reactionBadges([{ emojiId: '307', count: 1 }]), [{ emojiId: '307', emoji: '307', count: 1, selfReacted: false }]);
});
