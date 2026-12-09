// 抽屜 playground 的獨立 Vite 設定（npm run dev:ui），只給開發與 E2E 用，不打包、不進 dist/
// 開啟 http://127.0.0.1:5179/src/dev/drawer-playground.html?state=normal
// root 設在專案根目錄：PostCSS／Tailwind 設定與 content 路徑都以根目錄為準
import { defineConfig } from 'vite';
import preact from '@preact/preset-vite';

const root = import.meta.dirname;

export default defineConfig({
  root,
  publicDir: false,
  plugins: [preact()],
  server: {
    host: '127.0.0.1',
    port: 5179,
    strictPort: false,
    open: false,
  },
});
