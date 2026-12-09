// t()：包 chrome.i18n.getMessage；沒有 chrome.i18n、找不到 key、getMessage 丟錯時都回傳 key
import { afterEach, describe, expect, it, vi } from 'vitest';
import { t } from '../src/shared/i18n.ts';

const g = globalThis as { chrome?: unknown };
const original = g.chrome;

afterEach(() => {
  g.chrome = original;
});

describe('t()', () => {
  it('沒有 chrome（或沒有 chrome.i18n）時回傳 key', () => {
    g.chrome = undefined;
    expect(t('drawerCopy')).toBe('drawerCopy');
    g.chrome = {};
    expect(t('drawerCopy')).toBe('drawerCopy');
  });

  it('找得到時回傳訊息，並把數字代換值轉成字串', () => {
    const getMessage = vi.fn((key: string) => (key === 'drawerCopy' ? 'Copy' : ''));
    g.chrome = { i18n: { getMessage } };
    expect(t('drawerCopy')).toBe('Copy');
    t('drawerLastSeconds', 15);
    expect(getMessage).toHaveBeenLastCalledWith('drawerLastSeconds', '15');
    t('drawerLastSeconds', [1, 'a']);
    expect(getMessage).toHaveBeenLastCalledWith('drawerLastSeconds', ['1', 'a']);
  });

  it('找不到 key（getMessage 回傳空字串）時回傳 key', () => {
    g.chrome = { i18n: { getMessage: () => '' } };
    expect(t('noSuchKey')).toBe('noSuchKey');
  });

  it('getMessage 丟錯（context 失效）時回傳 key', () => {
    g.chrome = {
      i18n: {
        getMessage: () => {
          throw new Error('Extension context invalidated.');
        },
      },
    };
    expect(t('drawerCopy')).toBe('drawerCopy');
  });
});
