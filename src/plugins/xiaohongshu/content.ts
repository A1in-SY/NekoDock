import type { PluginContent, PluginContentBlock, PluginContentImage, PluginResource } from '../../plugin-system/contracts.js';
import { formatDuration } from '../../plugin-system/shared.js';
import { xiaohongshuMediaUrl, type XiaohongshuNote } from './api.js';
import { POST_MAX_IMAGES } from './config.js';
import { normalizeXiaohongshuResource } from './recognize.js';

const MAX_BODY_LENGTH = 12000;
const canonicalNote = /^https:\/\/www\.xiaohongshu\.com\/explore\/([0-9a-f]{24})$/u;
const codePattern = /^[A-Z][A-Z0-9_]{0,100}$/u;
const object = (value: unknown): Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {};

export function publicXiaohongshuUrl(value: string): string {
  const url = new URL(value);
  url.search = '';
  url.hash = '';
  return url.href;
}

export function publicXiaohongshuImageUrl(value: unknown): string | undefined {
  const safe = xiaohongshuMediaUrl(value);
  if (!safe) return;
  const url = new URL(publicXiaohongshuUrl(safe));
  if (/^sns-webpic-[a-z0-9-]+\.xhscdn\.com$/u.test(url.hostname)) {
    // The CDN rotates the prefix while the image path after it stays stable.
    url.pathname = url.pathname.replace(/^\/\d{8,14}\/[\da-f]{16,64}(?=\/[^/])/iu, '');
  }
  return url.href;
}

function positiveNumber(value: unknown, max: number): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 && value <= max ? value : undefined;
}

export function noteContent(note: XiaohongshuNote, maxImages: number): PluginContent {
  const resourceId = `note:${note.id}`;
  const type = note.kind === 'video' ? 'video' : 'post';
  const blocks: PluginContentBlock[] = [];
  const description = note.description?.trim();
  const body = description?.slice(0, MAX_BODY_LENGTH);
  let partial = description !== undefined && description.length > MAX_BODY_LENGTH;
  const avatarUrl = publicXiaohongshuImageUrl(note.avatar);

  let coverUrl: string | undefined;
  if (type === 'post') {
    if (body) blocks.push({ type: 'paragraph', text: body });
    partial ||= note.images.length > maxImages;
    for (const [index, candidate] of note.images.slice(0, maxImages).entries()) {
      const url = publicXiaohongshuImageUrl(candidate);
      if (!url) { partial = true; continue; }
      blocks.push({ type: 'image', image: { id: `${resourceId}:image:${index + 1}`, url, role: 'content', status: 'pending' } });
    }
  } else {
    coverUrl = publicXiaohongshuImageUrl(note.images[0]);
    if (coverUrl) {
      blocks.push({ type: 'image', image: { id: `${resourceId}:cover`, url: coverUrl, role: 'cover', status: 'pending' } });
    }
  }

  return {
    type,
    platform: 'xiaohongshu',
    resourceId,
    url: note.url,
    title: note.title.slice(0, 500),
    ...(note.author ? { author: note.author.slice(0, 500) } : {}),
    ...(note.authorId ? { authorId: note.authorId } : {}),
    ...(avatarUrl ? { authorAvatar: { id: `${resourceId}:avatar`, url: avatarUrl, role: 'avatar', status: 'pending' } } : {}),
    ...(note.publishedAt ? { publishedAt: note.publishedAt } : {}),
    observedAt: Date.now() / 1000,
    ...(type === 'post' ? { blocks } : {
      ...(body ? { description: body } : {}),
      ...(coverUrl ? { coverUrl } : {}),
      ...(blocks.length ? { blocks } : {}),
      ...(note.durationSeconds ? { durationSeconds: note.durationSeconds } : {}),
      subtitle: { status: 'absent' as const },
    }),
    retrieval: partial ? { status: 'partial', error: 'XIAOHONGSHU_NOTE_PARTIAL' } : { status: 'ready' },
  };
}

function validatedImage(value: unknown, resourceId: string, expectedRole: 'content' | 'cover' | 'avatar'): PluginContentImage {
  const raw = object(value);
  const url = publicXiaohongshuImageUrl(raw.url);
  if (!url || raw.role !== expectedRole || typeof raw.id !== 'string') {
    throw new Error('小红书配图资料无效');
  }
  if (expectedRole === 'content') {
    if (!raw.id.startsWith(`${resourceId}:image:`)) throw new Error('小红书配图资料无效');
    const index = raw.id.slice(`${resourceId}:image:`.length);
    if (!/^(?:[1-9]|1[0-5])$/u.test(index)) throw new Error('小红书配图顺序无效');
  } else if (raw.id !== `${resourceId}:${expectedRole}`) {
    throw new Error('小红书图片标识无效');
  }
  const image: PluginContentImage = { id: raw.id, url, role: expectedRole };
  if (raw.status === 'pending' || raw.status === 'failed' || raw.status === 'ready') image.status = raw.status;
  for (const key of ['width', 'height'] as const) {
    const num = positiveNumber(raw[key], 100000);
    if (num !== undefined && Number.isSafeInteger(num)) image[key] = num;
  }
  for (const key of ['assetId', 'assetKey'] as const) {
    if (typeof raw[key] === 'string' && /^[A-Za-z0-9_.:-]{1,200}$/u.test(raw[key])) image[key] = raw[key];
  }
  if (typeof raw.error === 'string' && codePattern.test(raw.error)) image.error = raw.error;
  const fetchedAt = positiveNumber(raw.fetchedAt, 8.64e12);
  if (fetchedAt !== undefined) image.fetchedAt = fetchedAt;
  return image;
}

export function validateXiaohongshuContent(value: unknown, resource: PluginResource): PluginContent {
  const raw = object(value);
  const source = normalizeXiaohongshuResource(resource.url);
  const id = typeof raw.url === 'string' ? canonicalNote.exec(raw.url)?.[1] : undefined;
  const resourceId = `note:${id}`;
  if (
    !source || !id || (source.kind === 'note' && source.id !== resourceId) || raw.resourceId !== resourceId
    || raw.platform !== 'xiaohongshu' || (raw.type !== 'post' && raw.type !== 'video') || typeof raw.title !== 'string' || !raw.title.trim()
  ) {
    throw new Error('小红书笔记资料无效');
  }
  const content: PluginContent = {
    type: raw.type,
    platform: 'xiaohongshu',
    resourceId,
    url: String(raw.url),
    title: raw.title.slice(0, 500),
    retrieval: { status: 'ready' },
  };
  if (typeof raw.author === 'string' && raw.author.trim()) content.author = raw.author.slice(0, 500);
  if (typeof raw.authorId === 'string' && /^[\da-f]{24}$/iu.test(raw.authorId)) content.authorId = raw.authorId;
  if (raw.authorAvatar !== undefined) content.authorAvatar = validatedImage(raw.authorAvatar, resourceId, 'avatar');
  for (const key of ['publishedAt', 'observedAt'] as const) {
    const timestamp = positiveNumber(raw[key], 8.64e12);
    if (timestamp !== undefined) content[key] = timestamp;
  }
  const retrieval = object(raw.retrieval);
  if (retrieval.status === 'partial' || retrieval.status === 'failed') {
    content.retrieval = {
      status: retrieval.status,
      ...(typeof retrieval.error === 'string' && codePattern.test(retrieval.error) ? { error: retrieval.error } : {}),
    };
  }
  if (raw.type === 'video') {
    if (typeof raw.description === 'string' && raw.description.trim()) content.description = raw.description.slice(0, MAX_BODY_LENGTH);
    const coverUrl = publicXiaohongshuImageUrl(raw.coverUrl);
    if (coverUrl) content.coverUrl = coverUrl;
    const duration = positiveNumber(raw.durationSeconds, Number.MAX_SAFE_INTEGER);
    if (duration !== undefined) content.durationSeconds = duration;
    if (Array.isArray(raw.blocks)) {
      const covers = raw.blocks.slice(0, 2).flatMap(item => {
        const block = object(item);
        return block.type === 'image' ? [{ type: 'image' as const, image: validatedImage(block.image, resourceId, 'cover') }] : [];
      }).slice(0, 1);
      if (covers.length) content.blocks = covers;
    }
    content.subtitle = { status: 'absent' };
  } else {
    const blocks = raw.blocks ?? [];
    if (!Array.isArray(blocks) || blocks.length > POST_MAX_IMAGES + 1) throw new Error('小红书图文资料无效');
    let remaining = MAX_BODY_LENGTH;
    const images = new Set<string>();
    content.blocks = blocks.map(item => {
      const block = object(item);
      if (block.type === 'paragraph' && typeof block.text === 'string' && block.text.length <= remaining) {
        remaining -= block.text.length;
        return { type: 'paragraph', text: block.text };
      }
      if (block.type !== 'image') throw new Error('小红书图文内容无效');
      const image = validatedImage(block.image, resourceId, 'content');
      if (images.has(image.id) || images.size >= POST_MAX_IMAGES) throw new Error('小红书图文配图重复或超出上限');
      images.add(image.id);
      return { type: 'image', image };
    });
  }
  return content;
}

export function xiaohongshuContentText(content: PluginContent): string {
  const body = (content.type === 'post'
    ? content.blocks?.flatMap(block => block.type === 'paragraph' ? [block.text] : []).join('\n')
    : content.description)?.trim();
  const title = content.title.trim();
  const sameBody = Boolean(body && body === title);
  return [
    title,
    content.author && `作者：${content.author}`,
    content.durationSeconds && `时长：${formatDuration(content.durationSeconds)}`,
    sameBody ? undefined : body,
    content.type === 'video' && '未取得可用字幕。',
    content.retrieval.status === 'partial' && '部分资料或配图未能取得，完整内容请查看原文。',
    content.url,
  ].filter(Boolean).join('\n');
}
