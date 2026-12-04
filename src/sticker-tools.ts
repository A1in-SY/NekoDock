export interface StickerCollectionRequest {
  sourceMessageId: string; targetMessageId: string; name: string; description: string; tags: string[];
}
export function validateStickerCollection(value: unknown): StickerCollectionRequest {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('Provide a source human message and the quoted sticker message.');
  const request = value as Record<string, unknown>;
  if (Object.keys(request).some(key => !['sourceMessageId','targetMessageId','name','description','tags'].includes(key))
    || ['sourceMessageId','targetMessageId'].some(key => typeof request[key] !== 'string' || !request[key] || (request[key] as string).length > 200)
    || typeof request.name !== 'string' || !request.name.trim() || request.name.length > 64
    || typeof request.description !== 'string' || request.description.length > 500
    || !Array.isArray(request.tags) || request.tags.length > 12 || request.tags.some(tag => typeof tag !== 'string' || !tag.trim() || tag.trim().length > 32))
    throw new Error('Invalid sticker collection arguments: name <= 64, description <= 500 and at most 12 tags (each <= 32 characters).');
  return request as unknown as StickerCollectionRequest;
}
