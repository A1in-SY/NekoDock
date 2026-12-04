import { inflateRawSync } from 'node:zlib';
import { STICKER_LIMITS, type StickerRecord } from './sticker-contract.js';
import { inspectSticker } from './sticker-package.js';

const crcTable = Array.from({ length: 256 }, (_, i) => {
  let c = i;
  for (let n = 0; n < 8; n++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  return c >>> 0;
});

function crc32(data: Buffer): number {
  let value = 0xffffffff;
  for (const byte of data) value = crcTable[(value ^ byte) & 255]! ^ (value >>> 8);
  return (value ^ 0xffffffff) >>> 0;
}

function safePath(value: string): string {
  if (!value || value.includes('\0') || value.startsWith('/') || value.includes('\\')
    || /^[A-Za-z]:/.test(value) || value.split('/').some(p => p === '..' || p === '.') || value.length > 512) {
    throw new Error('表情包 ZIP 包含不安全的文件路径');
  }
  return value;
}

function isArchiveJunk(name: string): boolean {
  const parts = name.split('/');
  const base = parts.at(-1) ?? '';
  return parts.includes('__MACOSX') || base === '.DS_Store' || base.startsWith('._');
}

export function extractStickerZip(buffer: Buffer): Array<Record<string, unknown>> {
  if (!Buffer.isBuffer(buffer) || buffer.length < 22 || buffer.length > STICKER_LIMITS.maxZipBytes) {
    throw new Error('表情包 ZIP 必须非空且不超过 50 MiB');
  }
  let eocd = -1;
  for (let i = buffer.length - 22; i >= Math.max(0, buffer.length - 65557); i--) {
    if (buffer.readUInt32LE(i) === 0x06054b50 && i + 22 + buffer.readUInt16LE(i + 20) === buffer.length) {
      eocd = i;
      break;
    }
  }
  if (eocd < 0) throw new Error('表情包 ZIP 目录无效');
  const entries = buffer.readUInt16LE(eocd + 10);
  const cdSize = buffer.readUInt32LE(eocd + 12);
  const cd = buffer.readUInt32LE(eocd + 16);
  if (buffer.readUInt16LE(eocd + 4) || buffer.readUInt16LE(eocd + 6)
    || entries !== buffer.readUInt16LE(eocd + 8) || entries === 65535
    || entries > STICKER_LIMITS.maxZipEntries || cd + cdSize !== eocd) {
    throw new Error('表情包 ZIP 不支持分卷、Zip64 或过多条目');
  }
  const files = new Map<string, Buffer>();
  let cursor = cd, total = 0;
  for (let n = 0; n < entries; n++) {
    if (cursor + 46 > eocd || buffer.readUInt32LE(cursor) !== 0x02014b50) throw new Error('表情包 ZIP 条目损坏');
    const flags = buffer.readUInt16LE(cursor + 8);
    const method = buffer.readUInt16LE(cursor + 10);
    const crc = buffer.readUInt32LE(cursor + 16);
    const compressed = buffer.readUInt32LE(cursor + 20);
    const size = buffer.readUInt32LE(cursor + 24);
    const nameLen = buffer.readUInt16LE(cursor + 28);
    const extraLen = buffer.readUInt16LE(cursor + 30);
    const commentLen = buffer.readUInt16LE(cursor + 32);
    const attrs = buffer.readUInt32LE(cursor + 38);
    const local = buffer.readUInt32LE(cursor + 42);
    const nameEnd = cursor + 46 + nameLen;
    if (nameEnd + extraLen + commentLen > eocd) throw new Error('表情包 ZIP 条目越界');
    const name = safePath(buffer.toString('utf8', cursor + 46, nameEnd));
    cursor = nameEnd + extraLen + commentLen;
    if (flags & 1) throw new Error('表情包 ZIP 不支持加密文件');
    const mode = (attrs >>> 16) & 0o170000;
    if (mode !== 0 && mode !== 0o100000 && mode !== 0o040000) {
      throw new Error('表情包 ZIP 不允许符号链接或特殊文件');
    }
    if (name.endsWith('/') || mode === 0o040000 || isArchiveJunk(name)) continue;
    if (files.has(name)) throw new Error('表情包 ZIP 包含重复文件');
    if (size > STICKER_LIMITS.maxFileBytes || total + size > STICKER_LIMITS.maxZipBytes) {
      throw new Error('表情包 ZIP 解压后超过容量上限');
    }
    if (local + 30 > cd || buffer.readUInt32LE(local) !== 0x04034b50
      || buffer.readUInt16LE(local + 6) !== flags || buffer.readUInt16LE(local + 8) !== method) {
      throw new Error('表情包 ZIP 文件头无效');
    }
    const localNameLength = buffer.readUInt16LE(local + 26);
    const localExtra = buffer.readUInt16LE(local + 28);
    const start = local + 30 + localNameLength + localExtra;
    const end = start + compressed;
    if (end > cd || buffer.toString('utf8', local + 30, local + 30 + localNameLength) !== name) {
      throw new Error('表情包 ZIP 数据越界或文件名不一致');
    }
    let bytes: Buffer;
    try {
      if (method === 0) bytes = Buffer.from(buffer.subarray(start, end));
      else if (method === 8) bytes = inflateRawSync(buffer.subarray(start, end), { maxOutputLength: STICKER_LIMITS.maxFileBytes });
      else throw new Error();
    } catch {
      throw new Error('表情包 ZIP 解压失败或压缩方式不受支持');
    }
    if (bytes.length !== size || crc32(bytes) !== crc) throw new Error('表情包 ZIP 大小或校验和无效');
    files.set(name, bytes);
    total += bytes.length;
  }
  if (cursor !== cd + cdSize) throw new Error('表情包 ZIP 目录长度无效');

  const manifestEntry = [...files].find(([name]) => name === 'manifest.json' || name.endsWith('/manifest.json'));
  let manifest: Array<Record<string, unknown>> = [];
  if (manifestEntry) {
    try {
      const parsed: unknown = JSON.parse(manifestEntry[1].toString('utf8'));
      const items = Array.isArray(parsed) ? parsed : parsed && typeof parsed === 'object' ? (parsed as { stickers: unknown }).stickers : null;
      if (!Array.isArray(items) || items.length > 100 || items.some(x => !x || typeof x !== 'object' || Array.isArray(x))) throw new Error();
      manifest = items as Array<Record<string, unknown>>;
    } catch {
      throw new Error('表情包 ZIP manifest.json 必须是数组或 {stickers: [...]}');
    }
    files.delete(manifestEntry[0]);
  }
  if (!files.size || files.size > STICKER_LIMITS.maxImportCount) {
    throw new Error('表情包 ZIP 必须包含 1 至 100 张图片');
  }

  const result: Array<Record<string, unknown>> = [];
  for (const [name, bytes] of files) {
    const media = inspectSticker(bytes);
    const extension = name.split('.').at(-1)?.toLowerCase();
    if (!['png', 'jpg', 'jpeg', 'gif', 'webp'].includes(extension ?? '') || (extension === 'jpeg' ? 'jpg' : extension) !== media.ext) {
      throw new Error(`表情包 ZIP 文件扩展名与图片格式不匹配：${name}`);
    }
    const details = manifest.find(item => item.file === name || item.path === name || item.file === name.split('/').at(-1));
    const stem = name.split('/').at(-1)!.replace(/\.[^.]+$/, '');
    result.push({ ...details, name: details?.name ?? stem, content: bytes.toString('base64') });
  }
  return result;
}

/** Export ordinary stored ZIP entries; no executable files or filesystem paths are included. */
export function exportStickerZip(items: StickerRecord[], blob: (sha256: string) => Buffer): Buffer {
  if (!items.length || items.length > 100) throw new Error('每次导出需要选择 1 至 100 张表情包');
  const manifestData = Buffer.from(JSON.stringify({
    stickers: items.map(item => ({
      file: `${item.stickerId}.${item.ext}`,
      name: item.name,
      description: item.description,
      tags: item.tags,
      group: item.group,
      summary: item.summary,
      enabled: item.enabled,
    })),
  }, null, 2));
  const estimatedSize = manifestData.length + 22 + items.reduce((sum, item) => {
    const nameLen = Buffer.byteLength(`${item.stickerId}.${item.ext}`);
    return sum + item.sizeBytes + 76 + nameLen * 2;
  }, 76 + Buffer.byteLength('manifest.json') * 2);
  if (estimatedSize > STICKER_LIMITS.maxZipBytes) {
    throw new Error('导出 ZIP 超过 50 MiB，请缩小选择范围');
  }

  const files = items.map(item => ({ name: `${item.stickerId}.${item.ext}`, data: blob(item.sha256) }));
  files.push({ name: 'manifest.json', data: manifestData });
  const chunks: Buffer[] = [], central: Buffer[] = [];
  let offset = 0;
  for (const file of files) {
    const name = Buffer.from(file.name);
    const crc = crc32(file.data);
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(0x800, 6);
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(file.data.length, 18);
    local.writeUInt32LE(file.data.length, 22);
    local.writeUInt16LE(name.length, 26);
    chunks.push(local, name, file.data);

    const cd = Buffer.alloc(46);
    cd.writeUInt32LE(0x02014b50);
    cd.writeUInt16LE(20, 4);
    cd.writeUInt16LE(20, 6);
    cd.writeUInt16LE(0x800, 8);
    cd.writeUInt32LE(crc, 16);
    cd.writeUInt32LE(file.data.length, 20);
    cd.writeUInt32LE(file.data.length, 24);
    cd.writeUInt16LE(name.length, 28);
    cd.writeUInt32LE(offset, 42);
    central.push(cd, name);
    offset += 30 + name.length + file.data.length;
  }
  const directory = Buffer.concat(central);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50);
  end.writeUInt16LE(files.length, 8);
  end.writeUInt16LE(files.length, 10);
  end.writeUInt32LE(directory.length, 12);
  end.writeUInt32LE(offset, 16);
  const result = Buffer.concat([...chunks, directory, end]);
  if (result.length > STICKER_LIMITS.maxZipBytes) throw new Error('导出 ZIP 超过 50 MiB，请缩小选择范围');
  return result;
}
