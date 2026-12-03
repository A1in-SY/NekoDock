import type { StickerRecord } from './sticker-contract.js';

export interface StickerSearch { query?: string; tag?: string; group?: string; limit?: number }
export function searchStickers(stickers: StickerRecord[], request: StickerSearch = {}) {
  if (!request || typeof request !== 'object' || Array.isArray(request)
    || Object.keys(request).some(key => !['query', 'tag', 'group', 'limit'].includes(key))
    || ['query', 'tag', 'group'].some(key => request[key as keyof StickerSearch] !== undefined && typeof request[key as keyof StickerSearch] !== 'string')
    || request.limit !== undefined && (!Number.isSafeInteger(request.limit) || request.limit < 1 || request.limit > 30))
    throw new Error('Provide query, tag, group and a limit between 1 and 30.');
  const terms = request.query?.toLocaleLowerCase().trim().split(/\s+/u).filter(Boolean) ?? [];
  return stickers.filter(sticker => sticker.enabled && (!request.tag || sticker.tags.includes(request.tag)) && (!request.group || sticker.group === request.group))
    .map(sticker => {
      const name = sticker.name.toLocaleLowerCase(), tags = sticker.tags.join(' ').toLocaleLowerCase(), description = sticker.description.toLocaleLowerCase();
      const scores = terms.map(term => name === term ? 20 : name.includes(term) ? 10 : tags.includes(term) ? 6 : description.includes(term) ? 2 : 0);
      return { sticker, score: scores.reduce<number>((a, b) => a + b, 0), matched: !terms.length || scores.every(score => score > 0) };
    }).filter(item => item.matched).sort((a, b) => b.score - a.score || a.sticker.name.localeCompare(b.sticker.name) || a.sticker.stickerId.localeCompare(b.sticker.stickerId))
    .slice(0, request.limit ?? 10).map(({ sticker }) => ({ stickerId: sticker.stickerId, name: sticker.name, description: sticker.description,
      tags: sticker.tags, group: sticker.group, summary: sticker.summary }));
}

export function stickerDirectory(stickers: StickerRecord[]): string {
  if (!stickers.length) return 'The sticker library is empty.';
  if (stickers.length <= 30) return `Available stickers (search_stickers returns stable IDs):\n${JSON.stringify(stickers.map(({ name, tags, description }) => ({ name, tags, description })))}`;
  const tags = new Map<string, number>();
  for (const sticker of stickers) for (const tag of sticker.tags) tags.set(tag, (tags.get(tag) ?? 0) + 1);
  return `Use search_stickers to select a sticker before sending. Groups: ${JSON.stringify([...new Set(stickers.map(sticker => sticker.group).filter(Boolean))])}. Common tags: ${JSON.stringify([...tags].sort((a, b) => b[1] - a[1]).slice(0, 20).map(([tag]) => tag))}.`;
}
