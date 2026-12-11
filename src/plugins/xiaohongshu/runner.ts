import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { activity, observePluginRun } from '../../activity.js';
import { createNetworkClient, type NetworkProxyConfig } from '../../network.js';
import {
  PluginExecutionError, type PluginContent, type PluginExecution, type PluginRunnerDefinition, type PluginRunnerJob,
} from '../../plugin-system/contracts.js';
import { DEFAULT_POST_TOTAL_BYTES, type PluginProcessRunner } from '../../plugin-system/shared.js';
import { fetchXiaohongshuMedia, fetchXiaohongshuNote, type XiaohongshuNote } from './api.js';
import { MIB, validateXiaohongshuConfig, type XiaohongshuConfig } from './config.js';
import { noteContent, publicXiaohongshuImageUrl, validateXiaohongshuContent, xiaohongshuContentText } from './content.js';
import { downloadXiaohongshuImage, downloadXiaohongshuVideo } from './media.js';
import { renderXiaohongshuCards } from './presentation.js';
import { normalizeXiaohongshuResource, type XiaohongshuResource } from './recognize.js';

type Prepared = Pick<PluginExecution, 'content' | 'files' | 'outputs'>;

const METADATA_TTL_MS = 2 * 60_000;
const MAX_CACHE_ENTRIES = 64;
const noteCache = new Map<string, { note: XiaohongshuNote; expiresAt: number }>();

function cacheKey(botId: string, proxy: NetworkProxyConfig, resourceId: string): string {
  return createHash('sha256').update(JSON.stringify({ botId, proxy, resourceId })).digest('hex');
}

function getCachedNote(key: string): XiaohongshuNote | undefined {
  const entry = noteCache.get(key);
  if (!entry) return;
  if (entry.expiresAt <= Date.now()) {
    noteCache.delete(key);
    return;
  }
  return entry.note;
}

function setCachedNote(key: string, note: XiaohongshuNote): void {
  const now = Date.now();
  for (const [k, entry] of noteCache) if (entry.expiresAt <= now) noteCache.delete(k);
  while (noteCache.size >= MAX_CACHE_ENTRIES) noteCache.delete(noteCache.keys().next().value!);
  noteCache.set(key, { note, expiresAt: now + METADATA_TTL_MS });
}

export interface XiaohongshuTools {
  fetch?: typeof globalThis.fetch;
  run?: PluginProcessRunner;
  skipCache?: boolean;
}

async function prepareMedia(
  job: PluginRunnerJob,
  source: XiaohongshuResource,
  content: PluginContent,
  config: XiaohongshuConfig,
  workspace: string,
  fetcher: typeof fetch,
  signal: AbortSignal,
  cachedNote?: XiaohongshuNote,
  execute?: PluginProcessRunner,
): Promise<Prepared> {
  const mode = job.presentation?.mode;
  if (content.type === 'video' && mode !== 'card') {
    throw new PluginExecutionError('XIAOHONGSHU_PRESENTATION_INVALID');
  }
  if (content.type === 'post' && mode !== 'original' && mode !== 'card' && mode !== 'none') {
    throw new PluginExecutionError('XIAOHONGSHU_PRESENTATION_INVALID');
  }

  const maxBytes = Math.min(10 * MIB, job.imageMaxBytes ?? Infinity);
  let remaining = DEFAULT_POST_TOTAL_BYTES;
  const files: NonNullable<PluginExecution['files']> = [];

  const images = content.type === 'post'
    ? (content.blocks ?? []).flatMap(block => block.type === 'image' ? [block.image] : [])
    : (content.blocks ?? []).flatMap(block => block.type === 'image' && block.image.role === 'cover' ? [block.image] : []);
  const needNoteFetch = images.length > 0 || (mode === 'card' && Boolean(content.authorAvatar));
  let note = cachedNote;
  if (!note && needNoteFetch) {
    try { note = await fetchXiaohongshuNote(source, fetcher, signal); }
    catch { signal.throwIfAborted(); }
  }
  if (note) {
    const expectedKind = content.type === 'video' ? 'video' : 'image';
    if (note.kind !== expectedKind || `note:${note.id}` !== content.resourceId) {
      throw new PluginExecutionError('XIAOHONGSHU_NOTE_MISMATCH');
    }
  }

  for (const image of images) {
    signal.throwIfAborted();
    delete image.assetId;
    delete image.assetKey;
    const position = content.type === 'post' ? Number(image.id.split(':').at(-1)) : 1;
    const url = note?.images[position - 1];
    try {
      if (!url || publicXiaohongshuImageUrl(url) !== image.url || (content.type === 'post' && position > config.postMaxImages) || remaining <= 0) {
        throw new PluginExecutionError('XIAOHONGSHU_IMAGE_UNAVAILABLE');
      }
      const key = content.type === 'video' ? 'cover' : `source-${position}`;
      const imageSignal = AbortSignal.any([signal, AbortSignal.timeout(15000)]);
      const media = await activity('download', 'image_download', async () => {
        const response = await fetchXiaohongshuMedia(url, fetcher, imageSignal);
        return downloadXiaohongshuImage(response, join(workspace, key), Math.min(maxBytes, remaining), imageSignal);
      }, imageSignal);
      remaining -= media.bytes;
      Object.assign(image, { assetKey: key, status: 'ready', width: media.width, height: media.height, fetchedAt: Date.now() / 1000 });
      delete image.error;
      files.push({ key, path: media.path, type: 'image', role: image.role });
    } catch (error) {
      signal.throwIfAborted();
      image.status = 'failed';
      image.error = error instanceof PluginExecutionError ? error.code : 'XIAOHONGSHU_IMAGE_UNAVAILABLE';
      content.retrieval = { status: 'partial', error: 'XIAOHONGSHU_IMAGES_PARTIAL' };
    }
  }

  if (mode === 'card' && content.authorAvatar) {
    signal.throwIfAborted();
    delete content.authorAvatar.assetId;
    delete content.authorAvatar.assetKey;
    const avatarUrl = note?.avatar ?? content.authorAvatar.url;
    try {
      if (!avatarUrl || publicXiaohongshuImageUrl(avatarUrl) !== content.authorAvatar.url || remaining <= 0) {
        throw new PluginExecutionError('XIAOHONGSHU_IMAGE_UNAVAILABLE');
      }
      const imageSignal = AbortSignal.any([signal, AbortSignal.timeout(15000)]);
      const media = await activity('download', 'image_download', async () => {
        const response = await fetchXiaohongshuMedia(avatarUrl, fetcher, imageSignal);
        return downloadXiaohongshuImage(response, join(workspace, 'avatar'), Math.min(maxBytes, remaining), imageSignal);
      }, imageSignal);
      remaining -= media.bytes;
      Object.assign(content.authorAvatar, { assetKey: 'avatar', status: 'ready', width: media.width, height: media.height, fetchedAt: Date.now() / 1000 });
      delete content.authorAvatar.error;
      files.push({ key: 'avatar', path: media.path, type: 'image', role: 'avatar' });
    } catch {
      signal.throwIfAborted();
      content.authorAvatar.status = 'failed';
      content.authorAvatar.error = 'XIAOHONGSHU_IMAGE_UNAVAILABLE';
    }
  }

  if (mode === 'none') return { content, files };
  const original = (notice = ''): Prepared => ({
    content,
    files,
    outputs: [
      { kind: 'reply', text: notice + xiaohongshuContentText(content) },
      ...(content.type === 'video' ? [] : files.filter(file => file.role === 'content').map(file => ({ kind: 'image' as const, assetKey: file.key, assetRole: file.role }))),
    ],
  });
  if (mode === 'original') return original();

  try {
    const rendered = await renderXiaohongshuCards(content, files, workspace, {
      maxBytes,
      timeoutMs: config.timeoutSeconds * 1000,
      signal,
      run: execute,
    });
    if (rendered.truncated) content.retrieval = { status: 'partial', error: 'XIAOHONGSHU_POST_PAGE_LIMIT' };
    return {
      content,
      files: [...files, ...rendered.files],
      outputs: rendered.files.map(file => ({ kind: 'image', assetKey: file.key, assetRole: file.role })),
    };
  } catch {
    signal.throwIfAborted();
    content.retrieval = { status: 'partial', error: 'XIAOHONGSHU_PRESENTATION_FALLBACK' };
    return original(content.type === 'video' ? '排版图片生成失败，以下为文字信息。\n' : '排版图片生成失败，以下为原始图文。\n');
  }
}

async function downloadVideo(
  note: XiaohongshuNote,
  content: PluginContent,
  config: XiaohongshuConfig,
  path: string,
  fetcher: typeof fetch,
  signal: AbortSignal,
): Promise<void> {
  if (note.kind !== 'video' || content.type !== 'video' || `note:${note.id}` !== content.resourceId) {
    throw new PluginExecutionError('XIAOHONGSHU_NOTE_MISMATCH');
  }
  const { videoMaxDurationSeconds: maxDurationSeconds, videoMaxResolution: maxResolution } = config;
  if ((note.durationSeconds ?? 0) > maxDurationSeconds || (content.durationSeconds ?? 0) > maxDurationSeconds) {
    throw new PluginExecutionError('XIAOHONGSHU_DURATION_LIMIT');
  }
  const maxBytes = config.videoMaxMiB * MIB;
  const shortEdge = (value: { width?: number; height?: number }) => value.width && value.height ? Math.min(value.width, value.height) : 0;
  const candidates = note.videoCandidates
    .filter(item => (!item.codec || item.codec === 'h264') && shortEdge(item) <= maxResolution && (item.sizeBytes ?? 0) <= maxBytes)
    .sort((a, b) => shortEdge(b) - shortEdge(a))
    .slice(0, 12);
  let failure = new PluginExecutionError(candidates.length ? 'XIAOHONGSHU_MEDIA_UNAVAILABLE' : 'XIAOHONGSHU_NO_COMPATIBLE_VIDEO');
  for (const { url } of candidates) {
    signal.throwIfAborted();
    try {
      const response = await fetchXiaohongshuMedia(url, fetcher, signal);
      await downloadXiaohongshuVideo(response, path, { maxBytes, maxDurationSeconds, maxResolution }, signal);
      return;
    } catch (error) {
      signal.throwIfAborted();
      await rm(path, { force: true });
      failure = error instanceof PluginExecutionError ? error : new PluginExecutionError('XIAOHONGSHU_MEDIA_UNAVAILABLE', true);
    }
  }
  throw failure;
}

export async function executeXiaohongshuJob(
  job: PluginRunnerJob,
  root: string,
  signal: AbortSignal,
  fetchOrTools?: typeof globalThis.fetch | XiaohongshuTools,
): Promise<PluginExecution> {
  const tools: XiaohongshuTools = typeof fetchOrTools === 'function' ? { fetch: fetchOrTools, skipCache: true } : (fetchOrTools ?? {});
  const source = normalizeXiaohongshuResource(job.resource.url);
  const config = validateXiaohongshuConfig(job.config);
  const expiresIn = job.expiresAt - Date.now();
  if (!source || source.kind !== job.resource.kind || (job.operation === 'resolve' && source.id !== job.resource.id)) {
    throw new PluginExecutionError('XIAOHONGSHU_INVALID_URL');
  }
  if (!Number.isFinite(expiresIn) || expiresIn <= 0) throw new PluginExecutionError('XIAOHONGSHU_TIMEOUT');
  const deadline = AbortSignal.timeout(Math.min(expiresIn, config.timeoutSeconds * 1000));
  const combined = AbortSignal.any([signal, deadline]);
  combined.throwIfAborted();
  const network = tools.fetch ? undefined : createNetworkClient(job.networkProxy);
  const fetcher = tools.fetch ?? network!.fetch;
  const execute = tools.run ? observePluginRun(tools.run) : undefined;
  let directory: string | undefined;
  const cleanup = async () => { if (directory) await rm(directory, { recursive: true, force: true }); };
  try {
    if (job.operation === 'resolve') {
      const note = await fetchXiaohongshuNote(source, fetcher, combined);
      if (!tools.skipCache) setCachedNote(cacheKey(job.botId, job.networkProxy, `note:${note.id}`), note);
      return { content: noteContent(note, config.postMaxImages), cleanup };
    }
    const content = validateXiaohongshuContent(job.content, source);
    if (job.resource.id !== content.resourceId) throw new PluginExecutionError('XIAOHONGSHU_NOTE_MISMATCH');
    await mkdir(root, { recursive: true, mode: 0o700 });
    directory = await mkdtemp(join(root, 'job-'));
    const cached = tools.skipCache ? undefined : getCachedNote(cacheKey(job.botId, job.networkProxy, content.resourceId));
    if (job.operation === 'prepare') {
      return { ...await prepareMedia(job, source, content, config, directory, fetcher, combined, cached, execute), cleanup };
    }
    const note = cached ?? await fetchXiaohongshuNote(source, fetcher, combined);
    const path = join(directory, 'video.mp4');
    await downloadVideo(note, content, config, path, fetcher, combined);
    return { file: path, cleanup };
  } catch (error) {
    await cleanup();
    if (deadline.aborted && !signal.aborted) throw new PluginExecutionError('XIAOHONGSHU_TIMEOUT', true);
    if (signal.aborted) signal.throwIfAborted();
    if (error instanceof PluginExecutionError) throw error;
    throw new PluginExecutionError('XIAOHONGSHU_OPERATION_FAILED');
  } finally {
    await network?.close();
  }
}

export const runnerDefinition: PluginRunnerDefinition = { execute: executeXiaohongshuJob };
