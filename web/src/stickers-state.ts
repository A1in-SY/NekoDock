export interface StickerView {
  stickerId: string; scope: 'global' | 'instance'; botId?: string | null;
  name: string; description: string; tags: string[]; group?: string; summary?: string;
  enabled: boolean; sizeBytes: number; width: number; height: number; isAnimated: boolean;
  usedByBots?: string[]; bound?: boolean; revision?: number;
}
export interface StickerLibraryView {
  global: StickerView[]; instance: StickerView[];
  sync: { snapshotHash: string; appliedHash: string | null; enabledCount: number; limit: number; synced: boolean };
}

export function filterStickers(items: StickerView[], query: string, group: string, tag: string): StickerView[] {
  const words = query.trim().toLocaleLowerCase().split(/\s+/u).filter(Boolean);
  return items.filter(item => (!group || item.group === group) && (!tag || item.tags.includes(tag))
    && words.every(word => [item.name, item.description, ...item.tags].join(' ').toLocaleLowerCase().includes(word)));
}

export function stickerTags(value: string): string[] {
  return [...new Set(value.split(/[,，\n]/u).map(tag => tag.trim()).filter(Boolean))];
}

export function stickerUploadName(filename: string): string {
  return filename.replace(/\.[^.]+$/u, '').trim().slice(0, 64) || 'sticker';
}

export function stickerContentUrl(sticker: Pick<StickerView, 'stickerId' | 'scope' | 'botId'>, botId?: string): string {
  const root = sticker.scope === 'global' ? '/api/stickers' : `/api/bots/${encodeURIComponent(sticker.botId || botId || '')}/stickers`;
  return `${root}/${encodeURIComponent(sticker.stickerId)}/content`;
}

export function stickerSyncLabel(view: StickerLibraryView): string {
  return `已启用 ${view.sync.enabledCount} / ${view.sync.limit} 张 · ${view.sync.synced ? 'Worker 已同步' : '等待 Worker 热同步'}`;
}

export interface ReactionBadge { emojiId: string; emoji: string; count: number; selfReacted: boolean }
export function reactionBadges(value: unknown): ReactionBadge[] {
  if (!Array.isArray(value)) return [];
  return value.flatMap(raw => {
    if (!raw || typeof raw !== 'object') return [];
    const item = raw as Record<string, unknown>;
    if (typeof item.emojiId !== 'string' || typeof item.count !== 'number' || !Number.isSafeInteger(item.count) || item.count <= 0) return [];
    return [{ emojiId: item.emojiId, emoji: typeof item.emoji === 'string' && item.emoji ? item.emoji : item.emojiId, count: item.count, selfReacted: item.selfReacted === true }];
  });
}
