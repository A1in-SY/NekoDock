import { pluginManifests } from './generated/catalog.js';
import type { PluginManifest, PluginSettings } from './contracts.js';

type ConfigSchema = NonNullable<PluginManifest['configSchema']>;

function requireSchema(pluginId: string): ConfigSchema {
  const schema = pluginManifests.find(plugin => plugin.id === pluginId)?.configSchema;
  if (!schema) throw new Error(`插件 ${pluginId} 缺少配置定义`);
  return schema;
}

export function schemaDefaults<T extends PluginSettings>(pluginId: string): T {
  const schema = requireSchema(pluginId);
  return Object.fromEntries(
    Object.entries(schema.properties)
      .filter(([, field]) => !field.secret && field.default !== undefined)
      .map(([key, field]) => [key, field.default]),
  ) as T;
}

export function validateSchemaConfig<T extends PluginSettings>(
  pluginId: string,
  input: unknown,
  current?: T,
  options: { label?: string; secretMaxLength?: number } = {},
): T {
  const label = options.label ?? '插件';
  const secretMaxLength = options.secretMaxLength ?? 65536;
  if (input === null || typeof input !== 'object' || Array.isArray(input)) {
    throw new Error(`${label}配置必须为对象`);
  }
  const schema = requireSchema(pluginId);
  const updates = input as Record<string, unknown>;
  for (const key of Object.keys(updates)) {
    if (!Object.hasOwn(schema.properties, key)) throw new Error(`${label}配置包含未知项目`);
  }
  const defaults = schemaDefaults<T>(pluginId);
  const result = { ...defaults, ...current, ...updates } as Record<string, unknown>;
  for (const [key, field] of Object.entries(schema.properties)) {
    const item = result[key];
    if (field.secret) {
      if (item === undefined) continue;
      if (typeof item !== 'string' || item.length > secretMaxLength || /[\r\n\0]/u.test(item)) {
        throw new Error(`${label}配置 ${field.title} 格式无效`);
      }
      const trimmed = item.trim();
      if (trimmed) result[key] = trimmed;
      else delete result[key];
      continue;
    }
    if (field.type === 'boolean') {
      if (typeof item !== 'boolean') throw new Error(`${label}开关 ${field.title} 必须为布尔值`);
    } else if (field.type === 'integer') {
      if (
        typeof item !== 'number'
        || !Number.isSafeInteger(item)
        || (field.minimum !== undefined && item < field.minimum)
        || (field.maximum !== undefined && item > field.maximum)
      ) {
        throw new Error(`${label}配置 ${key} 超出允许范围`);
      }
    } else if (field.type === 'string') {
      if (typeof item !== 'string' || (field.enum && !field.enum.includes(item))) {
        throw new Error(`${label}配置 ${key} 选项无效`);
      }
    }
  }
  return result as T;
}
