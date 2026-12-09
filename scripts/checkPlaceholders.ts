// 未填佔位符檢查（architecture 第 17 節）：列出 TODO_* 代號與位置，只警告、結束碼一律 0
import { existsSync, readdirSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { join, relative, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

export interface PlaceholderHit {
  file: string;
  line: number;
  token: string;
}

/** 根目錄要掃的單一檔案 */
const ROOT_FILES = ['LICENSE', 'README.md', 'PRIVACY.md', 'SECURITY.md', 'CONTRIBUTING.md'];
/** 要遞迴掃描的資料夾 */
const SCAN_DIRS = ['.github/workflows', 'src', 'docs/store'];

const PLACEHOLDER_RE = /\bTODO_[A-Z0-9_]+\b/g;

/** 遞迴列出資料夾內所有檔案（排序固定） */
function listFiles(dir: string): string[] {
  const out: string[] = [];
  for (const name of readdirSync(dir).sort()) {
    const full = join(dir, name);
    if (statSync(full).isDirectory()) out.push(...listFiles(full));
    else out.push(full);
  }
  return out;
}

/** 轉成正斜線相對路徑 */
function toPosixRelative(rootDir: string, full: string): string {
  return relative(rootDir, full).split(sep).join('/');
}

/** 掃描 rootDir 下指定範圍的 TODO_* 佔位符；不存在的路徑略過 */
export function findPlaceholders(rootDir: string): PlaceholderHit[] {
  const files: string[] = [];
  for (const name of ROOT_FILES) {
    const full = join(rootDir, name);
    if (existsSync(full) && statSync(full).isFile()) files.push(full);
  }
  for (const dir of SCAN_DIRS) {
    const full = join(rootDir, dir);
    if (existsSync(full) && statSync(full).isDirectory()) files.push(...listFiles(full));
  }

  const hits: PlaceholderHit[] = [];
  for (const full of files) {
    const file = toPosixRelative(rootDir, full);
    const lines = readFileSync(full, 'utf8').split(/\r?\n/);
    lines.forEach((text, index) => {
      // 同一行相同代號只算一筆；不同代號各算一筆（保留出現順序）
      const seen = new Set<string>();
      for (const match of text.matchAll(PLACEHOLDER_RE)) {
        if (seen.has(match[0])) continue;
        seen.add(match[0]);
        hits.push({ file, line: index + 1, token: match[0] });
      }
    });
  }
  return hits;
}

/** 依代號分組印出警告；回傳筆數 */
export function reportPlaceholders(rootDir: string): number {
  const hits = findPlaceholders(rootDir);
  if (hits.length === 0) {
    console.log('所有佔位符已填寫');
    return 0;
  }
  const groups = new Map<string, string[]>();
  for (const hit of hits) {
    const list = groups.get(hit.token) ?? [];
    list.push(`${hit.file}:${hit.line}`);
    groups.set(hit.token, list);
  }
  for (const [token, places] of [...groups].sort(([a], [b]) => a.localeCompare(b))) {
    console.warn(`⚠ 尚未填寫的佔位符：${token}（${places.join('、')}）`);
  }
  console.warn(`共 ${hits.length} 處未填（${groups.size} 種代號），上架前請填寫。`);
  return hits.length;
}

/**
 * 判斷 argvPath 與 moduleUrl 是否指向同一個檔案：兩邊都取 realpath 再比對，
 * 避免 junction、大小寫、相對路徑造成誤判。argvPath 為 undefined 或路徑不存在時回 false，不丟例外。
 */
export function isSameModule(argvPath: string | undefined, moduleUrl: string): boolean {
  if (argvPath === undefined) return false;
  try {
    return realpathSync.native(argvPath) === realpathSync.native(fileURLToPath(moduleUrl));
  } catch {
    return false;
  }
}

// 直接執行時：掃描 repo 根目錄，結束碼一律 0
const isMain = isSameModule(process.argv[1], import.meta.url);
if (isMain) {
  reportPlaceholders(fileURLToPath(new URL('..', import.meta.url)));
  process.exitCode = 0;
}
