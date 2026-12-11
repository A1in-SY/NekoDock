import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { beginActivity } from '../../activity.js';
import type { PluginContentImage, PluginExecution, PluginOutput, PluginRunnerJob } from '../../plugin-system/contracts.js';
import {
  MIB,
  inspectImageBytes,
  renderCardImages,
  resolveRenderScript,
  type PluginProcessRunner,
} from '../../plugin-system/shared.js';
import { boundedBytes, HeyboxError } from './api.js';
import { POST_LIMITS, postContentText, postImageUrl, validatePostContent } from './post-content.js';
import type { HeyboxConfig, HeyboxPostResource } from './types.js';

async function scriptPath(): Promise<string> {
  return resolveRenderScript(import.meta.url, './render/post.py', '../../../../src/plugins/heybox/render/post.py');
}

export async function preparePost(
  input: PluginRunnerJob,
  source: HeyboxPostResource,
  config: HeyboxConfig,
  directory: string,
  fetcher: typeof fetch,
  execute: PluginProcessRunner,
  env: NodeJS.ProcessEnv,
  signal: AbortSignal,
): Promise<Omit<PluginExecution, 'cleanup'>> {
  const mode = input.presentation?.mode;
  if (!input.content || (mode !== 'none' && mode !== 'original' && mode !== 'card')) {
    throw new HeyboxError('HEYBOX_OPERATION_INVALID');
  }
  const content = validatePostContent(structuredClone(input.content), source);
  const files: NonNullable<PluginExecution['files']> = [];
  const paths: Record<string, string> = {};
  const images = (content.blocks ?? []).flatMap(block => block.type === 'image' ? [block.image] : []).slice(0, config.postMaxImages);
  const targets = [...images, ...(mode === 'card' && content.authorAvatar ? [content.authorAvatar] : [])];
  const limit = Math.min(input.imageMaxBytes ?? Infinity, 10 * MIB);
  let total = 0;
  const cache = new Map<string, PluginContentImage>();

  for (const image of targets) {
    signal.throwIfAborted();
    delete image.assetId;
    delete image.assetKey;
    let download: ReturnType<typeof beginActivity> | undefined;
    try {
      const initial = postImageUrl(image.url);
      if (!initial) throw new HeyboxError('HEYBOX_IMAGE_URL_REJECTED');
      let target: string = initial;
      const previous = cache.get(`${image.role}\n${target}`);
      if (previous) {
        Object.assign(image, { assetKey: previous.assetKey, status: 'ready', width: previous.width, height: previous.height, fetchedAt: previous.fetchedAt });
        continue;
      }
      download = beginActivity('download', 'image_download');
      let response: Response | undefined;
      for (let hop = 0; hop < 4; hop++) {
        response = await fetcher(target, { signal, redirect: 'manual', headers: { 'user-agent': 'Mozilla/5.0', referer: 'https://www.xiaoheihe.cn/' } });
        if (response.status < 300 || response.status >= 400) break;
        const location = response.headers.get('location');
        await response.body?.cancel();
        const next = location && postImageUrl(new URL(location, target).toString());
        if (!next) throw new HeyboxError('HEYBOX_IMAGE_URL_REJECTED');
        target = next;
        if (hop === 3) throw new HeyboxError('HEYBOX_REDIRECT_LIMIT');
      }
      const bytes = await boundedBytes(response!, Math.min(limit, Math.max(0, POST_LIMITS.totalBytes - total)));
      total += bytes.length;
      download.end();
      const inspected = await inspectImageBytes(bytes, POST_LIMITS.pixels, 'HEYBOX_IMAGE_LIMIT', signal);
      const key = `source-${files.length}`;
      const path = join(directory, `${key}.${inspected.extension}`);
      await writeFile(path, bytes, { mode: 0o600 });
      Object.assign(image, { assetKey: key, status: 'ready', width: inspected.width, height: inspected.height, fetchedAt: Date.now() / 1000 });
      delete image.error;
      cache.set(`${image.role}\n${image.url}`, image);
      paths[key] = path;
      files.push({ key, path, type: 'image', role: image.role });
    } catch (error) {
      download?.end(signal.aborted ? 'cancelled' : 'failed', error);
      signal.throwIfAborted();
      image.status = 'failed';
      image.error = 'HEYBOX_IMAGE_UNAVAILABLE';
      if (image.role === 'content') content.retrieval = { status: 'partial', error: 'HEYBOX_POST_IMAGES_PARTIAL' };
    }
  }

  if (mode === 'none') return { content, files, outputs: [] };
  const original = (): PluginOutput[] => [
    { kind: 'reply', text: postContentText(content) },
    ...images.filter(image => image.status === 'ready').map(image => ({ kind: 'image' as const, assetKey: image.assetKey, assetRole: image.role })),
  ];
  if (mode === 'original') return { content, files, outputs: original() };

  try {
    const script = await scriptPath();
    const rendered = await renderCardImages(script, { content, paths, maxPages: POST_LIMITS.pages }, directory, {
      maxPages: POST_LIMITS.pages,
      maxBytes: limit,
      timeoutMs: config.timeoutSeconds * 1000,
      env,
      signal,
      errorPrefix: 'HEYBOX',
      run: execute,
    });
    if (rendered.truncated) content.retrieval = { status: 'partial', error: 'HEYBOX_POST_PAGE_LIMIT' };
    return {
      content,
      files: [...files, ...rendered.files],
      outputs: rendered.files.map(card => ({ kind: 'image', assetKey: card.key, assetRole: 'presentation' })),
    };
  } catch {
    signal.throwIfAborted();
    content.retrieval = { status: 'partial', error: 'HEYBOX_PRESENTATION_FALLBACK' };
    return { content, files, outputs: original() };
  }
}
