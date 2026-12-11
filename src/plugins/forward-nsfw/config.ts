import type { PluginSettings } from '../../plugin-system/contracts.js';
import { schemaDefaults, validateSchemaConfig } from '../../plugin-system/config.js';

export interface ForwardNsfwConfig extends PluginSettings {
  minImages: number;
  maxImages: number;
  nsfwThresholdPercent: number;
  baseUrl: string;
  model: string;
  apiKey?: string;
  timeoutSeconds: number;
  instructions: string;
  warningText: string;
}

export const FORWARD_NSFW_DEFAULTS: ForwardNsfwConfig = schemaDefaults<ForwardNsfwConfig>('forward-nsfw');

export function validateForwardNsfwConfig(input: unknown, current: ForwardNsfwConfig = FORWARD_NSFW_DEFAULTS): ForwardNsfwConfig {
  const value = validateSchemaConfig<ForwardNsfwConfig>('forward-nsfw', input, current, {
    label: '转发图片检查',
    secretMaxLength: 4096,
  });
  let url: URL;
  try { url = new URL(value.baseUrl.trim()); } catch { throw new Error('Jev Base URL 无效'); }
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.search || url.hash || /\/systemone\/*$/u.test(url.pathname)) {
    throw new Error('Jev Base URL 应为不含鉴权信息、查询参数和 /systemone 的 HTTP(S) API 根路径');
  }
  value.baseUrl = url.toString().replace(/\/+$/u, '');
  if (!value.model.trim() || value.model.length > 200 || /[\r\n\0]/u.test(value.model)) throw new Error('Jev Model 无效');
  value.model = value.model.trim();
  if (value.instructions.length > 8000 || /\0/u.test(value.instructions)) throw new Error('补充判断说明应为最多 8000 字符的文字');
  if (!value.warningText.trim() || value.warningText.length > 1000 || /\0/u.test(value.warningText)) throw new Error('提醒文案应为 1～1000 字符的文字');
  value.instructions = value.instructions.trim();
  value.warningText = value.warningText.trim();
  return value;
}
