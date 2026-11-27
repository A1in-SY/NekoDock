import test from 'node:test';
import assert from 'node:assert/strict';
import { deflateRawSync } from 'node:zlib';
import { mkdtempSync, mkdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import {
  computeSnapshotHash,
  parseSkillFrontmatter,
  readWorkspaceSkillDir,
  validateSkillBundle,
} from '../src/skill-package.js';
import { extractSkillZip } from '../src/skill-zip.js';

function crc32(buf: Buffer): number {
  let crc = 0xffffffff;
  for (const byte of buf) {
    crc ^= byte;
    for (let i = 0; i < 8; i++) crc = (crc & 1) !== 0 ? 0xedb88320 ^ (crc >>> 1) : crc >>> 1;
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function buildZip(
  entries: Array<{ name: string; data: Buffer; deflate?: boolean; flags?: number; externalAttr?: number }>,
): Buffer {
  const localParts: Buffer[] = [];
  const cdParts: Buffer[] = [];
  let offset = 0;

  for (const entry of entries) {
    const nameBuf = Buffer.from(entry.name, 'utf8');
    const compressed = entry.deflate ? deflateRawSync(entry.data) : entry.data;
    const method = entry.deflate ? 8 : 0;
    const crc = crc32(entry.data);
    const flags = entry.flags ?? 0x800;

    const lfh = Buffer.alloc(30);
    lfh.writeUInt32LE(0x04034b50, 0);
    lfh.writeUInt16LE(20, 4);
    lfh.writeUInt16LE(flags, 6);
    lfh.writeUInt16LE(method, 8);
    lfh.writeUInt32LE(crc, 14);
    lfh.writeUInt32LE(compressed.length, 18);
    lfh.writeUInt32LE(entry.data.length, 22);
    lfh.writeUInt16LE(nameBuf.length, 26);

    const cdh = Buffer.alloc(46);
    cdh.writeUInt32LE(0x02014b50, 0);
    cdh.writeUInt16LE((3 << 8) | 20, 4);
    cdh.writeUInt16LE(20, 6);
    cdh.writeUInt16LE(flags, 8);
    cdh.writeUInt16LE(method, 10);
    cdh.writeUInt32LE(crc, 16);
    cdh.writeUInt32LE(compressed.length, 20);
    cdh.writeUInt32LE(entry.data.length, 24);
    cdh.writeUInt16LE(nameBuf.length, 28);
    cdh.writeUInt32LE((entry.externalAttr ?? (0o100644 << 16)) >>> 0, 38);
    cdh.writeUInt32LE(offset, 42);

    localParts.push(lfh, nameBuf, compressed);
    cdParts.push(cdh, nameBuf);
    offset += 30 + nameBuf.length + compressed.length;
  }

  const cdBuf = Buffer.concat(cdParts);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(cdBuf.length, 12);
  eocd.writeUInt32LE(offset, 16);

  return Buffer.concat([...localParts, cdBuf, eocd]);
}

const VALID_SKILL_MD = [
  '---',
  'name: gold-price',
  'description: Query spot gold prices using the bundled script. Use when asked about gold rates.',
  '---',
  '',
  '# Gold Price',
  '',
  'Run `scripts/fetch.py` to query today prices.',
].join('\n');

test('parseSkillFrontmatter parses scalar, multiline block, and boolean values', () => {
  const parsed = parseSkillFrontmatter([
    '---',
    'name: demo-skill',
    'description: >',
    '  Line one',
    '  line two.',
    'disable-model-invocation: true',
    '---',
    '# Body',
  ].join('\n'));
  assert.equal(parsed.frontmatter.name, 'demo-skill');
  assert.equal(parsed.frontmatter.description, 'Line one line two.');
  assert.equal(parsed.frontmatter['disable-model-invocation'], true);
  assert.equal(parsed.body.trim(), '# Body');
});

test('validateSkillBundle validates structure, script detection, and deterministic contentHash', () => {
  const one = validateSkillBundle([
    { path: 'scripts/fetch.py', content: 'print("ok")\n' },
    { path: 'SKILL.md', content: VALID_SKILL_MD },
  ]);
  const two = validateSkillBundle([
    { path: 'SKILL.md', content: VALID_SKILL_MD },
    { path: 'scripts/fetch.py', content: 'print("ok")\n' },
  ]);
  assert.equal(one.name, 'gold-price');
  assert.equal(one.hasScripts, true);
  assert.equal(one.fileCount, 2);
  assert.equal(one.contentHash, two.contentHash);

  assert.throws(() => validateSkillBundle([{ path: 'README.md', content: 'hi' }]), /SKILL\.md/);
  assert.throws(
    () => validateSkillBundle([{ path: 'SKILL.md', content: '---\nname: Bad_Name\ndescription: x\n---\nbody' }]),
    /name/,
  );
  assert.throws(
    () =>
      validateSkillBundle([
        { path: 'SKILL.md', content: VALID_SKILL_MD },
        { path: '../escape.txt', content: 'x' },
      ]),
    /无效/,
  );
  assert.throws(
    () =>
      validateSkillBundle([
        { path: 'SKILL.md', content: VALID_SKILL_MD },
        { path: 'skill.md', content: VALID_SKILL_MD },
      ]),
    /重复/,
  );
  assert.equal(computeSnapshotHash([]), 'empty');
});

test('extractSkillZip unwraps single top folder, skips macOS junk, and rejects unsafe archives', () => {
  const zip = buildZip([
    { name: '__MACOSX/._SKILL.md', data: Buffer.from('junk'), deflate: false },
    { name: 'gold-price/.DS_Store', data: Buffer.from('junk'), deflate: false },
    { name: 'gold-price/SKILL.md', data: Buffer.from(VALID_SKILL_MD, 'utf8'), deflate: true },
    { name: 'gold-price/scripts/fetch.py', data: Buffer.from('print(1)\n', 'utf8'), deflate: true },
    { name: 'gold-price/assets/icon.bin', data: Buffer.from([0, 1, 2, 255]), deflate: false },
  ]);
  const files = extractSkillZip(zip);
  assert.deepEqual(
    files.map(f => [f.path, f.encoding]).sort((a, b) => (a[0]! < b[0]! ? -1 : a[0]! > b[0]! ? 1 : 0)),
    [
      ['SKILL.md', 'utf8'],
      ['assets/icon.bin', 'base64'],
      ['scripts/fetch.py', 'utf8'],
    ],
  );

  assert.throws(
    () => extractSkillZip(buildZip([{ name: '../evil/SKILL.md', data: Buffer.from(VALID_SKILL_MD) }])),
    /无效/,
  );
  assert.throws(
    () => extractSkillZip(buildZip([{ name: 'SKILL.md', data: Buffer.from(VALID_SKILL_MD), flags: 0x01 }])),
    /加密/,
  );
  assert.throws(
    () =>
      extractSkillZip(
        buildZip([{ name: 'gold/link.txt', data: Buffer.from('/etc/passwd'), externalAttr: (0o120777 << 16) >>> 0 }]),
      ),
    /符号链接/,
  );
});

test('readWorkspaceSkillDir reads valid skill drafts and rejects symlinks or escapes', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'skill-draft-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const draft = join(dir, 'drafts', 'gold-price');
  mkdirSync(join(draft, 'scripts'), { recursive: true });
  mkdirSync(join(draft, '.git'), { recursive: true });
  writeFileSync(join(draft, 'SKILL.md'), VALID_SKILL_MD);
  writeFileSync(join(draft, 'scripts', 'fetch.py'), 'print("gold")\n');
  writeFileSync(join(draft, '.git', 'HEAD'), 'ref: refs/heads/main\n');

  const files = await readWorkspaceSkillDir(dir, 'drafts/gold-price');
  assert.deepEqual(files.map(f => f.path).sort(), ['SKILL.md', 'scripts/fetch.py']);

  await assert.rejects(() => readWorkspaceSkillDir(dir, '../outside'), /outside the workspace/);

  symlinkSync('/etc/hosts', join(draft, 'bad-link.txt'));
  await assert.rejects(() => readWorkspaceSkillDir(dir, 'drafts/gold-price'), /符号链接/);
});
