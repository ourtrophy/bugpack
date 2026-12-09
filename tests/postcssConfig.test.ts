// @vitest-environment node
// postcss.config.cjs：Tailwind 的 @config 不可污染其他 CSS（同一目標內、或不同目標之間）
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { resolve } from 'node:path';
import postcss, { type AcceptedPlugin } from 'postcss';
import { describe, expect, it } from 'vitest';

const require = createRequire(import.meta.url);
const root = resolve(import.meta.dirname, '..');
const loadConfig = require('../postcss.config.cjs') as unknown;

const CONTENT_CSS_FILE = resolve(root, 'src/content/ui/styles.css');
const PAGE_CSS_FILE = resolve(root, 'src/options/fake-page.css');
/** preflight 才會產生的宣告（content 設定關掉 preflight） */
const PREFLIGHT_MARKER = '-webkit-text-size-adjust: 100%';

function getPlugins(): AcceptedPlugin[] {
  if (typeof loadConfig !== 'function') throw new Error('postcss.config.cjs 必須是函式匯出');
  return (loadConfig({}) as { plugins: AcceptedPlugin[] }).plugins;
}

async function run(plugins: AcceptedPlugin[], css: string, from: string): Promise<string> {
  return (await postcss(plugins).process(css, { from })).css;
}

describe('postcss.config.cjs', () => {
  it('是函式匯出，每次呼叫拿到不同的外掛實例（每個建置目標各自一份）', () => {
    const a = getPlugins();
    const b = getPlugins();
    expect(a[0]).not.toBe(b[0]);
  });

  it('同一組外掛先處理含 @config 的 styles.css，之後的頁面 CSS 仍套 pages 設定（有 preflight）', async () => {
    const plugins = getPlugins();
    const contentCss = await run(plugins, readFileSync(CONTENT_CSS_FILE, 'utf8'), CONTENT_CSS_FILE);
    // content 設定：沒有 preflight，但有 box-sizing 重設
    expect(contentCss).not.toContain(PREFLIGHT_MARKER);
    expect(contentCss).toContain('box-sizing: border-box');

    const pageCss = await run(plugins, '@tailwind base;\n', PAGE_CSS_FILE);
    expect(pageCss).toContain(PREFLIGHT_MARKER);

    // 再處理一次 content CSS，確認反方向也沒被頁面 CSS 影響
    const contentAgain = await run(
      plugins,
      readFileSync(CONTENT_CSS_FILE, 'utf8'),
      CONTENT_CSS_FILE,
    );
    expect(contentAgain).not.toContain(PREFLIGHT_MARKER);
  });
});
