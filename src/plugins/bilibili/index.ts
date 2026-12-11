import type { ContentPluginDefinition, PluginContent, PluginManifest } from '../../plugin-system/contracts.js';
import { MIB } from '../../plugin-system/shared.js';
import { BILIBILI_DEFAULTS, validateBilibiliConfig } from './config.js';
import { bilibiliResources, matchBilibiliCommand, normalizeBilibiliResource } from './recognize.js';
import { contentText, pluginErrorText, validatePluginContent } from './content.js';

function hasSourceImages(content: PluginContent): boolean {
  if (content.type === 'live') return Boolean(content.live?.preview || content.live?.cover);
  const direct = content.blocks?.some(block => block.type === 'image') ?? false;
  return direct || (content.original ? hasSourceImages(content.original) : false);
}

export default function createPlugin(manifest: PluginManifest): ContentPluginDefinition {
  return {
    kind: 'content',
    manifest,
    defaults: BILIBILI_DEFAULTS,
    validateConfig: (input, current) => validateBilibiliConfig(input, current ? validateBilibiliConfig(current) : undefined),
    match: bilibiliResources,
    command: matchBilibiliCommand,
    commandName: command => manifest.commands.find(item => item.name.split(/\s+/u).at(-1) === command)?.name ?? command,
    validateContent: (value, source) => {
      const normalized = normalizeBilibiliResource(source.url);
      if (!normalized) throw new Error('插件链接无效');
      return validatePluginContent(value, normalized);
    },
    contentText,
    errorText: pluginErrorText,
    failureContent: (source, error) => ({
      type: source.kind === 'post' ? 'post' : source.kind === 'live' ? 'live' : 'video',
      platform: 'bilibili',
      resourceId: source.id,
      url: source.url,
      title: (source.title ?? (source.kind === 'live' ? '哔哩哔哩直播间' : source.kind === 'post' ? '哔哩哔哩动态' : '哔哩哔哩视频')).slice(0, 500),
      ...(source.part ? { part: source.part } : {}),
      retrieval: { status: 'partial', error },
      ...(source.kind === 'video' ? { subtitle: { status: error === 'BILIBILI_LOGIN_REQUIRED' ? 'login_required' as const : 'failed' as const } } : {}),
    }),
    shouldProcess(config, resource) {
      const s = validateBilibiliConfig(config);
      if (resource?.kind === 'video') return s.videoEnhance || s.videoAutoSend || s.videoDisplay !== 'off';
      if (resource?.kind === 'post') return s.postEnhance || s.postDisplay !== 'off';
      if (resource?.kind === 'live') return s.liveEnhance || s.liveDisplay !== 'off';
      return s.videoEnhance || s.videoAutoSend || s.videoDisplay !== 'off'
        || s.postEnhance || s.postDisplay !== 'off'
        || s.liveEnhance || s.liveDisplay !== 'off';
    },
    policy(config) {
      const s = validateBilibiliConfig(config);
      return { timeoutSeconds: s.timeoutSeconds, maxAssetBytes: s.videoMaxMiB * MIB };
    },
    summarize(source, content) {
      const r = normalizeBilibiliResource(content?.url ?? source?.url ?? '');
      if (!r) return;
      return {
        id: r.id,
        url: r.url,
        ...(r.part ? { part: r.part } : {}),
        ...(content?.title ?? source?.title ? { title: (content?.title ?? source?.title)!.slice(0, 500) } : {}),
        ...(content?.author ? { author: content.author.slice(0, 500) } : {}),
      };
    },
    missingResourceText: '请提供哔哩哔哩视频、动态或直播链接，或引用此前的分享。',
    afterResolve(command, source, config, content) {
      const s = validateBilibiliConfig(config);
      if (content.type === 'video') {
        const withinDuration = content.durationSeconds !== undefined && content.durationSeconds > 0 && content.durationSeconds <= s.videoMaxDurationSeconds;
        return {
          provideContext: s.videoEnhance || command !== 'share',
          ...(command === 'info' ? { replyText: contentText(content) } : {}),
          ...(command === 'share' && s.videoDisplay === 'card' ? { prepare: { mode: 'card' as const, provideContext: s.videoEnhance } } : {}),
          ...(command === 'download' || (command === 'share' && s.videoAutoSend)
            ? withinDuration
              ? { download: { ...source, kind: 'video', url: content.url, id: content.resourceId, title: content.title } }
              : command === 'download'
                ? { replyText: content.durationSeconds === undefined ? '未能确认视频时长，暂不下载。' : '视频时长超过本实例配置的上限。' }
                : {}
            : {}),
        };
      }
      if (command === 'download') {
        return { provideContext: false, replyText: '下载指令仅支持视频；动态和直播可使用 /bili info 查询资料。' };
      }
      const enhance = content.type === 'post' ? s.postEnhance : s.liveEnhance;
      const display = content.type === 'post' ? s.postDisplay : s.liveDisplay;
      const provideContext = enhance || command === 'info';
      const mode = command === 'share' && display !== 'off' ? display : 'none' as const;
      const needsPrepare = mode !== 'none' || (provideContext && hasSourceImages(content));
      return {
        provideContext,
        ...(command === 'info' ? { replyText: contentText(content) } : {}),
        ...(needsPrepare ? { prepare: { mode, provideContext } } : {}),
      };
    },
  };
}
