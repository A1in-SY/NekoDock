import type { PluginResource } from '../../plugin-system/contracts.js';

export interface BilibiliConfig extends Record<string, unknown> {
  videoEnhance: boolean;
  videoDisplay: 'off' | 'card';
  videoAutoSend: boolean;
  videoSubtitles: boolean;
  postEnhance: boolean;
  postDisplay: 'off' | 'original' | 'card';
  liveEnhance: boolean;
  liveDisplay: 'off' | 'original' | 'card';
  videoMaxDurationSeconds: number;
  videoMaxResolution: number;
  videoMaxMiB: number;
  postMaxImages: number;
  timeoutSeconds: number;
  cookie?: string;
}

export interface BilibiliResource extends PluginResource {
  kind: 'video' | 'post' | 'live' | 'short';
  part?: number;
}
