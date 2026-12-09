// @vitest-environment node
// 打包腳本（T053）：自己解析 zip 的 central directory，驗證路徑、內容、CRC、可重現性與 e2e 防呆
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { crc32, inflateRawSync } from 'node:zlib';
import { afterEach, describe, expect, it } from 'vitest';
import { assertReleaseManifest, createZip } from '../scripts/package.ts';

interface ParsedEntry {
  name: string;
  flags: number;
  method: number;
  crc: number;
  data: Buffer;
}

/** 從 EOCD 找 central directory，逐筆讀出並依 local header 取回解壓後的內容 */
function parseZip(zip: Buffer): ParsedEntry[] {
  const eocdOffset = zip.lastIndexOf(Buffer.from([0x50, 0x4b, 0x05, 0x06]));
  expect(eocdOffset).toBeGreaterThanOrEqual(0);
  const count = zip.readUInt16LE(eocdOffset + 10);
  let cursor = zip.readUInt32LE(eocdOffset + 16);
  const entries: ParsedEntry[] = [];
  for (let i = 0; i < count; i += 1) {
    expect(zip.readUInt32LE(cursor)).toBe(0x02014b50);
    const flags = zip.readUInt16LE(cursor + 8);
    const method = zip.readUInt16LE(cursor + 10);
    const crc = zip.readUInt32LE(cursor + 16);
    const compressedSize = zip.readUInt32LE(cursor + 20);
    const size = zip.readUInt32LE(cursor + 24);
    const nameLength = zip.readUInt16LE(cursor + 28);
    const extraLength = zip.readUInt16LE(cursor + 30);
    const commentLength = zip.readUInt16LE(cursor + 32);
    const localOffset = zip.readUInt32LE(cursor + 42);
    const name = zip.subarray(cursor + 46, cursor + 46 + nameLength).toString('utf8');

    // local header 的檔名要與 central directory 一致
    expect(zip.readUInt32LE(localOffset)).toBe(0x04034b50);
    const localNameLength = zip.readUInt16LE(localOffset + 26);
    const localExtraLength = zip.readUInt16LE(localOffset + 28);
    expect(
      zip.subarray(localOffset + 30, localOffset + 30 + localNameLength).toString('utf8'),
    ).toBe(name);
    // local header 的 flags／method／CRC／壓縮後大小／原始大小也要與 central directory 一致（T064）
    expect({
      flags: zip.readUInt16LE(localOffset + 6),
      method: zip.readUInt16LE(localOffset + 8),
      crc: zip.readUInt32LE(localOffset + 14),
      compressedSize: zip.readUInt32LE(localOffset + 18),
      size: zip.readUInt32LE(localOffset + 22),
    }).toEqual({ flags, method, crc, compressedSize, size });
    const bodyStart = localOffset + 30 + localNameLength + localExtraLength;
    const body = zip.subarray(bodyStart, bodyStart + compressedSize);
    const data = method === 8 ? inflateRawSync(body) : Buffer.from(body);
    expect(method === 0 || method === 8).toBe(true);
    expect(data.length).toBe(size);

    entries.push({ name, flags, method, crc, data });
    cursor += 46 + nameLength + extraLength + commentLength;
  }
  return entries;
}

let tempRoot = '';

afterEach(() => {
  if (tempRoot) rmSync(tempRoot, { recursive: true, force: true });
  tempRoot = '';
});

/** 建一個含子資料夾與中文檔名的假 dist；回傳 dist 路徑與「正斜線路徑 → 內容」對照 */
function makeFakeDist(root: string): { dist: string; files: Map<string, Buffer> } {
  const dist = join(root, 'dist');
  const files = new Map<string, Buffer>([
    [
      'manifest.json',
      Buffer.from(JSON.stringify({ manifest_version: 3, version: '9.9.9' }, null, 2)),
    ],
    ['assets/a.js', Buffer.from('console.log("a");\n'.repeat(200))],
    ['assets/nested/深層/說明.txt', Buffer.from('中文檔名與中文內容。\n', 'utf8')],
    ['icons/16.png', Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3])],
    ['empty.txt', Buffer.alloc(0)],
  ]);
  for (const [relPath, content] of files) {
    const full = join(dist, ...relPath.split('/'));
    mkdirSync(join(full, '..'), { recursive: true });
    writeFileSync(full, content);
  }
  return { dist, files };
}

describe('createZip', () => {
  it('項目名為正斜線相對路徑、manifest.json 在根、內容與 CRC 相符', () => {
    tempRoot = mkdtempSync(join(tmpdir(), 't053-zip-'));
    const { dist, files } = makeFakeDist(tempRoot);
    const outFile = join(tempRoot, 'release', 'out.zip');

    const { entries } = createZip(dist, outFile);
    const parsed = parseZip(readFileSync(outFile));

    expect(parsed).toHaveLength(files.size);
    expect(entries).toHaveLength(files.size);
    expect(parsed.map((entry) => entry.name)).toEqual(entries);
    expect([...parsed.map((entry) => entry.name)].sort()).toEqual([...files.keys()].sort());
    expect(parsed.map((entry) => entry.name)).toContain('manifest.json');
    for (const entry of parsed) {
      expect(entry.name).not.toContain('\\');
      expect(entry.name.startsWith('dist')).toBe(false);
      expect(entry.name.startsWith('/')).toBe(false);
      // UTF-8 檔名旗標
      expect(entry.flags & 0x0800).toBe(0x0800);
      const original = files.get(entry.name);
      expect(original).toBeDefined();
      expect(entry.data.equals(original!)).toBe(true);
      expect(entry.crc).toBe(crc32(original!) >>> 0);
    }
    // 可壓縮的檔案確實用 DEFLATE
    expect(parsed.find((entry) => entry.name === 'assets/a.js')?.method).toBe(8);
  });

  it('同內容跑兩次產出位元組相同的 zip', () => {
    tempRoot = mkdtempSync(join(tmpdir(), 't053-zip-'));
    const { dist } = makeFakeDist(tempRoot);
    const first = join(tempRoot, 'a.zip');
    const second = join(tempRoot, 'b.zip');
    createZip(dist, first);
    createZip(dist, second);
    expect(readFileSync(first).equals(readFileSync(second))).toBe(true);
  });
});

describe('assertReleaseManifest', () => {
  it('host_permissions 含 http://*.test/* → 丟錯', () => {
    expect(() =>
      assertReleaseManifest({
        version: '1.0.0',
        host_permissions: ['http://localhost/*', 'http://*.test/*'],
      }),
    ).toThrow(/e2e/);
  });

  it('正式版 → 通過', () => {
    expect(() =>
      assertReleaseManifest({ version: '1.0.0', host_permissions: ['http://localhost/*'] }),
    ).not.toThrow();
    expect(() => assertReleaseManifest({ version: '1.0.0' })).not.toThrow();
  });
});
