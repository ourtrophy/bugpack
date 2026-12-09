// tokenEstimate：ceil(ASCII/4 + 非 ASCII)
import { describe, expect, it } from 'vitest';
import { estimateTokens } from '../src/core/tokenEstimate.ts';

describe('estimateTokens', () => {
  it('空字串為 0', () => {
    expect(estimateTokens('')).toBe(0);
  });
  it('4 個 ASCII 為 1', () => {
    expect(estimateTokens('abcd')).toBe(1);
  });
  it('5 個 ASCII 無條件進位為 2', () => {
    expect(estimateTokens('abcde')).toBe(2);
  });
  it('非 ASCII 每字算 1', () => {
    expect(estimateTokens('中文')).toBe(2);
  });
  it('混合：ASCII 與非 ASCII 相加後進位', () => {
    // 1/4 + 1 = 1.25 → 2
    expect(estimateTokens('a中')).toBe(2);
  });
  it('代理對（emoji）以 code point 算 1', () => {
    expect(estimateTokens('\u{1F600}')).toBe(1);
  });
});
