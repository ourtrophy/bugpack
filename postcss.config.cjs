// PostCSS：Tailwind（各 CSS 可用 @config 指定設定檔）→ autoprefixer → rem 轉 px（只處理 src/content/ui/）
//
// 為什麼要函式匯出＋每個檔案建新的 Tailwind 實例：
// Tailwind v3 處理到含 `@config` 的 CSS 時，會直接改寫外掛實例閉包裡的 configOrPath。
// 若共用同一個實例（例如 dev watch 時三個目標共用、或同一目標先處理 styles.css 再處理頁面 CSS），
// 之後沒寫 @config 的頁面 CSS 就會套到 content 設定（沒有 preflight）。
// 1. 函式匯出：postcss-load-config 每次載入都呼叫一次，每個建置目標拿到各自的外掛陣列。
// 2. tailwindPerFile：每處理一個檔案就建新的 tailwind 實例，連同一目標內也不會互相污染
//    （Tailwind 內部依設定檔路徑快取 context，所以重建實例的成本很低）。
'use strict';

const path = require('node:path');
const tailwindcss = require('tailwindcss');

const PAGES_CONFIG = path.join(__dirname, 'tailwind.pages.config.ts');

/** @returns {import('postcss').Plugin} */
function tailwindPerFile(defaultConfig) {
  return {
    postcssPlugin: 'bugpack-tailwind-per-file',
    async Once(root, { result }) {
      const instance = tailwindcss(defaultConfig);
      for (const plugin of instance.plugins) {
        await plugin(root, result);
      }
    },
  };
}

module.exports = () => ({
  plugins: [
    tailwindPerFile(PAGES_CONFIG),
    require('autoprefixer'),
    require('./postcss/remToPx.cjs'),
  ],
});
