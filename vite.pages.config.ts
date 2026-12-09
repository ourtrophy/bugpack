// 建置目標 (a)：ES module 的 service worker（background.js）與擴充功能頁面
import { resolve } from 'node:path';
import { defineConfig } from 'vite';
import preact from '@preact/preset-vite';
import { manifestPlugin } from './vite-plugins/manifest.ts';
import { pageInputs } from './vite-plugins/pages.ts';
import { outDirFor, toBuildMode } from './vite.shared.ts';

const root = import.meta.dirname;

export default defineConfig(({ mode }) => ({
  root,
  base: '/',
  publicDir: false,
  plugins: [preact(), manifestPlugin(toBuildMode(mode))],
  build: {
    outDir: outDirFor(mode),
    emptyOutDir: false,
    target: 'chrome120',
    modulePreload: false,
    rolldownOptions: {
      input: {
        background: resolve(root, 'src/background/index.ts'),
        // popup／options／welcome／preview：src/<name>/index.html 存在才加入（見 vite-plugins/pages.ts）
        ...pageInputs(root),
      },
      output: {
        // service worker 固定檔名，供 manifest 指向
        entryFileNames: (chunk) =>
          chunk.name === 'background' ? 'background.js' : 'assets/[name]-[hash].js',
      },
    },
  },
}));
