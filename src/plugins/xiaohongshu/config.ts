import type { PluginSettings } from '../../plugin-system/contracts.js';

export const MIB = 1024 * 1024;
export const POST_MAX_IMAGES = 15;

export interface XiaohongshuConfig extends PluginSettings {
  postEnhance: boolean;
  postDisplay: 'off' | 'original' | 'card';
  postMaxImages: number;
  postMaxImageMiB: number;
  videoEnhance: boolean;
  videoAutoSend: boolean;
  videoMaxDurationSeconds: number;
  videoMaxResolution: number;
  videoMaxMiB: number;
  timeoutSeconds: number;
  waitSeconds: number;
  cacheHours: number;
  cacheMaxMiB: number;
}

export const XIAOHONGSHU_DEFAULTS: XiaohongshuConfig = {
  postEnhance: true, postDisplay: 'off', postMaxImages: 9, postMaxImageMiB: 10,
  videoEnhance: true, videoAutoSend: false, videoMaxDurationSeconds: 300, videoMaxResolution: 720, videoMaxMiB: 50,
  timeoutSeconds: 120, waitSeconds: 3, cacheHours: 24, cacheMaxMiB: 1024,
};

const switches = ['postEnhance', 'videoEnhance', 'videoAutoSend'] as const;
const ranges = {
  postMaxImages: [1, POST_MAX_IMAGES], postMaxImageMiB: [1, 16], videoMaxDurationSeconds: [1, 3600],
  videoMaxResolution: [144, 1080], videoMaxMiB: [1, 256], timeoutSeconds: [10, 600], waitSeconds: [0, 30],
  cacheHours: [1, 720], cacheMaxMiB: [16, 10240],
} as const;

export function validateXiaohongshuConfig(input: unknown, current = XIAOHONGSHU_DEFAULTS): XiaohongshuConfig {
  if (input === null || typeof input !== 'object' || Array.isArray(input)) throw new Error('小红书插件配置必须为对象');
  const { postAutoSend, ...updates } = input as PluginSettings;
  if (Object.hasOwn(input, 'postAutoSend') && typeof postAutoSend !== 'boolean') throw new Error('小红书插件配置 postAutoSend 必须为布尔值');
  for (const key of Object.keys(updates)) {
    if (!Object.hasOwn(XIAOHONGSHU_DEFAULTS, key)) throw new Error('小红书插件配置包含未知项目');
  }
  const settings = { ...current, ...updates };
  if (!Object.hasOwn(updates, 'postDisplay') && typeof postAutoSend === 'boolean') {
    settings.postDisplay = postAutoSend ? 'original' : 'off';
  }
  if (!['off', 'original', 'card'].includes(settings.postDisplay)) throw new Error('小红书图文展示方式无效');
  for (const key of switches) {
    if (typeof settings[key] !== 'boolean') throw new Error(`小红书插件配置 ${key} 必须为布尔值`);
  }
  for (const key of Object.keys(ranges) as Array<keyof typeof ranges>) {
    const [min, max] = ranges[key], value = settings[key];
    if (!Number.isSafeInteger(value) || value < min || value > max) throw new Error(`小红书插件配置 ${key} 超出允许范围`);
  }
  return settings;
}
