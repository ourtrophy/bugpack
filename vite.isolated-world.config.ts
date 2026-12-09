// 建置目標 (c)：ISOLATED world 單檔 IIFE（之後會內含 Preact 抽屜與 ?inline 樣式）
import { resolve } from 'node:path';
import { defineConfig } from 'vite';
import preact from '@preact/preset-vite';
import { outDirFor } from './vite.shared.ts';

const root = import.meta.dirname;

export default defineConfig(({ mode }) => ({
  root,
  publicDir: false,
  plugins: [preact()],
  define: { 'process.env.NODE_ENV': JSON.stringify('production') },
  build: {
    outDir: outDirFor(mode),
    emptyOutDir: false,
    target: 'chrome120',
    copyPublicDir: false,
    cssCodeSplit: false,
    rolldownOptions: {
      input: resolve(root, 'src/content/isolated/index.ts'),
      output: {
        format: 'iife',
        entryFileNames: 'isolated-world.js',
        codeSplitting: false,
      },
    },
  },
}));
