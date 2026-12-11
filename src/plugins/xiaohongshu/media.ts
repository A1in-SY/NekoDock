import { execFile } from 'node:child_process';
import { open, writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import sharp from 'sharp';
import { activity, observeChild } from '../../activity.js';
import { imageExtension } from '../../images.js';
import { PluginExecutionError } from '../../plugin-system/contracts.js';

const fail = (code: string): never => { throw new PluginExecutionError(code); };
const IMAGE_MAX_PIXELS = 24_000_000;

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

export async function downloadXiaohongshuImage(response: Response, pathWithoutExtension: string, maxBytes: number, signal: AbortSignal): Promise<{ path: string; bytes: number; width: number; height: number }> {
  const chunks: Buffer[] = [];
  const size = await readMedia(response, maxBytes, signal, chunk => { chunks.push(Buffer.from(chunk)); });
  const bytes = Buffer.concat(chunks, size);
  const inspected = await activity('prepare', 'image_inspect', async () => {
    try {
      const extension = imageExtension(bytes);
      const image = sharp(bytes, { animated: false, pages: 1, limitInputPixels: IMAGE_MAX_PIXELS, failOn: 'warning' });
      const { width, height } = await image.metadata();
      if (!width || !height || width * height > IMAGE_MAX_PIXELS) return fail('XIAOHONGSHU_IMAGE_INVALID');
      await image.resize(1, 1, { fit: 'inside' }).raw().toBuffer();
      return { extension, width, height };
    } catch {
      signal.throwIfAborted();
      return fail('XIAOHONGSHU_IMAGE_INVALID');
    }
  }, signal);
  signal.throwIfAborted();
  const path = `${pathWithoutExtension}.${inspected.extension}`;
  await writeFile(path, bytes, { mode: 0o600, flag: 'wx', signal });
  return { path, bytes: size, width: inspected.width, height: inspected.height };
}

interface VideoProbe {
  format?: { duration?: string };
  streams?: Array<{ codec_type?: string; codec_name?: string; width?: number; height?: number; disposition?: { attached_pic?: number } }>;
}

async function probeVideo(path: string, signal: AbortSignal): Promise<VideoProbe> {
  signal.throwIfAborted();
  const args = ['-v', 'error', '-protocol_whitelist', 'file', '-f', 'mov', '-enable_drefs', '0',
    '-show_entries', 'format=duration:stream=codec_type,codec_name,width,height:stream_disposition=attached_pic',
    '-of', 'json', '-i', resolve(path)];
  try {
    const output = await new Promise<string>((accept, reject) => {
      const child = execFile('ffprobe', args, { signal, timeout: 15_000, killSignal: 'SIGKILL', maxBuffer: 256 * 1024 },
        (error, stdout) => error ? reject(error) : accept(stdout));
      observeChild(child);
    });
    return JSON.parse(output) as VideoProbe;
  } catch {
    signal.throwIfAborted();
    return fail('XIAOHONGSHU_MEDIA_INSPECTION_FAILED');
  }
}

export async function downloadXiaohongshuVideo(response: Response, path: string, limits: { maxBytes: number; maxDurationSeconds: number; maxResolution: number }, signal: AbortSignal): Promise<void> {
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

  const probe = await activity('prepare', 'media_process', () => probeVideo(path, signal), signal);
  const duration = Number(probe.format?.duration);
  if (!Number.isFinite(duration) || duration <= 0 || duration > limits.maxDurationSeconds) return fail('XIAOHONGSHU_DURATION_LIMIT');
  const streams = probe.streams ?? [];
  const videos = streams.filter(stream => stream.codec_type === 'video' && !stream.disposition?.attached_pic);
  if (!videos.length || streams.some(stream => stream.codec_type === 'audio' && stream.codec_name !== 'aac')) return fail('XIAOHONGSHU_MEDIA_FORMAT_UNSUPPORTED');
  for (const { width = 0, height = 0, codec_name } of videos) {
    if (codec_name !== 'h264' || !Number.isSafeInteger(width) || !Number.isSafeInteger(height) || width <= 0 || height <= 0
      || Math.min(width, height) > limits.maxResolution || Math.max(width, height) > limits.maxResolution * 4) return fail('XIAOHONGSHU_MEDIA_FORMAT_UNSUPPORTED');
  }
  signal.throwIfAborted();
}
