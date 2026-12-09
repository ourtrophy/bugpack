// npm run package：把 dist/ 壓成 release/bugpack-<version>.zip（只用 Node 內建模組，路徑一律正斜線）
// 只產生本機檔案，不上傳、不發布
import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join, relative, sep } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { crc32, deflateRawSync } from 'node:zlib';
import { reportPlaceholders } from './checkPlaceholders.ts';

/** 固定時間戳 1980-01-01 00:00:00（DOS 格式），讓同內容產出相同 zip */
const DOS_TIME = 0;
const DOS_DATE = (0 << 9) | (1 << 5) | 1;
/** 一般用途旗標 bit 11：檔名為 UTF-8 */
const FLAG_UTF8 = 0x0800;
const METHOD_STORE = 0;
const METHOD_DEFLATE = 8;
const VERSION_NEEDED = 20;
/** 不支援 ZIP64，超過上限直接報錯 */
const MAX_UINT32 = 0xffffffff;
const MAX_ENTRIES = 0xffff;

/** 遞迴列出檔案，回傳正斜線相對路徑（排序固定） */
function listRelativeFiles(srcDir: string): string[] {
  const out: string[] = [];
  const walk = (dir: string): void => {
    for (const name of readdirSync(dir)) {
      const full = join(dir, name);
      if (statSync(full).isDirectory()) walk(full);
      else out.push(relative(srcDir, full).split(sep).join('/'));
    }
  };
  walk(srcDir);
  // 用碼位排序，不受系統語系影響
  return out.sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
}

/** 把 srcDir 內所有檔案壓成 outFile；項目名為正斜線相對路徑、不含 srcDir 前綴 */
export function createZip(srcDir: string, outFile: string): { entries: string[] } {
  const entries = listRelativeFiles(srcDir);
  if (entries.length > MAX_ENTRIES) throw new Error(`檔案數 ${entries.length} 超過 zip 上限`);

  const localParts: Buffer[] = [];
  const centralParts: Buffer[] = [];
  let offset = 0;

  for (const entry of entries) {
    const data = readFileSync(join(srcDir, ...entry.split('/')));
    const name = Buffer.from(entry, 'utf8');
    const crc = crc32(data) >>> 0;
    const deflated = deflateRawSync(data);
    // 壓縮後沒有比較小就直接存
    const useDeflate = deflated.length < data.length;
    const body = useDeflate ? deflated : data;
    const method = useDeflate ? METHOD_DEFLATE : METHOD_STORE;
    if (data.length > MAX_UINT32 || offset > MAX_UINT32) throw new Error('檔案過大，不支援 ZIP64');

    // local file header
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(VERSION_NEEDED, 4);
    local.writeUInt16LE(FLAG_UTF8, 6);
    local.writeUInt16LE(method, 8);
    local.writeUInt16LE(DOS_TIME, 10);
    local.writeUInt16LE(DOS_DATE, 12);
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(body.length, 18);
    local.writeUInt32LE(data.length, 22);
    local.writeUInt16LE(name.length, 26);
    local.writeUInt16LE(0, 28);
    localParts.push(local, name, body);

    // central directory header
    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(VERSION_NEEDED, 4); // version made by（MS-DOS 相容）
    central.writeUInt16LE(VERSION_NEEDED, 6);
    central.writeUInt16LE(FLAG_UTF8, 8);
    central.writeUInt16LE(method, 10);
    central.writeUInt16LE(DOS_TIME, 12);
    central.writeUInt16LE(DOS_DATE, 14);
    central.writeUInt32LE(crc, 16);
    central.writeUInt32LE(body.length, 20);
    central.writeUInt32LE(data.length, 24);
    central.writeUInt16LE(name.length, 28);
    central.writeUInt16LE(0, 30); // extra
    central.writeUInt16LE(0, 32); // comment
    central.writeUInt16LE(0, 34); // disk number
    central.writeUInt16LE(0, 36); // internal attr
    central.writeUInt32LE(0, 38); // external attr
    central.writeUInt32LE(offset, 42);
    centralParts.push(central, name);

    offset += local.length + name.length + body.length;
  }

  const centralDir = Buffer.concat(centralParts);
  if (offset > MAX_UINT32) throw new Error('檔案過大，不支援 ZIP64');

  // end of central directory
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(0, 4);
  eocd.writeUInt16LE(0, 6);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(centralDir.length, 12);
  eocd.writeUInt32LE(offset, 16);
  eocd.writeUInt16LE(0, 20);

  mkdirSync(dirname(outFile), { recursive: true });
  writeFileSync(outFile, Buffer.concat([...localParts, centralDir, eocd]));
  return { entries };
}

interface ReleaseManifest {
  version?: unknown;
  host_permissions?: unknown;
}

/** 防呆：e2e 建置（host_permissions 含 .test/ 測試網域）不可打包成正式版 */
export function assertReleaseManifest(manifest: ReleaseManifest): void {
  const hosts = Array.isArray(manifest.host_permissions) ? manifest.host_permissions : [];
  const testHost = hosts.find((host) => typeof host === 'string' && host.includes('.test/'));
  if (testHost !== undefined) {
    throw new Error(`manifest 含測試網域（${String(testHost)}），這是 e2e 建置，拒絕打包`);
  }
}

/** CLI 主流程；回傳結束碼 */
function main(rootDir: string): number {
  // 1. 佔位符只警告
  reportPlaceholders(rootDir);

  // 2. 讀 dist/manifest.json
  const distDir = join(rootDir, 'dist');
  const manifestPath = join(distDir, 'manifest.json');
  if (!existsSync(manifestPath)) {
    console.error('找不到 dist/manifest.json，請先 npm run build');
    return 1;
  }
  const manifest = JSON.parse(readFileSync(manifestPath, 'utf8')) as ReleaseManifest;

  // 3. e2e 防呆
  try {
    assertReleaseManifest(manifest);
  } catch (error) {
    console.error((error as Error).message);
    return 1;
  }

  // 4. 壓縮
  const version = typeof manifest.version === 'string' ? manifest.version : 'unknown';
  const outFile = join(rootDir, 'release', `bugpack-${version}.zip`);
  const { entries } = createZip(distDir, outFile);
  const size = statSync(outFile).size;
  console.log(
    `打包完成：release/bugpack-${version}.zip（${entries.length} 個檔案，${(size / 1024).toFixed(1)} KB）`,
  );
  return 0;
}

const isMain =
  process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href;
if (isMain) {
  process.exitCode = main(fileURLToPath(new URL('..', import.meta.url)));
}
