// remToPx PostCSS 外掛：只處理 src/content/ui/，只換 rem 不動 em
import { createRequire } from 'node:module';
import postcss from 'postcss';
import type { PluginCreator } from 'postcss';
import { describe, expect, it } from 'vitest';

const require = createRequire(import.meta.url);
const remToPx = require('../postcss/remToPx.cjs') as PluginCreator<void>;

const UI_FILE = '/repo/src/content/ui/styles.css';
const WIN_UI_FILE = 'C:\\repo\\src\\content\\ui\\styles.css';
const OTHER_FILE = '/repo/src/options/styles.css';

async function run(css: string, from: string): Promise<string> {
  const result = await postcss([remToPx()]).process(css, { from });
  return result.css;
}

describe('remToPx', () => {
  it('1rem → 16px', async () => {
    expect(await run('.a{margin:1rem}', UI_FILE)).toBe('.a{margin:16px}');
  });

  it('0.875rem → 14px，.5rem → 8px', async () => {
    expect(await run('.a{font-size:0.875rem;padding:.5rem}', UI_FILE)).toBe(
      '.a{font-size:14px;padding:8px}',
    );
  });

  it('1.5em 不變（不得改到 em）', async () => {
    expect(await run('.a{font-size:1.5em;margin:1rem 2em}', UI_FILE)).toBe(
      '.a{font-size:1.5em;margin:16px 2em}',
    );
  });

  it('Windows 路徑也會處理', async () => {
    expect(await run('.a{margin:2rem}', WIN_UI_FILE)).toBe('.a{margin:32px}');
  });

  it('2rem 在非 src/content/ui/ 路徑不變', async () => {
    expect(await run('.a{margin:2rem}', OTHER_FILE)).toBe('.a{margin:2rem}');
  });

  it('@media 參數中的 rem 也換算', async () => {
    expect(await run('@media (min-width:40rem){.a{top:0}}', UI_FILE)).toBe(
      '@media (min-width:640px){.a{top:0}}',
    );
  });
});
