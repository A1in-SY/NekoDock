import type { PluginSettings } from '../../plugin-system/contracts.js';
import { schemaDefaults, validateSchemaConfig } from '../../plugin-system/config.js';
import { DEFAULT_POST_MAX_IMAGES, MIB } from '../../plugin-system/shared.js';

export { MIB };
export const POST_MAX_IMAGES = DEFAULT_POST_MAX_IMAGES;

export interface XiaohongshuConfig extends PluginSettings {
  postEnhance: boolean;
  postDisplay: 'off' | 'original' | 'card';
  videoEnhance: boolean;
  videoDisplay: 'off' | 'card';
  videoAutoSend: boolean;
  videoMaxDurationSeconds: number;
  videoMaxResolution: number;
  videoMaxMiB: number;
  postMaxImages: number;
  timeoutSeconds: number;
}

export const XIAOHONGSHU_DEFAULTS: XiaohongshuConfig = schemaDefaults<XiaohongshuConfig>('xiaohongshu');

export function validateXiaohongshuConfig(input: unknown, current: XiaohongshuConfig = XIAOHONGSHU_DEFAULTS): XiaohongshuConfig {
  return validateSchemaConfig<XiaohongshuConfig>('xiaohongshu', input, current, { label: '小红书插件' });
}
