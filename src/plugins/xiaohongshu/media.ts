import { open, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';
import { PluginExecutionError } from '../../plugin-system/contracts.js';
import {
  DEFAULT_IMAGE_MAX_PIXELS,
  childEnvironment,
  inspectImageBytes,
  probeVideoFile,
  validateProbedVideo,
} from '../../plugin-system/shared.js';

const fail = (code: string): never => { throw new PluginExecutionError(code); };

async function readMedia(response: Response, maxBytes: number, signal: AbortSignal, consume: (bytes: Uint8Array) => Promise<void> | void): Promise<number> {
  try {
    signal.throwIfAborted();
    if (!response.ok) throw new PluginExecutionError('XIAOHONGSHU_MEDIA_UNAVAILABLE', response.status === 429 || response.status >= 500);
    if (response.status !== 200 || response.headers.has('content-range') || !response.body) return fail('XIAOHONGSHU_MEDIA_FORMAT_UNSUPPORTED');
    const contentLength = response.headers.get('content-length');
    const declared = contentLength !== null && /^\d+$/u.test(contentLength) ? Number(contentLength) : undefined;
    if (maxBytes <= 0 || (declared !== undefined && declared > maxBytes)) return fail('XIAOHONGSHU_MEDIA_TOO_LARGE');

    const reader = response.body.getReader();
    const cancel = () => { void reader.cancel().catch(() => {}); };
    signal.addEventListener('abort', cancel, { once: true });
    let size = 0;
    try {
      while (true) {
        signal.throwIfAborted();
        const { done, value } = await reader.read();
        if (done) break;
        size += value.byteLength;
        if (size > maxBytes) return fail('XIAOHONGSHU_MEDIA_TOO_LARGE');
        await consume(value);
      }
      signal.throwIfAborted();
    } finally {
      await reader.cancel().catch(() => {});
      reader.releaseLock();
      signal.removeEventListener('abort', cancel);
    }
    const encoding = response.headers.get('content-encoding');
    if (!size || (declared !== undefined && (!encoding || encoding === 'identity') && size !== declared)) return fail('XIAOHONGSHU_MEDIA_FORMAT_UNSUPPORTED');
    return size;
  } catch (error) {
    if (!response.bodyUsed) await response.body?.cancel().catch(() => {});
    signal.throwIfAborted();
    if (error instanceof PluginExecutionError) throw error;
    throw new PluginExecutionError('XIAOHONGSHU_MEDIA_UNAVAILABLE', true);
  }
}

export async function downloadXiaohongshuImage(
  response: Response,
  pathWithoutExtension: string,
  maxBytes: number,
  signal: AbortSignal,
): Promise<{ path: string; bytes: number; width: number; height: number }> {
  const chunks: Buffer[] = [];
  const size = await readMedia(response, maxBytes, signal, chunk => { chunks.push(Buffer.from(chunk)); });
  const bytes = Buffer.concat(chunks, size);
  const inspected = await inspectImageBytes(bytes, DEFAULT_IMAGE_MAX_PIXELS, 'XIAOHONGSHU_IMAGE_INVALID', signal);
  signal.throwIfAborted();
  const path = `${pathWithoutExtension}.${inspected.extension}`;
  await writeFile(path, bytes, { mode: 0o600, flag: 'wx', signal });
  return { path, bytes: size, width: inspected.width, height: inspected.height };
}

export async function downloadXiaohongshuVideo(
  response: Response,
  path: string,
  limits: { maxBytes: number; maxDurationSeconds: number; maxResolution: number },
  signal: AbortSignal,
): Promise<void> {
  const type = response.headers.get('content-type')?.split(';')[0]?.trim().toLowerCase();
  if (response.ok && type && !['video/mp4', 'video/quicktime', 'application/octet-stream'].includes(type)) {
    await response.body?.cancel().catch(() => {});
    signal.throwIfAborted();
    return fail('XIAOHONGSHU_MEDIA_FORMAT_UNSUPPORTED');
  }
  const header = Buffer.alloc(12);
  let headerSize = 0;
  const file = await open(path, 'wx', 0o600);
  try {
    await readMedia(response, limits.maxBytes, signal, async chunk => {
      if (headerSize < header.length) {
        const bytes = chunk.subarray(0, header.length - headerSize);
        header.set(bytes, headerSize);
        headerSize += bytes.length;
        if (headerSize === header.length && header.toString('ascii', 4, 8) !== 'ftyp') return fail('XIAOHONGSHU_MEDIA_FORMAT_UNSUPPORTED');
      }
      await file.writeFile(chunk);
    });
  } finally {
    await file.close();
  }
  if (headerSize < header.length) return fail('XIAOHONGSHU_MEDIA_FORMAT_UNSUPPORTED');

  const workDir = dirname(path);
  const probe = await probeVideoFile(path, {
    cwd: workDir,
    env: childEnvironment(workDir),
    signal,
    errorPrefix: 'XIAOHONGSHU',
  });
  validateProbedVideo(probe, {
    maxDurationSeconds: limits.maxDurationSeconds,
    maxResolution: limits.maxResolution,
    errorPrefix: 'XIAOHONGSHU',
  });
  signal.throwIfAborted();
}
