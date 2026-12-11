import { schemaDefaults, validateSchemaConfig } from '../../plugin-system/config.js';
import type { HeyboxConfig } from './types.js';

export const HEYBOX_DEFAULTS: HeyboxConfig = schemaDefaults<HeyboxConfig>('heybox');

export function validateHeyboxConfig(input: unknown, current: HeyboxConfig = HEYBOX_DEFAULTS): HeyboxConfig {
  return validateSchemaConfig<HeyboxConfig>('heybox', input, current, { label: '小黑盒插件' });
}
