import { beginActivity, observePluginRun } from '../../activity.js';
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { createNetworkClient } from '../../network.js';
import { PluginExecutionError, type PluginContentImage, type PluginExecution, type PluginRunnerDefinition, type PluginRunnerJob } from '../../plugin-system/contracts.js';
import {
  DEFAULT_IMAGE_MAX_PIXELS,
  MIB,
  childEnvironment,
  createProcessRunner,
  inspectImageBytes,
  renderCardImages,
  resolveRenderScript,
  type PluginProcessRunner,
} from '../../plugin-system/shared.js';
import { boundedBytes, fetchGameDetail, fetchPostDetail, HeyboxError, heyboxImageUrl } from './api.js';
import { validateHeyboxConfig } from './config.js';
import { contentText, parseGameDetail, validateHeyboxContent } from './content.js';
import { parsePostDetail } from './post-content.js';
import { preparePost } from './post-presentation.js';
import { normalizeHeyboxLink } from './recognize.js';

export type HeyboxRun = PluginProcessRunner;
export interface HeyboxTools {
  fetch?: typeof fetch;
  run?: HeyboxRun;
}

const defaultRun = createProcessRunner({
  errorCode: 'HEYBOX_RENDER_FAILED',
  timeoutCode: 'HEYBOX_TIMEOUT',
  maxStdoutBytes: 64 * 1024,
});

async function scriptPath(): Promise<string> {
  return resolveRenderScript(import.meta.url, './render/card.py', '../../../../src/plugins/heybox/render/card.py');
}

export async function executeHeyboxJob(input: PluginRunnerJob, root: string, signal: AbortSignal, tools: HeyboxTools = {}): Promise<PluginExecution> {
  const source = normalizeHeyboxLink(input.resource.url);
  if (!source || input.resource.kind !== source.kind) throw new HeyboxError('HEYBOX_INVALID_URL');
  const config = validateHeyboxConfig(input.config);
  const requestSignal = AbortSignal.any([signal, AbortSignal.timeout(config.timeoutSeconds * 1000)]);
  requestSignal.throwIfAborted();
  await mkdir(root, { recursive: true, mode: 0o700 });
  const directory = await mkdtemp(join(root, 'job-heybox-'));
  const network = tools.fetch ? undefined : createNetworkClient(input.networkProxy);
  const fetcher = tools.fetch ?? network!.fetch;
  const execute = observePluginRun(tools.run ?? defaultRun);
  const env = childEnvironment(directory);
  let handedOff = false;
  const cleanup = async () => {
    await network?.close();
    await rm(directory, { recursive: true, force: true });
  };
  try {
    if (input.operation === 'resolve') {
      const content = source.kind === 'post'
        ? parsePostDetail(await fetchPostDetail(source, fetcher, requestSignal, config.cookie), source, Date.now() / 1000, config.postMaxImages)
        : parseGameDetail(await fetchGameDetail(source, fetcher, requestSignal, config.cookie), source);
      handedOff = true;
      return { content, cleanup };
    }
    if (input.operation === 'prepare' && source.kind === 'post') {
      const prepared = await preparePost(input, source, config, directory, fetcher, execute, env, requestSignal);
      handedOff = true;
      return { ...prepared, cleanup };
    }
    if (source.kind !== 'game') throw new HeyboxError('HEYBOX_OPERATION_INVALID');
    if (input.operation !== 'prepare' || !input.content || input.presentation?.mode !== 'card') throw new HeyboxError('HEYBOX_OPERATION_INVALID');

    const content = validateHeyboxContent(structuredClone(input.content), source);
    const files: NonNullable<PluginExecution['files']> = [];
    const paths: Record<string, string> = {};
    const limit = Math.min(input.imageMaxBytes ?? Infinity, 10 * MIB);
    const url = heyboxImageUrl(content.coverUrl);

    if (url) {
      const download = beginActivity('download', 'image_download');
      try {
        let target = url;
        let response: Response | undefined;
        for (let hop = 0; hop < 4; hop++) {
          response = await fetcher(target, { signal: requestSignal, redirect: 'manual', headers: { 'user-agent': 'Mozilla/5.0', referer: 'https://www.xiaoheihe.cn/' } });
          if (response.status < 300 || response.status >= 400) break;
          const location = response.headers.get('location');
          await response.body?.cancel();
          const next = location && heyboxImageUrl(new URL(location, target).toString());
          if (!next) throw new HeyboxError('HEYBOX_IMAGE_URL_REJECTED');
          target = next;
          if (hop === 3) throw new HeyboxError('HEYBOX_REDIRECT_LIMIT');
        }
        const bytes = await boundedBytes(response!, limit);
        download.end();
        const inspected = await inspectImageBytes(bytes, DEFAULT_IMAGE_MAX_PIXELS, 'HEYBOX_IMAGE_LIMIT', requestSignal);
        const coverPath = join(directory, `cover.${inspected.extension}`);
        await writeFile(coverPath, bytes, { mode: 0o600 });
        const image: PluginContentImage = {
          id: `${content.resourceId}:cover`,
          url,
          role: 'cover',
          assetKey: 'cover',
          status: 'ready',
          width: inspected.width,
          height: inspected.height,
          fetchedAt: Date.now() / 1000,
        };
        content.blocks = [{ type: 'image', image }];
        paths.cover = coverPath;
        files.push({ key: 'cover', path: coverPath, type: 'image', role: 'cover' });
      } catch (error) {
        download.end(requestSignal.aborted ? 'cancelled' : 'failed', error);
        requestSignal.throwIfAborted();
        content.retrieval = { status: 'partial', error: 'HEYBOX_COVER_UNAVAILABLE' };
      }
    }

    try {
      const script = await scriptPath();
      const rendered = await renderCardImages(
        script,
        { content, paths, maxPages: 1, showPrices: config.gameShowPrices },
        directory,
        {
          maxPages: 1,
          maxBytes: limit,
          timeoutMs: config.timeoutSeconds * 1000,
          env,
          signal: requestSignal,
          errorPrefix: 'HEYBOX',
          run: execute,
        },
      );
      handedOff = true;
      return {
        content,
        files: [...files, ...rendered.files],
        outputs: rendered.files.map(card => ({ kind: 'image', assetKey: card.key, assetRole: 'presentation' })),
        cleanup,
      };
    } catch {
      requestSignal.throwIfAborted();
      content.retrieval = { status: 'partial', error: 'HEYBOX_PRESENTATION_FALLBACK' };
      handedOff = true;
      return { content, files, outputs: [{ kind: 'reply', text: contentText(content) }], cleanup };
    }
  } catch (error) {
    signal.throwIfAborted();
    if (requestSignal.aborted) throw new HeyboxError('HEYBOX_TIMEOUT', true);
    throw error instanceof PluginExecutionError ? error : new HeyboxError('HEYBOX_OPERATION_FAILED');
  } finally {
    if (!handedOff) await cleanup();
  }
}

export const runnerDefinition: PluginRunnerDefinition = { execute: executeHeyboxJob };
