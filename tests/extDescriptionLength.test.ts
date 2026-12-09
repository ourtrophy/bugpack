// T055：manifest description（extDescription）會被商店直接當簡短說明，Chrome 線上應用程式商店上限 132 字元
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';

const root = resolve(import.meta.dirname, '..');
const STORE_SUMMARY_MAX = 132;

function readExtDescription(locale: string): string {
  const json = JSON.parse(
    readFileSync(resolve(root, 'src/locales', locale, 'common.json'), 'utf8'),
  ) as Record<string, { message?: unknown }>;
  const message = json.extDescription?.message;
  if (typeof message !== 'string') throw new Error(`${locale} 缺少 extDescription.message`);
  return message;
}

describe('extDescription 長度（商店簡短說明上限）', () => {
  for (const locale of ['en', 'zh_TW']) {
    it(`${locale} 的 extDescription 以字元（code point）計算 ≤ ${STORE_SUMMARY_MAX}`, () => {
      const message = readExtDescription(locale);
      expect(message.length).toBeGreaterThan(0);
      expect([...message].length).toBeLessThanOrEqual(STORE_SUMMARY_MAX);
    });
  }
});
