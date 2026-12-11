import { spawn } from 'node:child_process';
import { lstat, readFile, stat, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import sharp from 'sharp';
import { activity, observeChild } from '../activity.js';
import { imageExtension } from '../images.js';
import { proxyEnvironment, type NetworkProxyConfig } from '../network.js';
import { renderLimited } from '../plugin-render.js';
import { PluginExecutionError, type PluginExecution } from './contracts.js';

export const MIB = 1024 * 1024;
export const DEFAULT_IMAGE_MAX_PIXELS = 24_000_000;
export const DEFAULT_POST_MAX_IMAGES = 15;
export const DEFAULT_POST_MAX_PAGES = 4;
export const DEFAULT_POST_TOTAL_BYTES = 32 * MIB;

export type PluginProcessRunner = (
  command: string,
  args: string[],
  options: { cwd: string; env: NodeJS.ProcessEnv; signal: AbortSignal; timeoutMs: number },
) => Promise<string>;

export function asObject(value: unknown): Record<string, any> {
  return value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, any> : {};
}

export function extractMessageTexts(event: unknown): { texts: string[]; cardTitle?: string } {
  const source = asObject(event);
  const texts: string[] = [];
  let cardTitle: string | undefined;
  if (typeof source.message === 'string') {
    texts.push(source.message.slice(0, 65536));
  } else if (Array.isArray(source.message)) {
    for (const raw of source.message.slice(0, 256)) {
      const segment = asObject(raw);
      const data = asObject(segment.data);
      if (segment.type === 'text' && typeof data.text === 'string') {
        texts.push(data.text.slice(0, 65536));
      } else if (segment.type === 'json') {
        let card: unknown = data.data;
        if (typeof card === 'string') {
          if (card.length > 128_000) continue;
          try { card = JSON.parse(card); } catch { continue; }
        }
        const meta = asObject(asObject(card).meta);
        if (!cardTitle) {
          const desc = asObject(meta.detail_1).desc;
          if (typeof desc === 'string' && desc.trim()) cardTitle = desc.trim().slice(0, 500);
        }
        for (const entry of Object.values(meta).slice(0, 32)) {
          const detail = asObject(entry);
          for (const key of ['qqdocurl', 'url', 'jumpUrl'] as const) {
            const value = detail[key];
            if (typeof value === 'string' && value) texts.push(value.slice(0, 4096));
          }
        }
      }
    }
  }
  return { texts, ...(cardTitle ? { cardTitle } : {}) };
}

export function formatShanghaiTime(epochSeconds: number): string {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Shanghai',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    hourCycle: 'h23',
  }).formatToParts(epochSeconds * 1000);
  const get = (type: string) => parts.find(part => part.type === type)?.value ?? '00';
  return `${get('year')}-${get('month')}-${get('day')} ${get('hour')}:${get('minute')} UTC+8`;
}

export function formatDuration(seconds: number): string {
  const total = Math.max(0, Math.ceil(seconds));
  const hours = Math.floor(total / 3600);
  const minutes = Math.floor((total % 3600) / 60);
  const secs = total % 60;
  const pad = (value: number) => String(value).padStart(2, '0');
  return hours > 0 ? `${pad(hours)}:${pad(minutes)}:${pad(secs)}` : `${pad(minutes)}:${pad(secs)}`;
}

export function childEnvironment(directory: string, networkProxy?: NetworkProxyConfig): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { HOME: directory, TMPDIR: directory, PYTHONDONTWRITEBYTECODE: '1' };
  for (const key of ['PATH', 'LANG', 'LC_ALL', 'SSL_CERT_FILE', 'SSL_CERT_DIR', 'NODE_EXTRA_CA_CERTS']) {
    if (process.env[key] !== undefined) env[key] = process.env[key];
  }
  return networkProxy ? proxyEnvironment(networkProxy, env) : env;
}

export function renderEnvironment(directory: string): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { TMPDIR: directory, PYTHONDONTWRITEBYTECODE: '1' };
  for (const key of ['PATH', 'LANG', 'LC_ALL']) {
    if (process.env[key] !== undefined) env[key] = process.env[key];
  }
  return env;
}

export async function boundedResponseBytes(
  response: Response,
  maxBytes: number,
  errors: { tooLarge: string; invalid: string; status: (response: Response) => PluginExecutionError },
): Promise<Buffer> {
  if (!response.ok) {
    await response.body?.cancel();
    throw errors.status(response);
  }
  const declared = Number(response.headers.get('content-length'));
  if (Number.isFinite(declared) && declared > maxBytes) {
    await response.body?.cancel();
    throw new PluginExecutionError(errors.tooLarge);
  }
  const reader = response.body?.getReader();
  if (!reader) throw new PluginExecutionError(errors.invalid);
  const chunks: Buffer[] = [];
  let size = 0;
  try {
    while (true) {
      const next = await reader.read();
      if (next.done) break;
      size += next.value.byteLength;
      if (size > maxBytes) throw new PluginExecutionError(errors.tooLarge);
      chunks.push(Buffer.from(next.value));
    }
    return Buffer.concat(chunks, size);
  } finally {
    await reader.cancel().catch(() => {});
    reader.releaseLock();
  }
}

export async function inspectImageBytes(
  bytes: Buffer,
  maxPixels: number,
  errorCode: string,
  signal?: AbortSignal,
): Promise<{ extension: string; width: number; height: number }> {
  const inspect = async () => {
    try {
      const extension = imageExtension(bytes);
      const image = sharp(bytes, { animated: false, pages: 1, limitInputPixels: maxPixels, failOn: 'error' });
      const meta = await image.metadata();
      const rawWidth = meta.width ?? 0;
      const rawHeight = meta.height ?? 0;
      if (!Number.isSafeInteger(rawWidth) || !Number.isSafeInteger(rawHeight) || rawWidth <= 0 || rawHeight <= 0 || rawWidth * rawHeight > maxPixels) {
        throw new PluginExecutionError(errorCode);
      }
      await image.resize(1, 1, { fit: 'inside' }).raw().toBuffer();
      const rotated = meta.orientation !== undefined && meta.orientation >= 5 && meta.orientation <= 8;
      return {
        extension,
        width: rotated ? rawHeight : rawWidth,
        height: rotated ? rawWidth : rawHeight,
      };
    } catch (error) {
      signal?.throwIfAborted();
      if (error instanceof PluginExecutionError) throw error;
      throw new PluginExecutionError(errorCode);
    }
  };
  return signal ? activity('prepare', 'image_inspect', inspect, signal) : inspect();
}

export function createProcessRunner(options: {
  errorCode: string;
  timeoutCode: string;
  maxStdoutBytes?: number;
  mapError?: (stderr: string) => PluginExecutionError;
  transformStdout?: (command: string, args: string[], stdout: string, stderr: string) => string;
}): PluginProcessRunner {
  const maxStdoutBytes = options.maxStdoutBytes ?? 1024 * 1024;
  return async (command, args, runOptions) => {
    runOptions.signal.throwIfAborted();
    return await new Promise<string>((resolvePromise, reject) => {
      const child = spawn(command, args, {
        cwd: runOptions.cwd,
        env: runOptions.env,
        stdio: ['ignore', 'pipe', 'pipe'],
        detached: process.platform !== 'win32',
      });
      observeChild(child);
      const stdoutChunks: Buffer[] = [];
      const stderrChunks: Buffer[] = [];
      let stdoutBytes = 0;
      let stderrBytes = 0;
      let ended = false;
      let timedOut = false;
      const kill = () => {
        if (child.pid) {
          try {
            if (process.platform === 'win32') child.kill('SIGKILL');
            else process.kill(-child.pid, 'SIGKILL');
          } catch {}
        }
      };
      const timer = setTimeout(() => { timedOut = true; kill(); }, runOptions.timeoutMs);
      const abort = () => kill();
      runOptions.signal.addEventListener('abort', abort, { once: true });
      const finish = () => {
        if (ended) return false;
        ended = true;
        clearTimeout(timer);
        runOptions.signal.removeEventListener('abort', abort);
        return true;
      };
      child.stdout.on('data', (chunk: Buffer) => {
        stdoutBytes += chunk.length;
        if (stdoutBytes > maxStdoutBytes) kill();
        else stdoutChunks.push(chunk);
      });
      child.stderr.on('data', (chunk: Buffer) => {
        if (stderrBytes < 65536) {
          stderrBytes += chunk.length;
          stderrChunks.push(chunk);
        }
      });
      child.once('error', () => {
        if (!finish()) return;
        reject(new PluginExecutionError(options.errorCode));
      });
      child.once('close', code => {
        if (!finish()) return;
        const stderr = Buffer.concat(stderrChunks).toString('utf8');
        if (runOptions.signal.aborted) {
          reject(new PluginExecutionError('PLUGIN_CANCELLED'));
        } else if (timedOut) {
          reject(new PluginExecutionError(options.timeoutCode, true));
        } else if (stdoutBytes > maxStdoutBytes) {
          reject(new PluginExecutionError(options.errorCode));
        } else if (code !== 0) {
          reject(options.mapError ? options.mapError(stderr) : new PluginExecutionError(options.errorCode));
        } else {
          const stdout = Buffer.concat(stdoutChunks).toString('utf8');
          resolvePromise(options.transformStdout ? options.transformStdout(command, args, stdout, stderr) : stdout);
        }
      });
    });
  };
}

export interface VideoProbeSummary {
  duration: number;
  videos: Array<{ codec: string; width: number; height: number }>;
  audios: Array<{ codec: string }>;
}

export async function probeVideoFile(
  path: string,
  options: {
    cwd: string;
    env: NodeJS.ProcessEnv;
    signal: AbortSignal;
    errorPrefix: string;
    run?: PluginProcessRunner;
  },
): Promise<VideoProbeSummary> {
  const runner = options.run ?? createProcessRunner({
    errorCode: `${options.errorPrefix}_MEDIA_INSPECTION_FAILED`,
    timeoutCode: `${options.errorPrefix}_TIMEOUT`,
    maxStdoutBytes: 256 * 1024,
  });
  const args = [
    '-v', 'error', '-protocol_whitelist', 'file', '-f', 'mov', '-enable_drefs', '0',
    '-show_entries', 'format=duration:stream=codec_type,codec_name,width,height:stream_disposition=attached_pic',
    '-of', 'json', '-i', resolve(path),
  ];
  const raw = await activity('prepare', 'media_process', () => runner('ffprobe', args, {
    cwd: options.cwd,
    env: options.env,
    signal: options.signal,
    timeoutMs: 15_000,
  }), options.signal);
  let parsed: Record<string, any>;
  try {
    parsed = asObject(JSON.parse(raw));
  } catch {
    throw new PluginExecutionError(`${options.errorPrefix}_MEDIA_INSPECTION_FAILED`);
  }
  const duration = Number(asObject(parsed.format).duration);
  const streams = Array.isArray(parsed.streams) ? parsed.streams.map(asObject) : [];
  const videos = streams
    .filter(stream => stream.codec_type === 'video' && !asObject(stream.disposition).attached_pic)
    .map(stream => ({
      codec: typeof stream.codec_name === 'string' ? stream.codec_name : '',
      width: Number(stream.width),
      height: Number(stream.height),
    }));
  const audios = streams
    .filter(stream => stream.codec_type === 'audio')
    .map(stream => ({ codec: typeof stream.codec_name === 'string' ? stream.codec_name : '' }));
  return { duration, videos, audios };
}

export function validateProbedVideo(
  probe: VideoProbeSummary,
  limits: { maxDurationSeconds: number; maxResolution: number; errorPrefix: string },
): void {
  if (!Number.isFinite(probe.duration) || probe.duration <= 0 || probe.duration > limits.maxDurationSeconds) {
    throw new PluginExecutionError(`${limits.errorPrefix}_DURATION_LIMIT`);
  }
  if (!probe.videos.length || probe.audios.some(audio => audio.codec !== 'aac')) {
    throw new PluginExecutionError(`${limits.errorPrefix}_MEDIA_FORMAT_UNSUPPORTED`);
  }
  for (const video of probe.videos) {
    if (
      video.codec !== 'h264'
      || !Number.isSafeInteger(video.width)
      || !Number.isSafeInteger(video.height)
      || video.width <= 0
      || video.height <= 0
      || Math.min(video.width, video.height) > limits.maxResolution
      || Math.max(video.width, video.height) > limits.maxResolution * 4
    ) {
      throw new PluginExecutionError(`${limits.errorPrefix}_MEDIA_FORMAT_UNSUPPORTED`);
    }
  }
}

export async function resolveRenderScript(metaUrl: string, relativeScript: string, srcFallback: string): Promise<string> {
  const deployed = fileURLToPath(new URL(relativeScript, metaUrl));
  try {
    await lstat(deployed);
    return deployed;
  } catch {
    return fileURLToPath(new URL(srcFallback, metaUrl));
  }
}

export async function renderCardImages(
  scriptPath: string,
  payload: Record<string, unknown>,
  workspace: string,
  options: {
    maxPages: number;
    maxBytes: number;
    maxTotalBytes?: number;
    timeoutMs: number;
    env: NodeJS.ProcessEnv;
    signal: AbortSignal;
    errorPrefix: string;
    run?: PluginProcessRunner;
  },
): Promise<{ files: NonNullable<PluginExecution['files']>; truncated: boolean }> {
  const requestPath = resolve(workspace, 'render.json');
  await writeFile(requestPath, JSON.stringify(payload), { mode: 0o600, signal: options.signal });
  const runner = options.run ?? createProcessRunner({
    errorCode: `${options.errorPrefix}_RENDER_FAILED`,
    timeoutCode: `${options.errorPrefix}_TIMEOUT`,
    maxStdoutBytes: 64 * 1024,
  });
  const raw = await renderLimited(
    () => runner('python3', [scriptPath, 'render', requestPath], {
      cwd: workspace,
      env: options.env.HOME !== undefined ? renderEnvironment(workspace) : options.env,
      signal: options.signal,
      timeoutMs: Math.min(options.timeoutMs, 30_000),
    }),
    options.signal,
  );
  const parsed = asObject(JSON.parse(raw));
  if (
    !Array.isArray(parsed.files)
    || !parsed.files.length
    || parsed.files.length > options.maxPages
    || new Set(parsed.files).size !== parsed.files.length
  ) {
    throw new PluginExecutionError(`${options.errorPrefix}_RENDER_INVALID`);
  }
  const files: NonNullable<PluginExecution['files']> = [];
  let remaining = options.maxTotalBytes ?? Infinity;
  for (let index = 0; index < parsed.files.length; index++) {
    options.signal.throwIfAborted();
    const key = `card-${index}`;
    const expectedName = `${key}.png`;
    if (parsed.files[index] !== expectedName) {
      throw new PluginExecutionError(`${options.errorPrefix}_RENDER_INVALID`);
    }
    const filePath = join(workspace, expectedName);
    const info = await stat(filePath);
    if (!info.isFile() || info.size < 16 || info.size > Math.min(options.maxBytes, remaining)) {
      throw new PluginExecutionError(`${options.errorPrefix}_RENDER_LIMIT`);
    }
    const bytes = await readFile(filePath, { signal: options.signal });
    if (imageExtension(bytes) !== 'png') {
      throw new PluginExecutionError(`${options.errorPrefix}_RENDER_INVALID`);
    }
    files.push({ key, path: filePath, type: 'image', role: 'presentation' });
    if (Number.isFinite(remaining)) remaining -= info.size;
  }
  return { files, truncated: parsed.truncated === true };
}
