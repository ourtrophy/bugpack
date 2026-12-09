// Token 估算（architecture 第 7 節陷阱 15）：ceil(ASCII 字元數/4 + 非 ASCII 字元數)
// 只供 UI 顯示「約 N tokens」，不宣稱精確

/** 估算文字的 token 數；以 code point 計算，emoji 等代理對算 1 個非 ASCII 字元 */
export function estimateTokens(text: string): number {
  let ascii = 0;
  let nonAscii = 0;
  for (const ch of text) {
    // for...of 依 code point 迭代
    if ((ch.codePointAt(0) ?? 0) <= 0x7f) ascii += 1;
    else nonAscii += 1;
  }
  return Math.ceil(ascii / 4 + nonAscii);
}
