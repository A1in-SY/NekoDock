import { schemaDefaults, validateSchemaConfig } from '../../plugin-system/config.js';
import type { BilibiliConfig } from './types.js';

export const BILIBILI_DEFAULTS: BilibiliConfig = schemaDefaults<BilibiliConfig>('bilibili');

export function validateBilibiliConfig(input: unknown, current: BilibiliConfig = BILIBILI_DEFAULTS): BilibiliConfig {
  return validateSchemaConfig<BilibiliConfig>('bilibili', input, current, { label: '哔哩哔哩插件' });
}
