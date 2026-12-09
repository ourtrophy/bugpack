// T068 商店截圖檔案檢查（不重拍）：讀 PNG 的 IHDR 驗證尺寸與檔名集合，並掃描 tests/store 原始碼的 Email
// 重拍請執行 npm run store:shots
import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { describe, expect, it } from 'vitest';

const repoRoot = resolve(import.meta.dirname, '..');
const shotsRoot = resolve(repoRoot, 'docs/store/screenshots');
const storeSrc = resolve(repoRoot, 'tests/store');

const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

/** 讀 PNG 寬高（第一個 chunk 必須是 IHDR） */
function readPngSize(file: string): { width: number; height: number } {
  const buf = readFileSync(file);
  if (buf.length < 24 || !buf.subarray(0, 8).equals(PNG_SIGNATURE)) {
    throw new Error(`不是 PNG：${file}`);
  }
  if (buf.toString('ascii', 12, 16) !== 'IHDR') throw new Error(`第一個 chunk 不是 IHDR：${file}`);
  return { width: buf.readUInt32BE(16), height: buf.readUInt32BE(20) };
}

/** 資料夾內所有檔案（不只 .png：混進其他檔案也要抓到） */
function listFiles(dir: string): string[] {
  return readdirSync(dir)
    .filter((name) => statSync(join(dir, name)).isFile())
    .sort();
}

const LOCALES = ['en', 'zh_TW'] as const;

describe('商店截圖（docs/store/screenshots）', () => {
  for (const locale of LOCALES) {
    it(`${locale}：3～5 張、檔名 NN-<name>.png、每張 1280×800`, () => {
      const dir = join(shotsRoot, locale);
      expect(existsSync(dir)).toBe(true);
      const files = listFiles(dir);
      expect(files.length).toBeGreaterThanOrEqual(3);
      expect(files.length).toBeLessThanOrEqual(5);
      for (const name of files) {
        expect(name).toMatch(/^\d\d-[a-z0-9-]+\.png$/);
        expect(readPngSize(join(dir, name)), name).toEqual({ width: 1280, height: 800 });
      }
    });
  }

  it('en 與 zh_TW 檔名集合相同，且涵蓋四個必要畫面', () => {
    const en = listFiles(join(shotsRoot, 'en'));
    const zh = listFiles(join(shotsRoot, 'zh_TW'));
    expect(zh).toEqual(en);
    for (const required of [
      '01-recording.png',
      '02-drawer-timeline.png',
      '03-markdown-for-ai.png',
      '04-settings-redaction.png',
    ]) {
      expect(en).toContain(required);
    }
  });

  it('若有宣傳圖，promo-440x280.png 為 440×280', () => {
    const promo = join(shotsRoot, 'promo-440x280.png');
    if (!existsSync(promo)) return;
    expect(readPngSize(promo)).toEqual({ width: 440, height: 280 });
  });
});

describe('tests/store 原始碼', () => {
  it('所有 Email 字樣都以 @example.test 結尾', () => {
    // 遞迴掃描（子資料夾也算），掃 .ts／.html／.json 等文字原始檔
    const files = readdirSync(storeSrc, { recursive: true, encoding: 'utf8' }).filter(
      (name) => /\.(ts|tsx|js|mjs|html|json|css)$/.test(name) && statSync(join(storeSrc, name)).isFile(),
    );
    expect(files.length).toBeGreaterThan(0);
    const emails: string[] = [];
    for (const name of files) {
      const text = readFileSync(join(storeSrc, name), 'utf8');
      // 抓「x@y.z」形式（含子網域）；@ 後面不是網域的（如 import 的套件名）不算
      for (const match of text.matchAll(/[A-Za-z0-9._%+-]+@[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)+/g)) {
        emails.push(match[0]);
      }
    }
    expect(emails.length).toBeGreaterThan(0);
    for (const email of emails) expect(email).toMatch(/@example\.test$/);
  });
});
