import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { beginActivity } from '../../activity.js';
import type { PluginContent, PluginContentImage, PluginExecution, PluginOutput, PluginRunnerJob } from '../../plugin-system/contracts.js';
import {
  DEFAULT_IMAGE_MAX_PIXELS,
  DEFAULT_POST_MAX_PAGES,
  DEFAULT_POST_TOTAL_BYTES,
  MIB,
  inspectImageBytes,
  renderCardImages,
  resolveRenderScript,
  type PluginProcessRunner,
} from '../../plugin-system/shared.js';
import { boundedBytes, imageUrl } from './api.js';
import { contentText, validatePluginContent } from './content.js';
import { BilibiliError } from './errors.js';
import type { BilibiliConfig, BilibiliResource } from './types.js';

export const BILIBILI_IMAGE_LIMITS = {
  maxAssets: 32,
  perImageBytes: 10 * MIB,
  totalBytes: DEFAULT_POST_TOTAL_BYTES,
  maxPixels: DEFAULT_IMAGE_MAX_PIXELS,
  pages: DEFAULT_POST_MAX_PAGES,
} as const;

export type BilibiliRun = PluginProcessRunner;

interface Target {
  image: PluginContentImage;
  references: Array<Record<string, any>>;
}

function allTargets(content: PluginContent, decorations: boolean): Target[] {
  const targets: Target[] = [];
  const visit = (c: PluginContent) => {
    if (decorations && c.authorAvatar) targets.push({ image: c.authorAvatar, references: [c.authorAvatar] });
    for (const block of c.blocks ?? []) {
      if (block.type === 'image') targets.push({ image: block.image, references: [block.image] });
      if (decorations && block.type === 'paragraph') {
        for (const [i, span] of (block.spans ?? []).entries()) {
          if (span.type === 'emoji' && span.url) {
            const img: PluginContentImage = { id: `${c.resourceId}:emoji:${targets.length}:${i}`, url: span.url, role: 'emoji' };
            targets.push({ image: img, references: [span] });
          }
        }
      }
    }
    if (c.live?.preview) targets.push({ image: c.live.preview, references: [c.live.preview] });
    if (c.live?.cover) targets.push({ image: c.live.cover, references: [c.live.cover] });
    if (c.original) visit(c.original);
  };
  visit(content);
  return targets;
}

function sourceTargets(content: PluginContent): PluginContentImage[] {
  if (content.type === 'live') {
    const picked = content.live?.preview?.status === 'ready' ? content.live.preview : content.live?.cover;
    return picked && picked.status === 'ready' ? [picked] : [];
  }
  const images = (content.blocks ?? []).flatMap(b => b.type === 'image' ? [b.image] : []);
  if (content.original) images.push(...sourceTargets(content.original));
  return images.filter(img => img.status === 'ready');
}

async function rendererPath(): Promise<string> {
  return resolveRenderScript(import.meta.url, './render/card.py', '../../../../src/plugins/bilibili/render/card.py');
}

export async function preparePresentation(
  job: PluginRunnerJob & { config: BilibiliConfig; resource: BilibiliResource },
  directory: string,
  fetcher: typeof globalThis.fetch,
  execute: BilibiliRun,
  env: NodeJS.ProcessEnv,
  signal: AbortSignal,
): Promise<Omit<PluginExecution, 'cleanup'>> {
  if (!job.content || !job.presentation) throw new BilibiliError('BILIBILI_PRESENTATION_INVALID');
  const content = validatePluginContent(structuredClone(job.content), job.resource);
  const mode = job.presentation.mode;
  const maxPages = content.type === 'post' ? BILIBILI_IMAGE_LIMITS.pages : 1;
  const maxSourceImages = content.type === 'post' ? job.config.postMaxImages : 4;
  const maxAssetUploads = BILIBILI_IMAGE_LIMITS.maxAssets - (mode === 'card' ? maxPages : 0);
  const perImageLimit = Math.min(BILIBILI_IMAGE_LIMITS.perImageBytes, job.imageMaxBytes ?? Infinity);

  const files: NonNullable<PluginExecution['files']> = [];
  const paths: Record<string, string> = {};
  const priority = { content: 0, live_preview: 0, cover: 1, avatar: 2, emoji: 3 } as const;
  const targets = allTargets(content, mode === 'card').sort((a, b) => priority[a.image.role] - priority[b.image.role]);
  const seen = new Map<string, { key: string; image: PluginContentImage }>();
  let total = 0;
  let sourceCount = 0;
  let attempts = 0;
  let failed = false;

  for (const target of targets) {
    signal.throwIfAborted();
    const img = target.image;
    if (mode === 'none' && (img.role === 'cover' || img.role === 'avatar' || img.role === 'emoji')) continue;
    const duplicate = seen.get(`${img.role}\n${img.url}`);
    if (duplicate) {
      for (const ref of target.references) {
        Object.assign(ref, {
          assetKey: duplicate.key,
          ...('role' in ref ? {
            status: 'ready',
            width: duplicate.image.width,
            height: duplicate.image.height,
            fetchedAt: duplicate.image.fetchedAt,
            ...(duplicate.image.imageLastModified ? { imageLastModified: duplicate.image.imageLastModified } : {}),
          } : {}),
        });
      }
      continue;
    }
    const isSource = img.role === 'content' || img.role === 'live_preview';
    if (attempts >= maxAssetUploads || (isSource && sourceCount >= maxSourceImages)) {
      for (const ref of target.references) if ('role' in ref) Object.assign(ref, { status: 'failed', error: 'BILIBILI_IMAGE_LIMIT' });
      failed = true;
      continue;
    }
    attempts++;
    if (isSource) sourceCount++;
    const download = beginActivity('download', 'image_download');
    try {
      const url = imageUrl(img.url);
      if (!url) throw new BilibiliError('BILIBILI_IMAGE_URL_REJECTED');
      const response = await fetcher(url, {
        signal,
        redirect: 'error',
        headers: {
          'user-agent': 'Mozilla/5.0',
          referer: content.type === 'live' ? 'https://live.bilibili.com/' : 'https://www.bilibili.com/',
        },
      });
      const modified = response.headers.get('last-modified');
      const bytes = await boundedBytes(response, Math.min(perImageLimit, Math.max(0, BILIBILI_IMAGE_LIMITS.totalBytes - total)));
      download.end();
      total += bytes.length;
      const inspected = await inspectImageBytes(bytes, BILIBILI_IMAGE_LIMITS.maxPixels, 'BILIBILI_IMAGE_LIMIT', signal);
      const key = `source-${files.length}`;
      const path = join(directory, `${key}.${inspected.extension}`);
      await writeFile(path, bytes, { mode: 0o600 });
      const fetchedAt = Date.now() / 1000;
      const validModified = modified && Number.isFinite(Date.parse(modified)) ? modified : undefined;
      for (const ref of target.references) {
        Object.assign(ref, {
          assetKey: key,
          ...('role' in ref ? {
            status: 'ready',
            width: inspected.width,
            height: inspected.height,
            fetchedAt,
            ...(validModified ? { imageLastModified: validModified } : {}),
          } : {}),
        });
      }
      img.fetchedAt = fetchedAt;
      if (validModified) img.imageLastModified = validModified;
      seen.set(`${img.role}\n${url}`, { key, image: img });
      paths[key] = path;
      files.push({ key, path, type: 'image', role: img.role });
    } catch (error) {
      download.end(signal.aborted ? 'cancelled' : 'failed', error);
      signal.throwIfAborted();
      failed = true;
      for (const ref of target.references) {
        if ('role' in ref) Object.assign(ref, { status: 'failed', error: error instanceof BilibiliError ? error.code : 'BILIBILI_IMAGE_FAILED' });
      }
    }
  }

  if (failed) content.retrieval = { status: 'partial', error: 'BILIBILI_IMAGES_PARTIAL' };
  const fallbackContent = content.type === 'video' && content.description && Array.from(content.description).length > 600
    ? { ...content, description: Array.from(content.description).slice(0, 600).join('') + '…' }
    : content;
  const original = (): PluginOutput[] => [
    { kind: 'reply', text: [contentText(fallbackContent), ...(failed ? ['部分图片未能取得，已保留可用内容。'] : [])].join('\n') },
    ...(content.type === 'video' ? [] : sourceTargets(content).slice(0, maxSourceImages).map(img => ({
      kind: 'image' as const,
      assetKey: img.assetKey,
      assetRole: img.role,
    }))),
  ];

  if (mode === 'none') return { content, files };
  if (mode === 'original') return { content, files, outputs: original() };

  try {
    const script = await rendererPath();
    const rendered = await renderCardImages(script, { content, paths, maxPages }, directory, {
      maxPages,
      maxBytes: perImageLimit,
      timeoutMs: job.config.timeoutSeconds * 1000,
      env,
      signal,
      errorPrefix: 'BILIBILI',
      run: execute,
    });
    if (rendered.truncated) content.retrieval = { status: 'partial', error: 'BILIBILI_POST_PAGE_LIMIT' };
    return {
      content,
      files: [...files, ...rendered.files],
      outputs: rendered.files.map(card => ({ kind: 'image', assetKey: card.key, assetRole: 'presentation' })),
    };
  } catch {
    signal.throwIfAborted();
    content.retrieval = { status: 'partial', error: 'BILIBILI_PRESENTATION_FALLBACK' };
    return { content, files, outputs: original() };
  }
}
