// 建置目標 (b)：MAIN world 單檔 IIFE（無 import/export、不引用 chrome.*、不留全域名稱）
import { resolve } from 'node:path';
import { defineConfig } from 'vite';
import { outDirFor } from './vite.shared.ts';

const root = import.meta.dirname;

export default defineConfig(({ mode }) => ({
  root,
  publicDir: false,
  define: { 'process.env.NODE_ENV': JSON.stringify('production') },
  build: {
    outDir: outDirFor(mode),
    emptyOutDir: false,
    target: 'chrome120',
    copyPublicDir: false,
    rolldownOptions: {
      input: resolve(root, 'src/content/main/index.ts'),
      output: {
        format: 'iife',
        entryFileNames: 'main-world.js',
        codeSplitting: false,
      },
    },
  },
}));
