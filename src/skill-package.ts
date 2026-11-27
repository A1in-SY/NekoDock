import { createHash } from 'node:crypto';
import { lstat, readdir, readFile } from 'node:fs/promises';
import { join, relative } from 'node:path';
import {
  SKILL_LIMITS,
  type NormalizedSkillFile,
  type SkillDiagnostic,
  type SkillFile,
} from './skill-contract.js';
import { workspacePath } from './pi-tools.js';

const SKILL_NAME_RE = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
const SCRIPT_EXT_RE = /\.(?:py|sh|bash|zsh|js|mjs|cjs|ts|rb|pl|ps1)$/i;
const IGNORED_PATH_SEGMENTS = new Set(['.git', 'node_modules', '__pycache__', '.venv', '__MACOSX']);

export interface ParsedSkillFrontmatter {
  frontmatter: Record<string, string | boolean | Record<string, string>>;
  body: string;
}

export interface ValidatedSkillBundle {
  name: string;
  description: string;
  disableModelInvocation: boolean;
  hasScripts: boolean;
  fileCount: number;
  totalBytes: number;
  contentHash: string;
  diagnostics: SkillDiagnostic[];
  files: NormalizedSkillFile[];
}

export function isIgnoredSkillPath(rawPath: string): boolean {
  const cleaned = rawPath.replaceAll('\\', '/').replace(/^\/+/, '').replace(/\/+$/, '');
  if (!cleaned) return true;
  const parts = cleaned.split('/').filter(Boolean);
  return parts.some(part => IGNORED_PATH_SEGMENTS.has(part) || part === '.DS_Store');
}

export function normalizeSkillPath(rawPath: string): string {
  if (typeof rawPath !== 'string' || !rawPath.trim()) throw new Error('技能文件路径不能为空');
  if (/[\x00-\x1f\x7f]/u.test(rawPath)) throw new Error('技能文件路径包含无效控制字符');
  const slash = rawPath.trim().replaceAll('\\', '/');
  if (slash.startsWith('/') || /^[a-zA-Z]:/.test(slash)) {
    throw new Error(`技能文件路径不能为绝对路径：${rawPath}`);
  }
  const segments = slash.split('/');
  if (segments.some(seg => !seg || seg === '.' || seg === '..')) {
    throw new Error(`技能文件路径无效：${rawPath}`);
  }
  if (segments.some(seg => IGNORED_PATH_SEGMENTS.has(seg) || seg === '.DS_Store')) {
    throw new Error(`技能文件路径包含保留或系统目录：${rawPath}`);
  }
  return segments.join('/');
}

export function isScriptPath(path: string): boolean {
  return path.startsWith('scripts/') || SCRIPT_EXT_RE.test(path);
}

export function isBinaryBuffer(buffer: Buffer): boolean {
  if (buffer.includes(0)) return true;
  try {
    new TextDecoder('utf-8', { fatal: true }).decode(buffer);
    return false;
  } catch {
    return true;
  }
}

function unquoteYaml(value: string): string {
  const trimmed = value.trim();
  if (trimmed.length >= 2 && trimmed.startsWith('"') && trimmed.endsWith('"')) {
    return trimmed
      .slice(1, -1)
      .replace(/\\n/g, '\n')
      .replace(/\\r/g, '\r')
      .replace(/\\t/g, '\t')
      .replace(/\\"/g, '"')
      .replace(/\\\\/g, '\\');
  }
  if (trimmed.length >= 2 && trimmed.startsWith("'") && trimmed.endsWith("'")) {
    return trimmed.slice(1, -1).replace(/''/g, "'");
  }
  return trimmed;
}

export function parseSkillFrontmatter(markdown: string): ParsedSkillFrontmatter {
  const normalized = markdown.replace(/^\uFEFF/, '').replace(/\r\n/g, '\n');
  if (!normalized.startsWith('---\n')) {
    throw new Error('SKILL.md 缺少 YAML frontmatter（须以 --- 开头）');
  }
  const endMarker = normalized.indexOf('\n---\n', 4);
  const eofMarker = normalized.endsWith('\n---') ? normalized.length - 4 : -1;
  const endIndex = endMarker !== -1 ? endMarker : eofMarker;
  if (endIndex === -1) {
    throw new Error('SKILL.md frontmatter 未以 --- 结束');
  }
  const yamlBlock = normalized.slice(4, endIndex);
  const body = endMarker !== -1 ? normalized.slice(endMarker + 5) : '';

  const frontmatter: Record<string, string | boolean | Record<string, string>> = {};
  const lines = yamlBlock.split('\n');
  let i = 0;
  while (i < lines.length) {
    const line = lines[i]!;
    i++;
    if (!line.trim() || line.trim().startsWith('#')) continue;
    const match = /^([A-Za-z0-9_-]+)\s*:\s*(.*)$/.exec(line);
    if (!match) continue;
    const key = match[1]!;
    const rawRest = match[2]!.trim();

    if (rawRest === '|' || rawRest === '|-' || rawRest === '>' || rawRest === '>-') {
      const blockLines: string[] = [];
      let indent: number | null = null;
      while (i < lines.length) {
        const nextLine = lines[i]!;
        if (nextLine.trim() === '') {
          blockLines.push('');
          i++;
          continue;
        }
        const leading = /^(\s+)/.exec(nextLine)?.[1]?.length ?? 0;
        if (leading === 0) break;
        if (indent === null) indent = leading;
        blockLines.push(nextLine.slice(Math.min(indent, leading)));
        i++;
      }
      const joined = rawRest.startsWith('>')
        ? blockLines.map(l => l.trim()).filter(Boolean).join(' ')
        : blockLines.join('\n').trimEnd();
      frontmatter[key] = joined;
      continue;
    }

    if (rawRest === '' && key === 'metadata') {
      const nested: Record<string, string> = {};
      while (i < lines.length) {
        const nextLine = lines[i]!;
        if (!nextLine.trim()) {
          i++;
          continue;
        }
        if (!/^\s+/.test(nextLine)) break;
        const sub = /^\s+([A-Za-z0-9_.-]+)\s*:\s*(.*)$/.exec(nextLine);
        if (sub) nested[sub[1]!] = unquoteYaml(sub[2]!);
        i++;
      }
      frontmatter[key] = nested;
      continue;
    }

    if (rawRest === 'true') frontmatter[key] = true;
    else if (rawRest === 'false') frontmatter[key] = false;
    else frontmatter[key] = unquoteYaml(rawRest);
  }

  return { frontmatter, body };
}

export function validateSkillBundle(inputFiles: SkillFile[]): ValidatedSkillBundle {
  if (!Array.isArray(inputFiles) || inputFiles.length === 0) {
    throw new Error('技能必须至少包含 SKILL.md');
  }
  if (inputFiles.length > SKILL_LIMITS.maxFiles) {
    throw new Error(`技能文件数量不能超过 ${SKILL_LIMITS.maxFiles} 个`);
  }

  const seenPaths = new Set<string>();
  const normalizedFiles: NormalizedSkillFile[] = [];
  let totalBytes = 0;

  for (const item of inputFiles) {
    if (!item || typeof item !== 'object') throw new Error('技能文件条目无效');
    const path = normalizeSkillPath(item.path);
    const lower = path.toLowerCase();
    if (seenPaths.has(lower)) throw new Error(`技能文件路径重复：${path}`);
    seenPaths.add(lower);

    const encoding = item.encoding ?? 'utf8';
    if (encoding !== 'utf8' && encoding !== 'base64') throw new Error(`技能文件编码无效：${path}`);
    if (typeof item.content !== 'string') throw new Error(`技能文件内容无效：${path}`);

    let bytes: Buffer;
    if (encoding === 'base64') {
      const clean = item.content.replace(/\s+/g, '');
      bytes = Buffer.from(clean, 'base64');
      if (clean.length > 0 && bytes.length === 0) throw new Error(`技能文件 base64 内容无效：${path}`);
    } else {
      bytes = Buffer.from(item.content, 'utf8');
    }

    if (bytes.length > SKILL_LIMITS.maxFileBytes) {
      throw new Error(`技能文件 ${path} 不能超过 512 KiB`);
    }
    totalBytes += bytes.length;
    if (totalBytes > SKILL_LIMITS.maxTotalBytes) {
      throw new Error('技能总大小不能超过 2 MiB');
    }

    normalizedFiles.push({
      path,
      encoding,
      content: encoding === 'base64' ? bytes.toString('base64') : item.content,
      size: bytes.length,
      sha256: createHash('sha256').update(bytes).digest('hex'),
    });
  }

  normalizedFiles.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));

  const skillMd = normalizedFiles.find(file => file.path === 'SKILL.md');
  if (!skillMd) throw new Error('技能必须包含根目录 SKILL.md');
  if (skillMd.encoding !== 'utf8') throw new Error('SKILL.md 必须为 UTF-8 文本');

  const { frontmatter, body } = parseSkillFrontmatter(skillMd.content);
  const rawName = frontmatter.name;
  if (typeof rawName !== 'string' || !rawName.trim()) {
    throw new Error('SKILL.md frontmatter 缺少 name');
  }
  const name = rawName.trim();
  if (name.length > SKILL_LIMITS.maxNameLength || !SKILL_NAME_RE.test(name)) {
    throw new Error('技能 name 只能包含小写字母 a-z、数字 0-9 和单个连字符，且不超过 64 字符');
  }

  const rawDescription = frontmatter.description;
  if (typeof rawDescription !== 'string' || !rawDescription.trim()) {
    throw new Error('SKILL.md frontmatter 缺少 description');
  }
  const description = rawDescription.trim();
  if (description.length > SKILL_LIMITS.maxDescriptionLength) {
    throw new Error(`技能 description 不能超过 ${SKILL_LIMITS.maxDescriptionLength} 字符`);
  }

  const disableModelInvocation = frontmatter['disable-model-invocation'] === true;
  const diagnostics: SkillDiagnostic[] = [];
  if (description.length > 300) {
    diagnostics.push({
      type: 'warning',
      message: `description 较长（${description.length} 字符），建议控制在 300 字符以内以减少系统提示词开销`,
      path: 'SKILL.md',
    });
  }
  if (!body.trim()) {
    diagnostics.push({
      type: 'warning',
      message: 'SKILL.md 正文为空，模型加载技能后将缺少具体操作指引',
      path: 'SKILL.md',
    });
  }
  if (disableModelInvocation) {
    diagnostics.push({
      type: 'warning',
      message: '已设置 disable-model-invocation: true，且当前未开启 /skill 指令，该技能不会自动向模型展示',
      path: 'SKILL.md',
    });
  }

  const hasScripts = normalizedFiles.some(file => isScriptPath(file.path));
  for (const file of normalizedFiles) {
    if (isScriptPath(file.path) && file.size === 0) {
      diagnostics.push({ type: 'warning', message: '脚本文件为空', path: file.path });
    }
  }

  const hashInput = normalizedFiles.map(file => `${file.path}\0${file.sha256}\n`).join('');
  const contentHash = createHash('sha256').update(hashInput).digest('hex');

  return {
    name,
    description,
    disableModelInvocation,
    hasScripts,
    fileCount: normalizedFiles.length,
    totalBytes,
    contentHash,
    diagnostics,
    files: normalizedFiles,
  };
}

export function computeSnapshotHash(items: Array<{ id: string; revision: number; contentHash: string }>): string {
  if (items.length === 0) return 'empty';
  const lines = [...items]
    .sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
    .map(item => `${item.id}:${item.revision}:${item.contentHash}\n`)
    .join('');
  return createHash('sha256').update(lines).digest('hex');
}

export async function readWorkspaceSkillDir(workspace: string, relativeDir: string): Promise<SkillFile[]> {
  if (typeof relativeDir !== 'string' || !relativeDir.trim()) {
    throw new Error('技能草稿目录路径无效');
  }
  const rootDir = await workspacePath(workspace, relativeDir.trim());
  const rootStat = await lstat(rootDir);
  if (rootStat.isSymbolicLink() || !rootStat.isDirectory()) {
    throw new Error('技能草稿路径必须为工作区内的普通目录');
  }

  const files: SkillFile[] = [];
  let totalBytes = 0;

  async function walk(currentDir: string): Promise<void> {
    const entries = await readdir(currentDir, { withFileTypes: true });
    for (const entry of entries) {
      const fullPath = join(currentDir, entry.name);
      const rel = relative(rootDir, fullPath).replaceAll('\\', '/');
      if (isIgnoredSkillPath(rel)) continue;

      const info = await lstat(fullPath);
      if (info.isSymbolicLink()) {
        throw new Error(`技能目录不能包含符号链接：${rel}`);
      }
      if (info.isDirectory()) {
        await walk(fullPath);
        continue;
      }
      if (!info.isFile()) {
        throw new Error(`技能目录包含不支持的文件类型：${rel}`);
      }
      if (files.length >= SKILL_LIMITS.maxFiles) {
        throw new Error(`技能文件数量不能超过 ${SKILL_LIMITS.maxFiles} 个`);
      }
      if (info.size > SKILL_LIMITS.maxFileBytes) {
        throw new Error(`技能文件 ${rel} 不能超过 512 KiB`);
      }
      totalBytes += info.size;
      if (totalBytes > SKILL_LIMITS.maxTotalBytes) {
        throw new Error('技能总大小不能超过 2 MiB');
      }
      const bytes = await readFile(fullPath);
      const safePath = normalizeSkillPath(rel);
      const binary = isBinaryBuffer(bytes);
      files.push({
        path: safePath,
        encoding: binary ? 'base64' : 'utf8',
        content: binary ? bytes.toString('base64') : bytes.toString('utf8'),
      });
    }
  }

  await walk(rootDir);
  if (!files.some(file => file.path === 'SKILL.md')) {
    throw new Error('技能草稿目录缺少根目录 SKILL.md');
  }
  return files;
}
