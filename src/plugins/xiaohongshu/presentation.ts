import { resolve } from 'node:path';
import type { PluginContent, PluginExecution } from '../../plugin-system/contracts.js';
import {
  DEFAULT_POST_MAX_PAGES,
  renderCardImages,
  renderEnvironment,
  resolveRenderScript,
  type PluginProcessRunner,
} from '../../plugin-system/shared.js';

type Files = NonNullable<PluginExecution['files']>;

async function rendererPath(): Promise<string> {
  return resolveRenderScript(import.meta.url, './render/card.py', '../../../../src/plugins/xiaohongshu/render/card.py');
}

export async function renderXiaohongshuCards(
  content: PluginContent,
  files: Files,
  workspace: string,
  options: { maxBytes: number; maxTotalBytes?: number; timeoutMs: number; signal: AbortSignal; run?: PluginProcessRunner },
): Promise<{ files: Files; truncated: boolean }> {
  const maxPages = content.type === 'video' ? 1 : DEFAULT_POST_MAX_PAGES;
  const paths = Object.fromEntries(files.map(file => [file.key, resolve(file.path)]));
  const script = await rendererPath();
  return renderCardImages(script, { content, paths, maxPages }, workspace, {
    maxPages,
    maxBytes: options.maxBytes,
    maxTotalBytes: options.maxTotalBytes,
    timeoutMs: options.timeoutMs,
    env: renderEnvironment(workspace),
    signal: options.signal,
    errorPrefix: 'XIAOHONGSHU',
    run: options.run,
  });
}
