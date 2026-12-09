// 頁面入口偵測與 manifest 宣告頁面檢查（vite-plugins/pages.ts）
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { buildManifest, type ExtensionManifest } from '../manifest.config.ts';
import { manifestPages, missingManifestPages, pageInputs } from '../vite-plugins/pages.ts';

let dir = '';
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'bugpack-pages-'));
});
afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

function touch(relative: string): void {
  const path = join(dir, relative);
  mkdirSync(join(path, '..'), { recursive: true });
  writeFileSync(path, '<!doctype html>');
}

describe('pageInputs', () => {
  it('只加入有 index.html 的頁面；沒有資料夾的頁面略過', () => {
    touch('src/options/index.html');
    expect(pageInputs(dir)).toEqual({ options: join(dir, 'src', 'options', 'index.html') });
  });

  it('src/<name>/ 存在但沒有 index.html → 丟錯並指出頁面', () => {
    touch('src/options/index.html');
    mkdirSync(join(dir, 'src/popup'), { recursive: true });
    writeFileSync(join(dir, 'src/popup/Index.htm'), '');
    expect(() => pageInputs(dir)).toThrow(/src\/popup\/index\.html/);
  });
});

describe('manifest 宣告的頁面', () => {
  it('列出 options_ui.page；有 default_popup 時一併列出', () => {
    const manifest = buildManifest('production');
    // T012 改（D003 第 14 項）：manifest 加了 default_popup，原期望 ['src/options/index.html']
    expect(manifestPages(manifest)).toEqual(['src/options/index.html', 'src/popup/index.html']);
    const withPopup = {
      ...manifest,
      action: { ...manifest.action, default_popup: 'src/popup/index.html' },
    } as ExtensionManifest;
    expect(manifestPages(withPopup)).toEqual(['src/options/index.html', 'src/popup/index.html']);
  });

  it('輸出資料夾缺頁時回報缺的頁面，齊全時為空', () => {
    const manifest = buildManifest('production');
    // T012 改（D003 第 14 項）：manifest 加了 default_popup，原期望 ['src/options/index.html']
    expect(missingManifestPages(manifest, dir)).toEqual([
      'src/options/index.html',
      'src/popup/index.html',
    ]);
    touch('src/options/index.html');
    // 只補一頁：還缺 Popup（T012 追加）；兩頁都在才算齊全
    expect(missingManifestPages(manifest, dir)).toEqual(['src/popup/index.html']);
    touch('src/popup/index.html');
    expect(missingManifestPages(manifest, dir)).toEqual([]);
  });
});
