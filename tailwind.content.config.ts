// 網頁內 UI（抽屜、錄製條）的 Tailwind 設定：關掉 preflight，避免選到宿主的 html/body
import type { Config } from 'tailwindcss';

export default {
  content: ['./src/content/ui/**/*.{ts,tsx}'],
  corePlugins: { preflight: false },
  theme: { extend: {} },
  plugins: [],
} satisfies Config;
