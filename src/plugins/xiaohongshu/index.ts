import type { ContentPluginDefinition, PluginManifest } from '../../plugin-system/contracts.js';
import { MIB, XIAOHONGSHU_DEFAULTS, validateXiaohongshuConfig } from './config.js';
import { publicXiaohongshuUrl, validateXiaohongshuContent, xiaohongshuContentText } from './content.js';
import { normalizeXiaohongshuResource, xiaohongshuResources } from './recognize.js';

export default function createPlugin(manifest: PluginManifest): ContentPluginDefinition {
  return {
    kind: 'content',
    manifest,
    defaults: XIAOHONGSHU_DEFAULTS,
    validateConfig(input, current) {
      return validateXiaohongshuConfig(input, current ? validateXiaohongshuConfig(current) : undefined);
    },
    match: xiaohongshuResources,
    command: () => undefined,
    validateContent: validateXiaohongshuContent,
    contentText: xiaohongshuContentText,
    failureContent: (source, error) => ({
      type: 'post', platform: 'xiaohongshu', resourceId: source.id, url: publicXiaohongshuUrl(source.url),
      title: '小红书笔记', retrieval: { status: 'failed', error },
    }),
    errorText: () => '小红书笔记资料获取失败，请查看原始分享。',
    missingResourceText: '请提供小红书笔记分享链接。',
    shouldProcess(config) {
      const settings = validateXiaohongshuConfig(config);
      return settings.postEnhance || settings.postDisplay !== 'off' || settings.videoEnhance || settings.videoAutoSend;
    },
    policy(config) {
      const settings = validateXiaohongshuConfig(config);
      return {
        timeoutSeconds: settings.timeoutSeconds, waitSeconds: settings.waitSeconds,
        maxAssetBytes: Math.max(settings.postMaxImageMiB, settings.videoMaxMiB) * MIB,
        cacheMaxBytes: settings.cacheMaxMiB * MIB, cacheHours: settings.cacheHours,
      };
    },
    summarize(source, content) {
      const resource = normalizeXiaohongshuResource(content?.url ?? source?.url ?? '');
      if (!resource) return;
      return { id: resource.id, url: publicXiaohongshuUrl(resource.url), title: content?.title ?? source?.title, author: content?.author };
    },
    afterResolve(_command, source, config, content) {
      if (content.retrieval.status === 'failed') return { provideContext: false };
      const settings = validateXiaohongshuConfig(config);
      const mediaResource = { ...source, id: content.resourceId };
      if (content.type === 'video') {
        const withinDuration = content.durationSeconds === undefined || content.durationSeconds <= settings.videoMaxDurationSeconds;
        return { provideContext: settings.videoEnhance, download: settings.videoAutoSend && withinDuration ? mediaResource : undefined };
      }
      const hasImages = content.blocks?.some(block => block.type === 'image');
      const prepare = settings.postDisplay !== 'off' || (settings.postEnhance && hasImages);
      return {
        provideContext: settings.postEnhance,
        ...(prepare ? {
          prepare: { mode: settings.postDisplay === 'off' ? 'none' : settings.postDisplay, provideContext: settings.postEnhance, resource: mediaResource },
        } : {}),
      };
    },
  };
}
