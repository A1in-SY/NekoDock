import { execFile } from 'node:child_process';
import { lstat, readFile, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { observeChild } from '../../activity.js';
import { imageExtension } from '../../images.js';
import { renderLimited } from '../../plugin-render.js';
import { PluginExecutionError, type PluginContent, type PluginExecution } from '../../plugin-system/contracts.js';

type Files = NonNullable<PluginExecution['files']>;
const MAX_PAGES = 4;

async function rendererPath(): Promise<string> {
  const deployed = fileURLToPath(new URL('./render/post.py', import.meta.url));
  try { await lstat(deployed); return deployed; }
  catch { return fileURLToPath(new URL('../../../../src/plugins/xiaohongshu/render/post.py', import.meta.url)); }
}

export async function renderPostCards(
  content: PluginContent, files: Files, workspace: string, maxBytes: number, totalLimit: number, signal: AbortSignal,
): Promise<Files> {
  const request = resolve(workspace, 'render.json');
  const paths = Object.fromEntries(files.map(file => [file.key, resolve(file.path)]));
  await writeFile(request, JSON.stringify({ content, paths, maxPages: MAX_PAGES }), { mode: 0o600, signal });
  const script = await rendererPath();
  const output = await renderLimited(() => new Promise<string>((resolve, reject) => {
    signal.throwIfAborted();
    const child = execFile('python3', [script, 'render', request], {
      cwd: workspace, signal, timeout: 30_000, killSignal: 'SIGKILL', maxBuffer: 64 * 1024,
      env: { PATH: process.env.PATH, LANG: process.env.LANG, LC_ALL: process.env.LC_ALL, PYTHONDONTWRITEBYTECODE: '1' },
    }, (error, stdout) => error ? reject(error) : resolve(stdout));
    observeChild(child);
  }), signal);
  const result = JSON.parse(output) as { files?: unknown };
  if (!Array.isArray(result.files) || !result.files.length || result.files.length > MAX_PAGES) {
    throw new PluginExecutionError('XIAOHONGSHU_RENDER_INVALID');
  }
  const cards: Files = [];
  let remaining = totalLimit;
  for (let index = 0; index < result.files.length; index++) {
    signal.throwIfAborted();
    const key = `card-${index}`, name = `${key}.png`;
    if (result.files[index] !== name) throw new PluginExecutionError('XIAOHONGSHU_RENDER_INVALID');
    const path = join(workspace, name), file = await lstat(path);
    if (!file.isFile() || file.size < 16 || file.size > Math.min(maxBytes, remaining)) {
      throw new PluginExecutionError('XIAOHONGSHU_RENDER_LIMIT');
    }
    if (imageExtension(await readFile(path, { signal })) !== 'png') throw new PluginExecutionError('XIAOHONGSHU_RENDER_INVALID');
    cards.push({ key, path, type: 'image', role: 'presentation' });
    remaining -= file.size;
  }
  return cards;
}
