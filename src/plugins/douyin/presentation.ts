import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { beginActivity } from '../../activity.js';
import { PluginExecutionError, type PluginContent, type PluginContentImage, type PluginExecution, type PluginRunnerJob } from '../../plugin-system/contracts.js';
import {
  DEFAULT_IMAGE_MAX_PIXELS,
  MIB,
  inspectImageBytes,
  renderCardImages,
  resolveRenderScript,
  type PluginProcessRunner,
} from '../../plugin-system/shared.js';
import { boundedBytes, mediaResponse, type DouyinInfo } from './api.js';
import type { DouyinConfig } from './config.js';
import { contentText, publicImageUrl, validateDouyinContent } from './content.js';
import type { DouyinResource } from './recognize.js';

export const DOUYIN_IMAGE_LIMITS = {
  perImageBytes: 8 * MIB,
  totalBytes: 16 * MIB,
  maxPixels: DEFAULT_IMAGE_MAX_PIXELS,
} as const;

async function rendererPath(): Promise<string> {
  return resolveRenderScript(import.meta.url, './render/card.py', '../../../../src/plugins/douyin/render/card.py');
}

export async function prepareDouyinCard(
  job: PluginRunnerJob & { config: DouyinConfig; resource: DouyinResource },
  directory: string,
  info: DouyinInfo | undefined,
  fetcher: typeof globalThis.fetch,
  execute: PluginProcessRunner,
  env: NodeJS.ProcessEnv,
  signal: AbortSignal,
): Promise<Omit<PluginExecution, 'cleanup'>> {
  if (!job.content || job.presentation?.mode !== 'card') throw new PluginExecutionError('DOUYIN_PRESENTATION_INVALID');
  const content = validateDouyinContent(structuredClone(job.content), job.resource);
  const files: NonNullable<PluginExecution['files']> = [];
  const paths: Record<string, string> = {};
  const sameWork = info?.content.resourceId === content.resourceId ? info : undefined;
  if (!content.authorAvatar && sameWork?.content.authorAvatar) content.authorAvatar = structuredClone(sameWork.content.authorAvatar);
  const cover = content.blocks?.find(block => block.type === 'image' && block.image.role === 'cover');
  const targets: Array<{ image: PluginContentImage; urls: string[] }> = [
    ...(cover?.type === 'image' ? [{ image: cover.image, urls: sameWork?.covers ?? [] }] : []),
    ...(content.authorAvatar ? [{ image: content.authorAvatar, urls: sameWork?.avatars ?? [] }] : []),
  ];
  const maxBytes = Math.min(DOUYIN_IMAGE_LIMITS.perImageBytes, job.imageMaxBytes ?? Infinity);
  let total = 0;
  let failed = false;

  for (const { image, urls } of targets) {
    signal.throwIfAborted();
    delete image.assetId;
    delete image.assetKey;
    const download = beginActivity('download', 'image_download');
    try {
      const url = urls.find(value => publicImageUrl(value) === image.url) ?? urls[0] ?? image.url;
      const publicUrl = publicImageUrl(url);
      if (!publicUrl) throw new PluginExecutionError('DOUYIN_IMAGE_URL_REJECTED');
      const bytes = await boundedBytes(await mediaResponse(url, fetcher, signal, true), Math.min(maxBytes, Math.max(0, DOUYIN_IMAGE_LIMITS.totalBytes - total)));
      download.end();
      total += bytes.length;
      const inspected = await inspectImageBytes(bytes, DOUYIN_IMAGE_LIMITS.maxPixels, 'DOUYIN_IMAGE_LIMIT', signal);
      const key = image.role;
      const path = join(directory, `${key}.${inspected.extension}`);
      await writeFile(path, bytes, { mode: 0o600 });
      Object.assign(image, { url: publicUrl, assetKey: key, status: 'ready', width: inspected.width, height: inspected.height, fetchedAt: Date.now() / 1000 });
      delete image.error;
      paths[key] = path;
      files.push({ key, path, type: 'image', role: image.role });
    } catch (error) {
      download.end(signal.aborted ? 'cancelled' : 'failed', error);
      signal.throwIfAborted();
      failed = true;
      image.status = 'failed';
      image.error = error instanceof PluginExecutionError ? error.code : 'DOUYIN_IMAGE_FAILED';
    }
  }
  if (failed) content.retrieval = { status: 'partial', error: 'DOUYIN_IMAGES_PARTIAL' };

  try {
    const script = await rendererPath();
    const rendered = await renderCardImages(script, { content, paths, maxPages: 1 }, directory, {
      maxPages: 1,
      maxBytes,
      timeoutMs: job.config.timeoutSeconds * 1000,
      env,
      signal,
      errorPrefix: 'DOUYIN',
      run: execute,
    });
    return {
      content,
      files: [...files, ...rendered.files],
      outputs: rendered.files.map(card => ({ kind: 'image', assetKey: card.key, assetRole: 'presentation' })),
    };
  } catch {
    signal.throwIfAborted();
    content.retrieval = { status: 'partial', error: 'DOUYIN_PRESENTATION_FALLBACK' };
    const description = content.description ? Array.from(content.description).slice(0, 600).join('') : undefined;
    const bounded: PluginContent = { ...content, ...(description ? { description } : {}) };
    return { content, files, outputs: [{ kind: 'reply', text: contentText(bounded) }] };
  }
}
