import type { PluginSettings } from '../../plugin-system/contracts.js';
import { schemaDefaults, validateSchemaConfig } from '../../plugin-system/config.js';

export interface DouyinConfig extends PluginSettings {
  videoEnhance: boolean;
  videoDisplay: 'off' | 'card';
  videoAutoSend: boolean;
  videoMaxDurationSeconds: number;
  videoMaxResolution: number;
  videoMaxMiB: number;
  timeoutSeconds: number;
}

export const DOUYIN_DEFAULTS: DouyinConfig = schemaDefaults<DouyinConfig>('douyin');

export function validateDouyinConfig(input: unknown, current: DouyinConfig = DOUYIN_DEFAULTS): DouyinConfig {
  return validateSchemaConfig<DouyinConfig>('douyin', input, current, { label: '抖音插件' });
}
