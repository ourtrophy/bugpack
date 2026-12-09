// 建置產物檢查（在 npm run build 與 npm run build:e2e 之後執行：npm run test:build）
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { parse } from 'acorn';
import { describe, expect, it } from 'vitest';

const root = resolve(import.meta.dirname, '..');

function readOut(outDir: string, file: string): string {
  const path = join(root, outDir, file);
  if (!existsSync(path)) {
    throw new Error(`找不到 ${outDir}/${file}，請先執行 npm run build 與 npm run build:e2e`);
  }
  return readFileSync(path, 'utf8');
}

function readManifest(outDir: string): Record<string, unknown> {
  return JSON.parse(readOut(outDir, 'manifest.json')) as Record<string, unknown>;
}

/** 以 script 模式解析：有 import/export 就會丟 SyntaxError */
function parseAsScript(code: string): void {
  parse(code, { sourceType: 'script', ecmaVersion: 'latest' });
}

describe.each(['dist', 'dist-e2e'])('建置產物 %s/', (outDir) => {
  it('main-world.js 與 isolated-world.js 可用 script 模式解析（無 import/export）', () => {
    expect(() => parseAsScript(readOut(outDir, 'main-world.js'))).not.toThrow();
    expect(() => parseAsScript(readOut(outDir, 'isolated-world.js'))).not.toThrow();
  });

  it('main-world.js 非空（空字串也能通過 parse，必須另外檢查）', () => {
    expect(readOut(outDir, 'main-world.js').trim().length).toBeGreaterThan(0);
  });

  it('main-world.js 不含 chrome. 字串', () => {
    expect(readOut(outDir, 'main-world.js')).not.toContain('chrome.');
  });

  // T012 改：原標題「…沒有 content_scripts 與 default_popup」、原斷言 expect(manifest.action).not.toHaveProperty('default_popup')
  it('manifest：service worker 檔案存在、_locales 存在、沒有 content_scripts；default_popup 指到的檔案存在', () => {
    const manifest = readManifest(outDir);
    const background = manifest.background as { service_worker: string; type: string };
    expect(background.service_worker).toBe('background.js');
    expect(background.type).toBe('module');
    expect(existsSync(join(root, outDir, background.service_worker))).toBe(true);
    expect(existsSync(join(root, outDir, '_locales/en/messages.json'))).toBe(true);
    expect(manifest).not.toHaveProperty('content_scripts');
    const action = manifest.action as { default_popup?: string };
    expect(action.default_popup).toBe('src/popup/index.html');
    expect(existsSync(join(root, outDir, 'src/popup/index.html'))).toBe(true);
    expect(manifest.default_locale).toBe('en');
    expect(manifest.minimum_chrome_version).toBe('120');
  });
});

describe('e2e 與正式版的權限差異', () => {
  it('build:e2e 的 manifest 含 http://*.test/*，正式版不含', () => {
    const prod = readManifest('dist').host_permissions as string[];
    const e2e = readManifest('dist-e2e').host_permissions as string[];
    expect(e2e).toContain('http://*.test/*');
    expect(prod).not.toContain('http://*.test/*');
    // 兩者都有 localhost 類
    for (const hosts of [prod, e2e]) {
      expect(hosts).toEqual(expect.arrayContaining(['*://localhost/*', '*://127.0.0.1/*']));
    }
  });
});

describe('parseAsScript 本身有鑑別力', () => {
  it('含 import/export 的程式會被判定失敗', () => {
    expect(() => parseAsScript('import x from "y"; x();')).toThrow();
    expect(() => parseAsScript('export const a = 1;')).toThrow();
    expect(() => parseAsScript('(function(){ var a = 1; })();')).not.toThrow();
  });
});

// ── T005 追加：E2E 鉤子不得出貨 ──

/** 遞迴列出資料夾內所有檔案 */
function listFiles(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const path = join(dir, entry.name);
    return entry.isDirectory() ? listFiles(path) : [path];
  });
}

describe('E2E 測試鉤子 __bugpackTest', () => {
  it('正式 dist/ 所有檔案都搜尋不到 __bugpackTest', () => {
    const files = listFiles(join(root, 'dist'));
    expect(files.length).toBeGreaterThan(0);
    const hits = files.filter((file) => readFileSync(file, 'utf8').includes('__bugpackTest'));
    expect(hits).toEqual([]);
  });

  it('dist-e2e/background.js 含 __bugpackTest（確認上面的搜尋有鑑別力）', () => {
    expect(readOut('dist-e2e', 'background.js')).toContain('__bugpackTest');
  });
});

// ── T016 追加：語系合併輸出與 options_ui ──

describe.each(['dist', 'dist-e2e'])('T016 語系與 options_ui：%s/', (outDir) => {
  it('_locales/en 與 _locales/zh_TW 的 messages.json 都存在且鍵集合相同', () => {
    const en = JSON.parse(readOut(outDir, '_locales/en/messages.json')) as Record<string, unknown>;
    const zh = JSON.parse(readOut(outDir, '_locales/zh_TW/messages.json')) as Record<
      string,
      unknown
    >;
    expect(Object.keys(en).length).toBeGreaterThan(0);
    expect(Object.keys(zh).sort()).toEqual(Object.keys(en).sort());
  });

  it('_locales/en/messages.json 保留遷移前的每個鍵且內容完全相同（允許新增鍵）', () => {
    const before = JSON.parse(
      readFileSync(join(root, 'tests/fixtures/messages.en.pre-t016.json'), 'utf8'),
    ) as Record<string, unknown>;
    const en = JSON.parse(readOut(outDir, '_locales/en/messages.json')) as Record<string, unknown>;
    expect(Object.keys(before).length).toBeGreaterThan(0);
    for (const [key, entry] of Object.entries(before)) {
      expect(Object.hasOwn(en, key), `缺少遷移前的鍵 ${key}`).toBe(true);
      expect(en[key], `鍵 ${key} 內容與遷移前不同`).toEqual(entry);
    }
  });

  it('manifest 的 options_ui.page 指到的檔案存在、open_in_tab 為 true；default_locale 為 en', () => {
    const manifest = readManifest(outDir);
    const optionsUi = manifest.options_ui as { page: string; open_in_tab: boolean };
    expect(optionsUi.page).toBe('src/options/index.html');
    expect(optionsUi.open_in_tab).toBe(true);
    expect(existsSync(join(root, outDir, optionsUi.page))).toBe(true);
    expect(manifest.default_locale).toBe('en');
  });
});

// ── T013 追加：設定頁有 preflight，content CSS 沒有（T001 審查紀錄） ──

/** 設定頁 index.html 引用的 CSS 內容（依 <link rel="stylesheet" href> 找檔案） */
function readOptionsCss(outDir: string): string {
  const html = readOut(outDir, 'src/options/index.html');
  const hrefs = [...html.matchAll(/<link[^>]+rel="stylesheet"[^>]*href="\/?([^"]+\.css)"/g)].map(
    (m) => m[1] ?? '',
  );
  expect(hrefs.length).toBeGreaterThan(0);
  return hrefs.map((href) => readOut(outDir, href)).join('\n');
}

describe.each(['dist', 'dist-e2e'])('T013 preflight 分離：%s/', (outDir) => {
  it('設定頁的 CSS 含 preflight（-webkit-text-size-adjust）', () => {
    expect(readOptionsCss(outDir)).toContain('-webkit-text-size-adjust');
  });

  it('isolated-world.js 內嵌的 content CSS 不含 preflight', () => {
    expect(readOut(outDir, 'isolated-world.js')).not.toContain('-webkit-text-size-adjust');
  });
});

// ── T012 追加：Popup 頁面 ──

/** Popup 的 index.html 引用的資源內容（rel="stylesheet" 的 CSS，或 type="module" 的進入點 JS） */
function readPopupAssets(outDir: string, kind: 'css' | 'js'): string {
  const html = readOut(outDir, 'src/popup/index.html');
  const pattern =
    kind === 'css'
      ? /<link[^>]+rel="stylesheet"[^>]*href="\/?([^"]+\.css)"/g
      : /<script[^>]+type="module"[^>]*src="\/?([^"]+\.js)"/g;
  const paths = [...html.matchAll(pattern)].map((m) => m[1] ?? '');
  expect(paths.length).toBeGreaterThan(0);
  return paths.map((path) => readOut(outDir, path)).join('\n');
}

describe.each(['dist', 'dist-e2e'])('T012 Popup：%s/', (outDir) => {
  it('Popup 的 CSS 含 preflight、錄製紅點動畫，固定亮色', () => {
    const css = readPopupAssets(outDir, 'css');
    expect(css).toContain('-webkit-text-size-adjust');
    expect(css).toContain('bp-rec-pulse');
    expect(css).toMatch(/color-scheme:\s*light/);
  });

  it('Popup 的 index.html 第一幀就定寬 320px、白底、載入中高度 188px', () => {
    const html = readOut(outDir, 'src/popup/index.html');
    expect(html).toMatch(/width:\s*320px/);
    expect(html).toMatch(/min-height:\s*188px/);
    expect(html).toMatch(/background:\s*#fff/);
  });

  it('_locales 兩個語系都有 Popup 的字串', () => {
    for (const lang of ['en', 'zh_TW']) {
      const messages = JSON.parse(readOut(outDir, `_locales/${lang}/messages.json`)) as Record<
        string,
        { message: string }
      >;
      const keys = Object.keys(messages).filter((key) => key.startsWith('popup'));
      expect(keys.length).toBeGreaterThanOrEqual(30);
      expect(messages.popupHtmlLang?.message).toBe(lang === 'en' ? 'en' : 'zh-TW');
    }
  });
});

// ── T067 追加：擴充功能圖示 ──

/** 讀 PNG 檔頭 IHDR 的寬高（第 16～23 位元組，big-endian）；不是 PNG 就丟錯 */
function readPngSize(path: string): { width: number; height: number } {
  const buf = readFileSync(path);
  const signature = '89504e470d0a1a0a';
  if (
    buf.subarray(0, 8).toString('hex') !== signature ||
    buf.subarray(12, 16).toString() !== 'IHDR'
  ) {
    throw new Error(`${path} 不是有效的 PNG`);
  }
  return { width: buf.readUInt32BE(16), height: buf.readUInt32BE(20) };
}

const ICON_SIZES = ['16', '32', '48', '128'];

describe.each(['dist', 'dist-e2e'])('T067 圖示：%s/', (outDir) => {
  it('manifest.icons 有 16/32/48/128，檔案存在且 PNG 寬高與鍵值相符', () => {
    const icons = readManifest(outDir).icons as Record<string, string> | undefined;
    expect(icons).toBeDefined();
    expect(Object.keys(icons ?? {}).sort()).toEqual([...ICON_SIZES].sort());
    for (const size of ICON_SIZES) {
      const rel = icons?.[size] ?? '';
      expect(rel).toBe(`icons/icon-${size}.png`);
      const path = join(root, outDir, rel);
      expect(existsSync(path), `${outDir}/${rel} 不存在`).toBe(true);
      expect(readPngSize(path)).toEqual({ width: Number(size), height: Number(size) });
    }
  });

  it('action.default_icon 有 16/32，檔案存在且 PNG 寬高與鍵值相符', () => {
    const action = readManifest(outDir).action as { default_icon?: Record<string, string> };
    expect(Object.keys(action.default_icon ?? {}).sort()).toEqual(['16', '32']);
    for (const [size, rel] of Object.entries(action.default_icon ?? {})) {
      const path = join(root, outDir, rel);
      expect(existsSync(path), `${outDir}/${rel} 不存在`).toBe(true);
      expect(readPngSize(path)).toEqual({ width: Number(size), height: Number(size) });
    }
  });
});

describe('T067 readPngSize 本身有鑑別力', () => {
  it('非 PNG 檔會丟錯', () => {
    expect(() => readPngSize(join(root, 'package.json'))).toThrow();
  });
});

describe('T012 Popup 的 ?tabId= 只在 e2e 版生效', () => {
  it('正式版的 Popup 進入點不讀網址參數；e2e 版才有', () => {
    expect(readPopupAssets('dist', 'js')).not.toContain('URLSearchParams');
    expect(readPopupAssets('dist-e2e', 'js')).toContain('URLSearchParams');
  });
});
