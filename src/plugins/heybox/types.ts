import type { PluginResource } from '../../plugin-system/contracts.js';

export type HeyboxGameType = 'pc' | 'console' | 'mobile';
export interface HeyboxResource extends PluginResource { kind: 'game'; appId: string; gameType?: HeyboxGameType; }
export interface HeyboxPostResource extends PluginResource { kind: 'post'; postId: string; }
export type HeyboxLink = HeyboxResource | HeyboxPostResource;

export interface HeyboxConfig extends Record<string, unknown> {
  gameEnhance: boolean;
  gameDisplay: 'off' | 'card';
  gameShowPrices: boolean;
  postEnhance: boolean;
  postDisplay: 'off' | 'original' | 'card';
  postMaxImages: number;
  timeoutSeconds: number;
  cookie?: string;
}
