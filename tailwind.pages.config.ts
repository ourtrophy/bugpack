// 擴充功能頁面（popup／options／welcome／preview）的 Tailwind 設定：正常 preflight
import type { Config } from 'tailwindcss';

export default {
  // src/content/ui：preview 分頁重用抽屜元件（Drawer variant="page"），class 要由這份設定產出（T011）
  content: [
    './src/{popup,options,welcome,preview}/**/*.{html,ts,tsx}',
    './src/content/ui/**/*.tsx',
  ],
  theme: { extend: {} },
  plugins: [],
} satisfies Config;
