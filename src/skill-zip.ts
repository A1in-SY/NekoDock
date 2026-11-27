import { inflateRawSync } from 'node:zlib';
import { SKILL_LIMITS, type SkillFile } from './skill-contract.js';
import { isBinaryBuffer, isIgnoredSkillPath, normalizeSkillPath } from './skill-package.js';

const EOCD_SIGNATURE = 0x06054b50;
const CD_SIGNATURE = 0x02014b50;
const LFH_SIGNATURE = 0x04034b50;

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let i = 0; i < 256; i++) {
    let c = i;
    for (let k = 0; k < 8; k++) c = (c & 1) !== 0 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[i] = c >>> 0;
  }
  return table;
})();

function crc32(buffer: Buffer): number {
  let crc = 0xffffffff;
  for (let i = 0; i < buffer.length; i++) {
    crc = CRC_TABLE[(crc ^ buffer[i]!) & 0xff]! ^ (crc >>> 8);
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function findEocd(buffer: Buffer): number {
  const minOffset = Math.max(0, buffer.length - 65_557);
  for (let offset = buffer.length - 22; offset >= minOffset; offset--) {
    if (buffer.readUInt32LE(offset) === EOCD_SIGNATURE) {
      const commentLen = buffer.readUInt16LE(offset + 20);
      if (offset + 22 + commentLen === buffer.length) return offset;
    }
  }
  throw new Error('技能压缩包格式无效');
}

function decodeEntryName(raw: Buffer, flags: number): string {
  // Bit 11 indicates UTF-8 filename encoding; Buffer UTF-8 handles ASCII identically as well.
  void flags;
  return raw.toString('utf8');
}

/** Extract a zip archive containing one skill directory or root SKILL.md without spawning shell tools. */
export function extractSkillZip(buffer: Buffer): SkillFile[] {
  if (!Buffer.isBuffer(buffer) || buffer.length === 0) throw new Error('技能压缩包不能为空');
  if (buffer.length > SKILL_LIMITS.maxZipBytes) throw new Error('技能压缩包超过 4 MiB 上限');

  const eocdOffset = findEocd(buffer);
  const disk = buffer.readUInt16LE(eocdOffset + 4);
  const cdDisk = buffer.readUInt16LE(eocdOffset + 6);
  const entryCount = buffer.readUInt16LE(eocdOffset + 10);
  const cdSize = buffer.readUInt32LE(eocdOffset + 12);
  const cdOffset = buffer.readUInt32LE(eocdOffset + 16);
  if (disk !== 0 || cdDisk !== 0 || entryCount === 0xffff || cdOffset === 0xffffffff) {
    throw new Error('技能压缩包不支持分卷或 Zip64 格式');
  }
  if (entryCount > SKILL_LIMITS.maxRawZipEntries) {
    throw new Error(`技能压缩包条目不能超过 ${SKILL_LIMITS.maxRawZipEntries} 个`);
  }
  if (cdOffset + cdSize > eocdOffset) throw new Error('技能压缩包目录结构无效');

  interface RawEntry {
    rawName: string;
    bytes: Buffer;
  }

  const rawEntries: RawEntry[] = [];
  let cursor = cdOffset;
  let totalBytes = 0;

  for (let index = 0; index < entryCount; index++) {
    if (cursor + 46 > cdOffset + cdSize) throw new Error('技能压缩包目录条目损坏');
    if (buffer.readUInt32LE(cursor) !== CD_SIGNATURE) throw new Error('技能压缩包目录签名无效');

    const versionMadeBy = buffer.readUInt16LE(cursor + 4);
    const flags = buffer.readUInt16LE(cursor + 8);
    const method = buffer.readUInt16LE(cursor + 10);
    const expectedCrc = buffer.readUInt32LE(cursor + 16);
    const compressedSize = buffer.readUInt32LE(cursor + 20);
    const uncompressedSize = buffer.readUInt32LE(cursor + 24);
    const nameLen = buffer.readUInt16LE(cursor + 28);
    const extraLen = buffer.readUInt16LE(cursor + 30);
    const commentLen = buffer.readUInt16LE(cursor + 32);
    const externalAttr = buffer.readUInt32LE(cursor + 38);
    const localHeaderOffset = buffer.readUInt32LE(cursor + 42);

    const headerEnd = cursor + 46 + nameLen + extraLen + commentLen;
    if (headerEnd > cdOffset + cdSize) throw new Error('技能压缩包目录条目越界');
    const rawName = decodeEntryName(buffer.subarray(cursor + 46, cursor + 46 + nameLen), flags);
    cursor = headerEnd;

    if ((flags & 1) !== 0) throw new Error('技能压缩包不能包含加密文件');
    const hostSystem = versionMadeBy >> 8;
    const unixMode = (externalAttr >>> 16) & 0o170000;
    if (hostSystem === 3 && unixMode === 0o120000) {
      throw new Error('技能压缩包不能包含符号链接');
    }
    if (hostSystem === 3 && unixMode !== 0 && unixMode !== 0o100000 && unixMode !== 0o040000) {
      throw new Error('技能压缩包包含不支持的特殊文件类型');
    }

    const normalizedName = rawName.replaceAll('\\', '/');
    const isDirectory = normalizedName.endsWith('/') || (hostSystem === 3 && unixMode === 0o040000);
    if (isIgnoredSkillPath(normalizedName)) continue;
    if (isDirectory) continue;

    if (uncompressedSize > SKILL_LIMITS.maxFileBytes) {
      throw new Error(`技能文件 ${normalizedName} 超过单文件 512 KiB 上限`);
    }
    if (compressedSize > buffer.length) throw new Error('技能压缩包条目大小无效');
    if (localHeaderOffset + 30 > cdOffset || buffer.readUInt32LE(localHeaderOffset) !== LFH_SIGNATURE) {
      throw new Error('技能压缩包文件头无效');
    }

    const localNameLen = buffer.readUInt16LE(localHeaderOffset + 26);
    const localExtraLen = buffer.readUInt16LE(localHeaderOffset + 28);
    const dataStart = localHeaderOffset + 30 + localNameLen + localExtraLen;
    const dataEnd = dataStart + compressedSize;
    if (dataEnd > cdOffset) throw new Error('技能压缩包数据越界');
    const compressed = buffer.subarray(dataStart, dataEnd);

    let data: Buffer;
    if (method === 0) {
      data = Buffer.from(compressed);
    } else if (method === 8) {
      try {
        data = inflateRawSync(compressed, { maxOutputLength: SKILL_LIMITS.maxFileBytes });
      } catch {
        throw new Error(`技能文件 ${normalizedName} 解压失败或超过 512 KiB 上限`);
      }
    } else {
      throw new Error(`技能文件 ${normalizedName} 使用了不支持的压缩方式`);
    }

    if (data.length !== uncompressedSize || crc32(data) !== expectedCrc) {
      throw new Error(`技能文件 ${normalizedName} 校验和无效`);
    }
    totalBytes += data.length;
    if (totalBytes > SKILL_LIMITS.maxTotalBytes) {
      throw new Error('技能解压总大小超过 2 MiB 上限');
    }

    rawEntries.push({ rawName: normalizedName, bytes: data });
  }

  if (rawEntries.length === 0) throw new Error('技能压缩包中未找到有效文件');

  // Validate raw archive paths before any top-level folder unwrapping so `../` cannot be stripped away.
  const validatedRaw = rawEntries.map(entry => ({
    path: normalizeSkillPath(entry.rawName),
    bytes: entry.bytes,
  }));

  // Strip a single enclosing directory (e.g. my-skill/SKILL.md -> SKILL.md) if every file lives inside it.
  const firstSegments = validatedRaw.map(entry => entry.path.split('/'));
  const commonTop =
    firstSegments.every(parts => parts.length > 1 && parts[0] === firstSegments[0]![0]) &&
    !validatedRaw.some(entry => entry.path === 'SKILL.md')
      ? firstSegments[0]![0]!
      : null;

  const files: SkillFile[] = [];
  for (const entry of validatedRaw) {
    const rel = commonTop ? entry.path.slice(commonTop.length + 1) : entry.path;
    const safePath = normalizeSkillPath(rel);
    const binary = isBinaryBuffer(entry.bytes);
    files.push({
      path: safePath,
      encoding: binary ? 'base64' : 'utf8',
      content: binary ? entry.bytes.toString('base64') : entry.bytes.toString('utf8'),
    });
  }

  if (!files.some(file => file.path === 'SKILL.md')) {
    throw new Error('技能压缩包根目录缺少 SKILL.md');
  }
  return files;
}
