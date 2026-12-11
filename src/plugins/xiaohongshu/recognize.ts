import type { PluginResource } from '../../plugin-system/contracts.js';
import { extractMessageTexts } from '../../plugin-system/shared.js';

export type XiaohongshuResource = PluginResource & (
  | { kind: 'short' }
  | { kind: 'note'; noteId: string }
);

const noteHosts = new Set(['xiaohongshu.com', 'www.xiaohongshu.com', 'm.xiaohongshu.com']);
const shortHosts = new Set(['xhslink.com', 'xhslink.cn']);
const notePath = /^\/(?:explore|discovery\/item|user\/profile\/[\da-f]{24})\/([\da-f]{24})\/?$/iu;
const shortPath = /^\/(?:[amo]\/)?[a-z0-9_-]{1,80}\/?$/iu;

export function normalizeXiaohongshuResource(input: string): XiaohongshuResource | null {
  if (input.length > 4096) return null;
  try {
    const url = new URL(input);
    if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.port) return null;
    const short = shortHosts.has(url.hostname);
    const noteId = noteHosts.has(url.hostname) ? notePath.exec(url.pathname)?.[1]?.toLowerCase() : undefined;
    if (short ? !shortPath.test(url.pathname) : !noteId) return null;
    const query = new URLSearchParams();
    for (const key of ['xsec_token', 'xsec_source']) {
      const value = url.searchParams.get(key);
      if (value && value.length <= 2048 && !/[\x00-\x20\x7f]/u.test(value)) query.set(key, value);
    }
    url.protocol = 'https:';
    url.search = query.toString();
    url.hash = '';
    if (short) return { kind: 'short', id: `short:${url.hostname}:${url.pathname.replace(/\/$/u, '')}`, url: url.href };
    return { kind: 'note', noteId: noteId!, id: `note:${noteId}`, url: url.href };
  } catch {
    return null;
  }
}

export function xiaohongshuResources(event: unknown): XiaohongshuResource[] {
  const { texts } = extractMessageTexts(event);
  if (!texts.length) return [];
  const matches = texts.join('\n').slice(0, 128 * 1024).match(
    /https?:\/\/(?:(?:(?:www|m)\.)?xiaohongshu\.com|xhslink\.(?:com|cn))\/[^\s<>"'\]，。！；、）)]+/giu,
  ) ?? [];
  const resources = new Map<string, XiaohongshuResource>();
  for (const value of matches.slice(0, 32)) {
    const resource = normalizeXiaohongshuResource(value.replace(/&amp;/gu, '&').replace(/[.,!?;]+$/u, ''));
    if (!resource) continue;
    const previous = resources.get(resource.id);
    if (!previous || !new URL(previous.url).searchParams.has('xsec_token')) resources.set(resource.id, resource);
    if (resources.size >= 8) break;
  }
  return [...resources.values()];
}
