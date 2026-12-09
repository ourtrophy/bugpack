// 三目標建置：清一次輸出資料夾 → pages（ES module）→ main-world（IIFE）→ isolated-world（IIFE）
// 用法：tsx scripts/build.ts [--mode e2e] [--watch]
import { rmSync } from 'node:fs';
import { resolve } from 'node:path';
import { build } from 'vite';
import { outDirFor } from '../vite.shared.ts';

const args = process.argv.slice(2);
const modeIndex = args.indexOf('--mode');
const mode = modeIndex >= 0 ? (args[modeIndex + 1] ?? 'production') : 'production';
const watch = args.includes('--watch');

const root = resolve(import.meta.dirname, '..');
const configs = [
  'vite.pages.config.ts',
  'vite.main-world.config.ts',
  'vite.isolated-world.config.ts',
];

async function main(): Promise<void> {
  rmSync(resolve(root, outDirFor(mode)), { recursive: true, force: true });
  for (const configFile of configs) {
    await build({
      configFile: resolve(root, configFile),
      mode,
      logLevel: 'warn',
      // watch 模式：三個目標各自監看，改檔後只重建受影響的目標
      build: watch ? { watch: {} } : {},
    });
  }
  if (!watch) console.log(`建置完成：${outDirFor(mode)}/`);
}

main().catch((err: unknown) => {
  console.error(err);
  process.exit(1);
});
