import { observePluginRun } from '../../activity.js';
import { mkdtemp, mkdir, open, rm, stat } from 'node:fs/promises';
import { join } from 'node:path';
import { createNetworkClient } from '../../network.js';
import { PluginExecutionError, type PluginExecution, type PluginRunnerDefinition, type PluginRunnerJob } from '../../plugin-system/contracts.js';
import {
  MIB,
  childEnvironment,
  createProcessRunner,
  probeVideoFile,
  validateProbedVideo,
  type PluginProcessRunner,
} from '../../plugin-system/shared.js';
import { DouyinClient, createDouyinState, mediaResponse, videoCandidates, type DouyinState } from './api.js';
import { validateDouyinConfig } from './config.js';
import { douyinError } from './content.js';
import { prepareDouyinCard } from './presentation.js';
import { normalizeDouyinResource } from './recognize.js';

export { createDouyinState } from './api.js';
export interface DouyinTools {
  fetch?: typeof globalThis.fetch;
  run?: PluginProcessRunner;
  state?: DouyinState;
}

const fail = (code: string): never => { throw new PluginExecutionError(code); };
const silent = { info() {}, warn() {}, error() {} };

const defaultRun = createProcessRunner({
  errorCode: 'DOUYIN_MEDIA_INSPECTION_FAILED',
  timeoutCode: 'DOUYIN_TIMEOUT',
});

async function download(response: Response, path: string, maxBytes: number, signal: AbortSignal): Promise<void> {
  const length = Number(response.headers.get('content-length'));
  if (Number.isFinite(length) && length > maxBytes) {
    await response.body?.cancel();
    return fail('DOUYIN_MEDIA_TOO_LARGE');
  }
  if (response.status !== 200 || response.headers.has('content-range') || !/^video\/(?:mp4|quicktime)(?:;|$)/iu.test(response.headers.get('content-type') ?? '')) {
    await response.body?.cancel();
    return fail('DOUYIN_MEDIA_FORMAT_UNSUPPORTED');
  }
  const reader = response.body?.getReader();
  if (!reader) return fail('DOUYIN_MEDIA_UNAVAILABLE');
  const file = await open(path, 'w', 0o600);
  let size = 0;
  let prefix = Buffer.alloc(0);
  const onAbort = () => { void reader.cancel().catch(() => {}); };
  signal.addEventListener('abort', onAbort, { once: true });
  try {
    while (true) {
      signal.throwIfAborted();
      const next = await reader.read();
      if (next.done) break;
      const bytes = Buffer.from(next.value);
      size += bytes.length;
      if (size > maxBytes) return fail('DOUYIN_MEDIA_TOO_LARGE');
      if (prefix.length < 16) prefix = Buffer.concat([prefix, bytes.subarray(0, 16 - prefix.length)]);
      let position = 0;
      while (position < bytes.length) {
        const written = await file.write(bytes, position, bytes.length - position);
        if (!written.bytesWritten) return fail('DOUYIN_MEDIA_UNAVAILABLE');
        position += written.bytesWritten;
      }
    }
    signal.throwIfAborted();
    if (size < 12 || prefix.toString('ascii', 4, 8) !== 'ftyp' || (Number.isFinite(length) && length > 0 && length !== size)) {
      return fail('DOUYIN_MEDIA_FORMAT_UNSUPPORTED');
    }
    await file.sync();
  } finally {
    signal.removeEventListener('abort', onAbort);
    await file.close();
    await reader.cancel().catch(() => {});
    reader.releaseLock();
  }
}

export async function executeDouyinJob(job: PluginRunnerJob, root: string, signal: AbortSignal, tools: DouyinTools = {}): Promise<PluginExecution> {
  const resource = normalizeDouyinResource(job.resource.url);
  if (!resource || resource.kind !== job.resource.kind || resource.id !== job.resource.id) return fail('DOUYIN_INVALID_URL');
  const config = validateDouyinConfig(job.config);
  if (!Number.isFinite(job.expiresAt) || job.expiresAt <= Date.now()) return fail('DOUYIN_TIMEOUT');
  if (!['resolve', 'download', 'prepare'].includes(job.operation)) return fail('DOUYIN_OPERATION_UNSUPPORTED');
  await mkdir(root, { recursive: true, mode: 0o700 });
  const directory = await mkdtemp(join(root, 'job-'));
  const cleanup = () => rm(directory, { recursive: true, force: true });
  const network = createNetworkClient(job.networkProxy, silent, 'plugins');
  const fetcher = tools.fetch ?? network.fetch;
  const execute = observePluginRun(tools.run ?? defaultRun);
  const timeout = Math.min(config.timeoutSeconds * 1000, Math.max(1, job.expiresAt - Date.now()));
  const combined = AbortSignal.any([signal, AbortSignal.timeout(timeout)]);
  const env = childEnvironment(directory, job.networkProxy);
  // Shared visitor registration owns its pool so cancelling this job cannot close
  // a connection still used by another waiter for the same instance and route.
  const client = new DouyinClient(
    fetcher,
    job.botId,
    job.networkProxy,
    tools.state,
    tools.fetch ? () => ({ fetch: fetcher, close: async () => {} }) : () => createNetworkClient(job.networkProxy, silent, 'plugins'),
  );
  try {
    if (job.operation === 'prepare') {
      let info;
      try { info = await client.info(resource, combined); }
      catch { combined.throwIfAborted(); }
      const prepared = await prepareDouyinCard({ ...job, resource, config }, directory, info, fetcher, execute, env, combined);
      await network.close();
      return { ...prepared, cleanup };
    }
    const info = await client.info(resource, combined);
    if (job.operation === 'resolve') {
      await network.close();
      return { content: structuredClone(info.content), cleanup };
    }
    if (
      !job.content
      || job.content.resourceId !== info.content.resourceId
      || job.content.durationSeconds === undefined
      || job.content.durationSeconds <= 0
      || job.content.durationSeconds > config.videoMaxDurationSeconds
      || info.content.durationSeconds === undefined
      || info.content.durationSeconds <= 0
      || info.content.durationSeconds > config.videoMaxDurationSeconds
    ) {
      return fail('DOUYIN_DURATION_LIMIT');
    }
    const path = join(directory, 'video.mp4');
    const maxBytes = config.videoMaxMiB * MIB;
    const candidates = videoCandidates(info, config.videoMaxResolution, maxBytes);
    let last: unknown = new PluginExecutionError('DOUYIN_MEDIA_FORMAT_UNSUPPORTED');
    for (const url of candidates) {
      combined.throwIfAborted();
      try {
        await download(await mediaResponse(url, fetcher, combined), path, maxBytes, combined);
        const file = await stat(path);
        if (!file.isFile() || file.size < 12 || file.size > maxBytes) return fail('DOUYIN_MEDIA_TOO_LARGE');
        const probe = await probeVideoFile(path, { cwd: directory, env, signal: combined, errorPrefix: 'DOUYIN', run: execute });
        validateProbedVideo(probe, {
          maxDurationSeconds: config.videoMaxDurationSeconds,
          maxResolution: config.videoMaxResolution,
          errorPrefix: 'DOUYIN',
        });
        await network.close();
        return { file: path, cleanup };
      } catch (error) {
        combined.throwIfAborted();
        last = error;
        await rm(path, { force: true });
        if (
          error instanceof PluginExecutionError
          && !['DOUYIN_MEDIA_FORMAT_UNSUPPORTED', 'DOUYIN_MEDIA_UNAVAILABLE', 'DOUYIN_NOT_FOUND', 'DOUYIN_MEDIA_INSPECTION_FAILED', 'DOUYIN_MEDIA_TOO_LARGE'].includes(error.code)
        ) {
          throw error;
        }
      }
    }
    throw last;
  } catch (error) {
    await network.close();
    await cleanup();
    throw douyinError(error);
  }
}

export const runnerDefinition: PluginRunnerDefinition = { execute: executeDouyinJob };
