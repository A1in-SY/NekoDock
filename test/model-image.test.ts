import test from 'node:test';
import assert from 'node:assert/strict';
import sharp from 'sharp';
import { prepareModelImage } from '../src/model-image.js';
import { assertModelImage, largeModelImage } from './fixtures/model-image.js';

async function animation(format: 'gif' | 'webp', width = 4, pageHeight = 4): Promise<Buffer> {
  const pixels = Buffer.alloc(width * pageHeight * 2 * 4);
  for (let y = 0; y < pageHeight * 2; y++) for (let x = 0; x < width; x++) {
    const at = (y * width + x) * 4;
    pixels[at] = y < pageHeight ? 255 : 0;
    pixels[at + 2] = y < pageHeight ? 0 : 255;
    pixels[at + 3] = 255;
  }
  return sharp(pixels, { raw: { width, height: pageHeight * 2, channels: 4, pageHeight } })
    .toFormat(format, { delay: [100, 100], loop: 0 }).toBuffer();
}

test('chat vision converts animated GIF and WebP to their first frame without changing original bytes', async () => {
  for (const format of ['gif', 'webp'] as const) {
    const source = await animation(format), original = Buffer.from(source);
    assert.equal((await sharp(source).metadata()).pages, 2);
    const prepared = await prepareModelImage(source, `image/${format}`);
    assert.equal(prepared.mimeType, 'image/png');
    const bytes = Buffer.from(prepared.data, 'base64'), metadata = await sharp(bytes).metadata();
    assert.deepEqual([metadata.width, metadata.height], [4, 4]);
    assert.equal(metadata.pages ?? 1, 1);
    const pixels = await sharp(bytes).removeAlpha().raw().toBuffer();
    assert.ok(pixels[0]! > 240 && pixels[1]! < 15 && pixels[2]! < 15, 'The red first frame is used instead of the blue second frame.');
    assert.deepEqual(source, original, 'The cached animation stays byte-identical.');
    await assertModelImage(`data:${prepared.mimeType};base64,${prepared.data}`);
  }
});

test('chat vision keeps small still non-GIF images intact, converts still GIF to PNG, and enforces the existing image budget', async () => {
  for (const format of ['png', 'jpeg', 'webp'] as const) {
    const source = await sharp({ create: { width: 3, height: 4, channels: 4, background: '#ffaa00' } }).toFormat(format).toBuffer();
    const prepared = await prepareModelImage(source, `image/${format}`);
    assert.equal(prepared.data, source.toString('base64'));
    assert.equal(prepared.mimeType, `image/${format}`);
  }
  const stillGif = await sharp({ create: { width: 3, height: 4, channels: 4, background: '#ffaa00' } }).gif().toBuffer();
  const preparedGif = await prepareModelImage(stillGif, 'image/gif');
  assert.equal(preparedGif.mimeType, 'image/png');
  await assertModelImage(`data:${preparedGif.mimeType};base64,${preparedGif.data}`);
  const prepared = await prepareModelImage(largeModelImage(), 'image/png');
  await assertModelImage(`data:${prepared.mimeType};base64,${prepared.data}`);
  for (const format of ['gif', 'webp'] as const) {
    const prepared = await prepareModelImage(await animation(format, 1800, 20), `image/${format}`);
    await assertModelImage(`data:${prepared.mimeType};base64,${prepared.data}`);
  }
});
