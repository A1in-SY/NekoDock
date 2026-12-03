export const STICKER_LIMITS = { maxFileBytes: 5 * 1024 * 1024, maxZipBytes: 50 * 1024 * 1024, maxZipEntries: 301, maxImportCount: 100, maxEffectiveCount: 200, maxEffectiveBytes: 200 * 1024 * 1024, maxLibraryBytes: 1024 * 1024 * 1024 } as const;
export type StickerMimeType = 'image/png' | 'image/jpeg' | 'image/gif' | 'image/webp';
export interface StickerMedia { sha256: string; mimeType: StickerMimeType; ext: 'png' | 'jpg' | 'gif' | 'webp'; sizeBytes: number; width: number; height: number; isAnimated: boolean }
export interface StickerRecord extends StickerMedia {
  stickerId: string; scope: 'global' | 'instance'; botId?: string; name: string; description: string; tags: string[]; group: string; summary: string;
  enabled: boolean; createdBy: string; createdAt: number; updatedAt: number; revision: number; usedByBots?: string[];
}
export interface WorkerStickerManifest { snapshotHash: string; stickers: StickerRecord[] }
export interface BotStickersView { global: Array<StickerRecord & {bound: boolean}>; instance: StickerRecord[]; sync: {snapshotHash: string; appliedHash: string | null; enabledCount: number; limit: number; synced: boolean; updatedAt: number | null} }
export interface StickerSearch { query?: string; tag?: string; group?: string; limit?: number }
export interface StickerSuggestion { name: string; description: string; tags: string[] }
