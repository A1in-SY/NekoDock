import { PluginExecutionError } from '../../plugin-system/contracts.js';
import { normalizeXiaohongshuResource, type XiaohongshuResource } from './recognize.js';

export interface XiaohongshuVideoCandidate {
  url: string;
  codec?: 'h264' | 'h265' | 'av1';
  width?: number;
  height?: number;
  sizeBytes?: number;
}

export interface XiaohongshuNote {
  id: string;
  kind: 'image' | 'video';
  url: string;
  title: string;
  description?: string;
  author?: string;
  authorId?: string;
  avatar?: string;
  images: Array<string | undefined>;
  videoCandidates: XiaohongshuVideoCandidate[];
  durationSeconds?: number;
  publishedAt?: number;
}

const DESKTOP_UA = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';
const MOBILE_UA = 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_2 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.2 Mobile/15E148 Safari/604.1';
const ORIGIN = 'https://www.xiaohongshu.com';
const REDIRECTS = new Set([301, 302, 303, 307, 308]);
const MAX_REQUESTS = 5;
const MAX_HTML_BYTES = 4 * 1024 * 1024;
const MAX_SHORT_BYTES = 64 * 1024;
const MAX_IMAGES = 32;

function fail(code: string, retryable = false): never {
  throw new PluginExecutionError(`XIAOHONGSHU_${code}`, retryable);
}

function record(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {};
}

function string(value: unknown, max: number): string | undefined {
  return typeof value === 'string' ? value.trim().slice(0, max) || undefined : undefined;
}

function positiveInteger(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0 ? value : undefined;
}

export function xiaohongshuMediaUrl(value: unknown): string | undefined {
  if (typeof value !== 'string' || value.length > 8192 || !/^(?:https?:)?\/\//iu.test(value)) return;
  try {
    const url = new URL(value, ORIGIN);
    if (url.username || url.password || url.port || !/(?:^|\.)(?:xhscdn\.com|xhscdn\.net)$/u.test(url.hostname)
      && !['rcdn.xiaohongshu.com', 'picasso-static.xiaohongshu.com'].includes(url.hostname)) return;
    url.protocol = 'https:';
    url.hash = '';
    return url.href;
  } catch { return; }
}

function decodeHtml(value: string): string {
  const entities: Record<string, string> = { amp: '&', quot: '"', apos: "'", lt: '<', gt: '>' };
  return value.replace(/&(#(?:x[\da-f]{1,6}|\d{1,7})|amp|quot|apos|lt|gt);/giu, (match, entity: string) => {
    if (!entity.startsWith('#')) return entities[entity.toLowerCase()] ?? match;
    const hex = entity[1]?.toLowerCase() === 'x';
    const code = Number.parseInt(entity.slice(hex ? 2 : 1), hex ? 16 : 10);
    return code > 0 && code <= 0x10ffff && (code < 0xd800 || code > 0xdfff) ? String.fromCodePoint(code) : match;
  });
}

function attributes(tag: string): Map<string, string> {
  const attributes = new Map<string, string>();
  for (const item of tag.matchAll(/([^\s=<>"']+)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s<>"']+))/gu)) {
    attributes.set(item[1]!.toLowerCase(), decodeHtml(item[2] ?? item[3] ?? item[4] ?? ''));
  }
  return attributes;
}

function openGraph(html: string): Map<string, string> {
  const values = new Map<string, string>();
  for (const [, raw] of html.matchAll(/<meta\b((?:[^>"']|"[^"]*"|'[^']*')*)>/giu)) {
    const tag = attributes(raw!);
    const key = tag.get('property') ?? tag.get('name'), content = tag.get('content');
    if (key?.startsWith('og:') && content && !values.has(key)) values.set(key, content);
  }
  return values;
}

function noteState(html: string): Record<string, unknown> {
  const state = /<script\b[^>]*>\s*window\.__INITIAL_STATE__\s*=\s*(?=\{)/iu.exec(html);
  if (!state) return {};
  const start = state.index + state[0].length;
  let depth = 0, quoted = false, escaped = false;
  for (let index = start; index < html.length; index++) {
    const char = html[index];
    if (quoted) {
      if (escaped) escaped = false;
      else if (char === '\\') escaped = true;
      else if (char === '"') quoted = false;
    } else if (char === '"') quoted = true;
    else if (char === '{') depth++;
    else if (char === '}' && --depth === 0) {
      const raw = html.slice(start, index + 1);
      // The platform serializes unset fields with JavaScript's undefined literal.
      const json = raw.replace(/"(?:[^"\\]|\\[\s\S])*"|\bundefined\b/gu, part => part === 'undefined' ? 'null' : part);
      try { return record(JSON.parse(json)); } catch { return {}; }
    }
  }
  return {};
}

function imageUrl(value: unknown): string | undefined {
  const image = record(value);
  const direct = xiaohongshuMediaUrl(value) ?? xiaohongshuMediaUrl(image.urlDefault) ?? xiaohongshuMediaUrl(image.url);
  if (direct) return direct;
  const variants = Array.isArray(image.infoList) ? image.infoList.slice(0, 12).map(record) : [];
  return xiaohongshuMediaUrl(variants.find(item => item.imageScene === 'WB_DFT')?.url)
    ?? variants.map(item => xiaohongshuMediaUrl(item.url)).find(Boolean) ?? xiaohongshuMediaUrl(image.urlPre);
}

function videoInfo(video: Record<string, unknown>, meta: Map<string, string>): { videoCandidates: XiaohongshuVideoCandidate[]; durationSeconds?: number } {
  const stream = record(record(video.media).stream);
  const candidates = new Map<string, XiaohongshuVideoCandidate>();
  let durationMs: number | undefined;
  for (const codec of ['h264', 'h265', 'av1'] as const) {
    const formats = stream[codec];
    if (!Array.isArray(formats)) continue;
    for (const entry of formats.slice(0, 12)) {
      const format = record(entry);
      const container = string(format.format, 40);
      if (container && container.toLowerCase() !== 'mp4') continue;
      const width = positiveInteger(format.width), height = positiveInteger(format.height), sizeBytes = positiveInteger(format.size);
      const duration = positiveInteger(format.duration);
      if (duration) durationMs = Math.max(durationMs ?? 0, duration);
      const backups = Array.isArray(format.backupUrls) ? format.backupUrls.slice(0, 3) : [];
      for (const raw of [format.masterUrl, ...backups]) {
        const url = xiaohongshuMediaUrl(raw);
        if (url && !candidates.has(url)) candidates.set(url, { url, codec, width, height, sizeBytes });
      }
    }
  }
  const preview = xiaohongshuMediaUrl(meta.get('og:video:secure_url')) ?? xiaohongshuMediaUrl(meta.get('og:video'));
  if (preview && !candidates.has(preview)) candidates.set(preview, { url: preview });
  return { videoCandidates: [...candidates.values()], durationSeconds: durationMs ? durationMs / 1000 : undefined };
}

export function parseXiaohongshuNote(html: string, resource: XiaohongshuResource): XiaohongshuNote {
  if (resource.kind !== 'note') return fail('INVALID_URL');
  const { noteId } = resource;
  const state = noteState(html);
  const desktopNote = record(record(record(record(state.note).noteDetailMap)[noteId]).note);
  const mobileData = record(record(state.noteData).data);
  const mobileNote = record(mobileData.noteData);
  const mobileId = string(mobileNote.noteId ?? mobileNote.id, 100);
  if (!desktopNote.type && mobileNote.type && mobileId?.toLowerCase() !== noteId) return fail('RESPONSE_INVALID');
  const raw = desktopNote.type ? desktopNote : mobileNote;
  const rawId = string(raw.noteId ?? raw.id, 100);
  if (rawId && rawId.toLowerCase() !== noteId) return fail('RESPONSE_INVALID');
  const meta = openGraph(html);
  const previewNote = normalizeXiaohongshuResource(meta.get('og:url') ?? '');
  const matchingPreview = previewNote?.kind === 'note' && previewNote.noteId === noteId;
  const video = record(raw.video);
  const scopedMeta = raw.type || matchingPreview ? meta : new Map<string, string>();
  const media = videoInfo(video, scopedMeta);
  const kind = raw.type === 'video' || !raw.type && matchingPreview && media.videoCandidates.length ? 'video'
    : raw.type === 'normal' ? 'image' : undefined;
  if (!kind) return fail('RESPONSE_INVALID');
  const user = record(raw.user);
  const noteDescription = string(raw.desc, 12001), noteTitle = string(raw.title, 500);
  const images = Array.isArray(raw.imageList) ? raw.imageList.slice(0, MAX_IMAGES).map(imageUrl) : [];
  const noteCover = imageUrl(raw.cover);
  if (!noteTitle && !noteDescription && !noteCover && !images.some(Boolean) && !media.videoCandidates.length) return fail('RESPONSE_INVALID');
  const cleanDesc = (value: string | undefined) => value?.replace(/#([^#\n]+?)\[话题\]#/gu, '#$1').trim() || undefined;
  const cleanOgTitle = (value: string | undefined) => value?.replace(/\s*[-–—|]\s*小红书\s*$/u, '').trim() || undefined;
  const description = cleanDesc(noteDescription ?? string(scopedMeta.get('og:description'), 12001));
  const title = noteTitle ?? cleanOgTitle(string(scopedMeta.get('og:title'), 500)) ?? string(description, 500)
    ?? (kind === 'video' ? '小红书视频' : '小红书图文');
  const author = string(user.nickname ?? user.nickName, 500);
  const rawUserId = user.userId ?? user.userid ?? user.user_id;
  const authorId = typeof rawUserId === 'string' && /^[\da-f]{24}$/iu.test(rawUserId) ? rawUserId : undefined;
  const avatar = xiaohongshuMediaUrl(user.avatar) ?? xiaohongshuMediaUrl(user.image);
  const timestamp = positiveInteger(raw.time);
  const cover = noteCover ?? xiaohongshuMediaUrl(scopedMeta.get('og:image'));
  if (cover && (images.length === 0 || kind === 'video' && !images[0])) images[0] = cover;
  return {
    id: noteId, kind, url: `${ORIGIN}/explore/${noteId}`, title, description, author, authorId, avatar, images,
    videoCandidates: kind === 'video' ? media.videoCandidates : [], durationSeconds: kind === 'video' ? media.durationSeconds : undefined,
    publishedAt: timestamp ? (timestamp >= 1e12 ? timestamp / 1000 : timestamp) : undefined,
  };
}

async function boundedText(response: Response, limit: number): Promise<string> {
  if (Number(response.headers.get('content-length')) > limit) {
    await response.body?.cancel();
    return fail('RESPONSE_TOO_LARGE');
  }
  if (!response.body) return fail('RESPONSE_INVALID');
  let size = 0;
  const chunks: Buffer[] = [];
  for await (const chunk of response.body) {
    size += chunk.byteLength;
    if (size > limit) return fail('RESPONSE_TOO_LARGE');
    chunks.push(Buffer.from(chunk));
  }
  return Buffer.concat(chunks, size).toString('utf8');
}

async function transfer<T>(signal: AbortSignal, operation: () => Promise<T>): Promise<T> {
  signal.throwIfAborted();
  try { return await operation(); }
  catch (error) {
    signal.throwIfAborted();
    if (error instanceof PluginExecutionError) throw error;
    const details = record(error);
    if (details.name === 'TimeoutError' || details.code === 'NETWORK_TIMEOUT') return fail('TIMEOUT', true);
    return fail('NETWORK_FAILED', true);
  }
}

function noteRedirect(location: string, current: XiaohongshuResource): XiaohongshuResource {
  let url: URL;
  try { url = new URL(location, current.url); } catch { return fail('REDIRECT_REJECTED'); }
  const next = normalizeXiaohongshuResource(url.href);
  if (next && (current.kind === 'short' || next.kind === 'note' && next.id === current.id)) return next;
  if (url.origin === ORIGIN && /^\/(?:login(?:\/|$)|404\/sec_|website-login(?:\/|$))/u.test(url.pathname)) return fail('ACCESS_RESTRICTED');
  if (url.origin === ORIGIN && (url.pathname === '/404' || url.pathname === '/' || url.pathname === '/explore')) return fail('NOT_FOUND');
  return fail('REDIRECT_REJECTED');
}

export async function fetchXiaohongshuNote(resource: XiaohongshuResource, fetcher: typeof fetch, signal: AbortSignal): Promise<XiaohongshuNote> {
  const input = normalizeXiaohongshuResource(resource.url);
  if (!input || input.id !== resource.id || input.kind !== resource.kind) return fail('INVALID_URL');
  let current = input;
  for (let hop = 0; hop < MAX_REQUESTS; hop++) {
    const url = new URL(current.url);
    const mobile = current.kind === 'short' || url.pathname.startsWith('/discovery/item/') || url.hostname === 'm.xiaohongshu.com';
    const response = await transfer(signal, () => fetcher(url, { redirect: 'manual', signal, headers: {
      'user-agent': mobile ? MOBILE_UA : DESKTOP_UA,
      accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8', 'accept-language': 'zh-CN,zh;q=0.9',
    } }));
    if (REDIRECTS.has(response.status)) {
      const location = response.headers.get('location');
      await response.body?.cancel();
      if (!location) return fail('REDIRECT_REJECTED');
      current = noteRedirect(location, current);
      continue;
    }
    if (!response.ok) {
      await response.body?.cancel();
      if (response.status === 404 || response.status === 410) return fail('NOT_FOUND');
      if ([401, 403, 412, 451].includes(response.status)) return fail('ACCESS_RESTRICTED');
      if (response.status === 429) return fail('RATE_LIMITED', true);
      return fail('NETWORK_FAILED', response.status >= 500);
    }
    const bodyLimit = current.kind === 'short' ? MAX_SHORT_BYTES : MAX_HTML_BYTES;
    const html = await transfer(signal, () => boundedText(response, bodyLimit));
    if (current.kind === 'note') return parseXiaohongshuNote(html, current);
    const found = /<a\b([^>]*)>\s*Found\s*<\/a>/iu.exec(html);
    const href = found && attributes(found[1]!).get('href');
    if (!href) return fail('SHORT_LINK_FAILED');
    current = noteRedirect(href, current);
  }
  return fail('REDIRECT_LIMIT');
}

export async function fetchXiaohongshuMedia(url: string, fetcher: typeof fetch, signal: AbortSignal): Promise<Response> {
  let target = xiaohongshuMediaUrl(url);
  for (let hop = 0; hop < MAX_REQUESTS; hop++) {
    if (!target) return fail('MEDIA_URL_REJECTED');
    const mediaUrl = target;
    const response = await transfer(signal, () => fetcher(mediaUrl, { redirect: 'manual', signal, headers: { 'user-agent': DESKTOP_UA, referer: `${ORIGIN}/` } }));
    if (!REDIRECTS.has(response.status)) {
      if (response.ok) return response;
      await response.body?.cancel();
      return fail('MEDIA_UNAVAILABLE', response.status >= 500 || response.status === 429);
    }
    const location = response.headers.get('location');
    await response.body?.cancel();
    if (!location) return fail('MEDIA_URL_REJECTED');
    try { target = xiaohongshuMediaUrl(new URL(location, target).href); }
    catch { return fail('MEDIA_URL_REJECTED'); }
  }
  return fail('REDIRECT_LIMIT');
}
