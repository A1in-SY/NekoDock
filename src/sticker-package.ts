import { createHash } from 'node:crypto';
import { STICKER_LIMITS, type StickerMedia, type StickerRecord } from './sticker-contract.js';

export function stickerSnapshotHash(stickers: StickerRecord[]): string {
  return createHash('sha256').update(JSON.stringify([...stickers].sort((a, b) => a.stickerId.localeCompare(b.stickerId)))).digest('hex');
}

/** Parse bounded image containers rather than trusting a filename or a browser MIME header. */
export function inspectSticker(data: Buffer): StickerMedia {
  if (!Buffer.isBuffer(data) || !data.length || data.length > STICKER_LIMITS.maxFileBytes) {
    throw new Error('表情包必须为非空图片，且不能超过 5 MiB');
  }
  let width = 0, height = 0, isAnimated = false;
  let ext: StickerMedia['ext'];

  if (data.length >= 33 && data.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]))) {
    ext = 'png';
    let offset = 8, ended = false;
    if (data.readUInt32BE(8) !== 13 || data.toString('ascii', 12, 16) !== 'IHDR') throw new Error('PNG 文件头无效');
    width = data.readUInt32BE(16);
    height = data.readUInt32BE(20);
    while (offset + 12 <= data.length) {
      const length = data.readUInt32BE(offset);
      const type = data.toString('ascii', offset + 4, offset + 8);
      if (offset + length + 12 > data.length) throw new Error('PNG 数据截断');
      if (type === 'acTL') isAnimated = true;
      offset += length + 12;
      if (type === 'IEND') { ended = length === 0; break; }
    }
    if (!ended) throw new Error('PNG 数据不完整');
  } else if (data.length >= 14 && ['GIF87a', 'GIF89a'].includes(data.toString('ascii', 0, 6))) {
    ext = 'gif';
    width = data.readUInt16LE(6);
    height = data.readUInt16LE(8);
    let frames = 0;
    let offset = 13 + ((data[10]! & 0x80) ? 3 * (1 << ((data[10]! & 7) + 1)) : 0);
    let ended = false;
    const blocks = () => {
      for (;;) {
        if (offset >= data.length) throw new Error('GIF 数据截断');
        const length = data[offset++]!;
        if (!length) break;
        offset += length;
        if (offset > data.length) throw new Error('GIF 数据截断');
      }
    };
    while (offset < data.length) {
      const marker = data[offset++]!;
      if (marker === 0x3b) { ended = true; break; }
      if (marker === 0x21) { offset++; blocks(); }
      else if (marker === 0x2c) {
        if (offset + 9 > data.length) throw new Error('GIF 帧无效');
        const flags = data[offset + 8]!;
        offset += 9;
        if (flags & 0x80) offset += 3 * (1 << ((flags & 7) + 1));
        if (offset >= data.length) throw new Error('GIF 数据截断');
        offset++;
        blocks();
        frames++;
      } else {
        throw new Error('GIF 数据无效');
      }
    }
    if (!ended || !frames) throw new Error('GIF 数据不完整');
    isAnimated = frames > 1;
  } else if (data.length >= 12 && data.toString('ascii', 0, 4) === 'RIFF' && data.toString('ascii', 8, 12) === 'WEBP') {
    ext = 'webp';
    const riffSize = data.readUInt32LE(4);
    const riffEnd = 8 + riffSize;
    if (riffEnd > data.length || riffEnd + (riffSize & 1) < data.length - 1) {
      throw new Error('WebP 数据长度无效');
    }
    let offset = 12;
    let hasFrame = false;
    while (offset + 8 <= riffEnd) {
      const type = data.toString('ascii', offset, offset + 4);
      const size = data.readUInt32LE(offset + 4);
      const start = offset + 8;
      if (start + size > data.length) throw new Error('WebP 数据截断');
      if (type === 'VP8X' && size >= 10) {
        width = data.readUIntLE(start + 4, 3) + 1;
        height = data.readUIntLE(start + 7, 3) + 1;
        isAnimated = !!(data[start]! & 2);
      }
      if (type === 'VP8 ' && size >= 10) {
        if (!data.subarray(start + 3, start + 6).equals(Buffer.from([0x9d, 1, 0x2a]))) throw new Error('WebP 帧无效');
        hasFrame = true;
        if (!width) {
          width = data.readUInt16LE(start + 6) & 0x3fff;
          height = data.readUInt16LE(start + 8) & 0x3fff;
        }
      }
      if (type === 'VP8L' && size >= 5) {
        if (data[start] !== 0x2f) throw new Error('WebP 帧无效');
        hasFrame = true;
        if (!width) {
          const bits = data.readUInt32LE(start + 1);
          width = (bits & 0x3fff) + 1;
          height = ((bits >>> 14) & 0x3fff) + 1;
        }
      }
      if (type === 'ANMF' && size >= 16) hasFrame = true;
      offset = start + size + (size & 1);
    }
    if (!hasFrame || offset < riffEnd) throw new Error('WebP 数据无效');
  } else if (data.length >= 4 && data[0] === 0xff && data[1] === 0xd8) {
    ext = 'jpg';
    let offset = 2;
    let reachedScan = false;
    while (offset + 2 <= data.length) {
      if (data[offset++] !== 0xff) throw new Error('JPEG 标记无效');
      while (offset < data.length && data[offset] === 0xff) offset++;
      if (offset >= data.length) throw new Error('JPEG 数据截断');
      const marker = data[offset++]!;
      if (marker === 0xda) { reachedScan = true; break; }
      if (marker === 0xd9) break;
      if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) continue;
      if (offset + 2 > data.length) throw new Error('JPEG 数据截断');
      const size = data.readUInt16BE(offset);
      if (size < 2 || offset + size > data.length) throw new Error('JPEG 数据截断');
      if ([0xc0, 0xc1, 0xc2, 0xc3, 0xc5, 0xc6, 0xc7, 0xc9, 0xca, 0xcb, 0xcd, 0xce, 0xcf].includes(marker) && size >= 8) {
        height = data.readUInt16BE(offset + 3);
        width = data.readUInt16BE(offset + 5);
      }
      offset += size;
    }
    if (!reachedScan || data.indexOf(Buffer.from([0xff, 0xd9]), offset) < 0) {
      throw new Error('JPEG 数据不完整');
    }
  } else {
    throw new Error('只支持通过文件头校验的 PNG、JPEG、GIF 或 WebP 图片');
  }

  if (!width || !height || width > 16384 || height > 16384 || width * height > 50_000_000) {
    throw new Error('表情包图片尺寸无效或超过 5000 万像素');
  }
  return {
    sha256: createHash('sha256').update(data).digest('hex'),
    mimeType: ext === 'jpg' ? 'image/jpeg' : `image/${ext}`,
    ext,
    sizeBytes: data.length,
    width,
    height,
    isAnimated,
  };
}

export function stickerBytes(value: unknown): Buffer {
  if (typeof value !== 'string' || value.length > Math.ceil(STICKER_LIMITS.maxFileBytes / 3) * 4 || !value.length || value.length % 4 !== 0 || !/^[A-Za-z0-9+/]*={0,2}$/.test(value)) {
    throw new Error('表情包 content 必须为有效的 Base64 图片');
  }
  const bytes = Buffer.from(value, 'base64');
  if (bytes.toString('base64') !== value) throw new Error('表情包 Base64 编码无效');
  return bytes;
}
