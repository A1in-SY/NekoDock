import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { activity } from '../../activity.js';
import { createNetworkClient } from '../../network.js';
import {
  PluginExecutionError, type PluginContent, type PluginExecution, type PluginRunnerDefinition, type PluginRunnerJob,
} from '../../plugin-system/contracts.js';
import { fetchXiaohongshuMedia, fetchXiaohongshuNote, type XiaohongshuNote } from './api.js';
import { MIB, validateXiaohongshuConfig, type XiaohongshuConfig } from './config.js';
import { noteContent, publicXiaohongshuImageUrl, validateXiaohongshuContent, xiaohongshuContentText } from './content.js';
import { downloadXiaohongshuImage, downloadXiaohongshuVideo } from './media.js';
import { renderPostCards } from './presentation.js';
import { normalizeXiaohongshuResource, type XiaohongshuResource } from './recognize.js';

type Prepared = Pick<PluginExecution, 'content' | 'files' | 'outputs'>;
const POST_MAX_TOTAL_BYTES = 32 * MIB;

async function preparePost(
  job: PluginRunnerJob, source: XiaohongshuResource, content: PluginContent, config: XiaohongshuConfig,
  workspace: string, fetcher: typeof fetch, signal: AbortSignal,
): Promise<Prepared> {
  const mode = job.presentation?.mode;
  if (content.type !== 'post' || (mode !== 'original' && mode !== 'card' && mode !== 'none')) {
    throw new PluginExecutionError('XIAOHONGSHU_PRESENTATION_INVALID');
  }
  const images = (content.blocks ?? []).flatMap(block => block.type === 'image' ? [block.image] : []);
  const maxBytes = Math.min(config.postMaxImageMiB * MIB, job.imageMaxBytes ?? Infinity);
  const cacheLimit = config.cacheMaxMiB * MIB;
  const sourceLimit = Math.min(POST_MAX_TOTAL_BYTES, cacheLimit);
  let remaining = sourceLimit;
  const files: NonNullable<PluginExecution['files']> = [];
  let note: XiaohongshuNote | undefined;
  if (images.length) {
    // The public enrichment omits the share token and CDN query parameters.
    try { note = await fetchXiaohongshuNote(source, fetcher, signal); }
    catch { signal.throwIfAborted(); }
    if (note && (note.kind !== 'image' || `note:${note.id}` !== content.resourceId)) {
      throw new PluginExecutionError('XIAOHONGSHU_NOTE_MISMATCH');
    }
  }
  for (const image of images) {
    signal.throwIfAborted();
    delete image.assetId;
    const position = Number(image.id.split(':').at(-1));
    const url = note?.images[position - 1];
    try {
      if (!url || publicXiaohongshuImageUrl(url) !== image.url || position > config.postMaxImages || remaining <= 0) {
        throw new PluginExecutionError('XIAOHONGSHU_IMAGE_UNAVAILABLE');
      }
      const key = `source-${position}`;
      const imageSignal = AbortSignal.any([signal, AbortSignal.timeout(15000)]);
      const media = await activity('download', 'image_download', async () => {
        const response = await fetchXiaohongshuMedia(url, fetcher, imageSignal);
        return downloadXiaohongshuImage(response, join(workspace, key), Math.min(maxBytes, remaining), imageSignal);
      }, imageSignal);
      remaining -= media.bytes;
      Object.assign(image, { assetKey: key, status: 'ready', width: media.width, height: media.height, fetchedAt: Date.now() / 1000 });
      delete image.error;
      files.push({ key, path: media.path, type: 'image', role: 'content' });
    } catch (error) {
      signal.throwIfAborted();
      image.status = 'failed';
      image.error = error instanceof PluginExecutionError ? error.code : 'XIAOHONGSHU_IMAGE_UNAVAILABLE';
      content.retrieval = { status: 'partial', error: 'XIAOHONGSHU_IMAGES_PARTIAL' };
    }
  }
  if (mode === 'none') return { content, files };
  const original = (notice = ''): Prepared => ({
    content, files,
    outputs: [
      { kind: 'reply', text: notice + xiaohongshuContentText(content) },
      ...files.map(file => ({ kind: 'image' as const, assetKey: file.key, assetRole: file.role })),
    ],
  });
  if (mode === 'original') return original();
  try {
    const cards = await renderPostCards(content, files, workspace, maxBytes, cacheLimit - sourceLimit + remaining, signal);
    return {
      content, files: [...files, ...cards],
      outputs: cards.map(file => ({ kind: 'image', assetKey: file.key, assetRole: file.role })),
    };
  } catch {
    signal.throwIfAborted();
    return original('排版图片生成失败，以下为原始图文。\n');
  }
}

async function downloadVideo(
  note: XiaohongshuNote, content: PluginContent, config: XiaohongshuConfig, path: string, fetcher: typeof fetch, signal: AbortSignal,
): Promise<void> {
  if (note.kind !== 'video' || content.type !== 'video' || `note:${note.id}` !== content.resourceId) {
    throw new PluginExecutionError('XIAOHONGSHU_NOTE_MISMATCH');
  }
  const { videoMaxDurationSeconds: maxDurationSeconds, videoMaxResolution: maxResolution } = config;
  if ((note.durationSeconds ?? 0) > maxDurationSeconds || (content.durationSeconds ?? 0) > maxDurationSeconds) {
    throw new PluginExecutionError('XIAOHONGSHU_DURATION_LIMIT');
  }
  const maxBytes = Math.min(config.videoMaxMiB, config.cacheMaxMiB) * MIB;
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
  job: PluginRunnerJob, root: string, signal: AbortSignal, fetch?: typeof globalThis.fetch,
): Promise<PluginExecution> {
  const source = normalizeXiaohongshuResource(job.resource.url), config = validateXiaohongshuConfig(job.config);
  const expiresIn = job.expiresAt - Date.now();
  if (!source || source.kind !== job.resource.kind || job.operation === 'resolve' && source.id !== job.resource.id) {
    throw new PluginExecutionError('XIAOHONGSHU_INVALID_URL');
  }
  if (!Number.isFinite(expiresIn) || expiresIn <= 0) throw new PluginExecutionError('XIAOHONGSHU_TIMEOUT');
  const deadline = AbortSignal.timeout(Math.min(expiresIn, config.timeoutSeconds * 1000));
  const combined = AbortSignal.any([signal, deadline]);
  combined.throwIfAborted();
  const network = fetch ? undefined : createNetworkClient(job.networkProxy);
  const fetcher = fetch ?? network!.fetch;
  let directory: string | undefined;
  const cleanup = async () => { if (directory) await rm(directory, { recursive: true, force: true }); };
  try {
    if (job.operation === 'resolve') {
      const note = await fetchXiaohongshuNote(source, fetcher, combined);
      return { content: noteContent(note, config.postMaxImages), cleanup };
    }
    const content = validateXiaohongshuContent(job.content, source);
    if (job.resource.id !== content.resourceId) throw new PluginExecutionError('XIAOHONGSHU_NOTE_MISMATCH');
    await mkdir(root, { recursive: true, mode: 0o700 });
    directory = await mkdtemp(join(root, 'job-'));
    if (job.operation === 'prepare') {
      return { ...await preparePost(job, source, content, config, directory, fetcher, combined), cleanup };
    }
    const note = await fetchXiaohongshuNote(source, fetcher, combined);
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
