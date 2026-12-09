// Vite 外掛：建置結束時寫出 manifest.json，並把 src/locales/<lang>/*.json 合併成 _locales/<lang>/messages.json
// 語系檢查（重複鍵、鍵集合、placeholders）在 buildStart 就做，有問題直接讓建置失敗
import { copyFileSync, existsSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import type { Plugin, ResolvedConfig } from 'vite';
import { buildManifest, type BuildMode } from '../manifest.config.ts';
import {
  mergeLocales,
  readLocaleSources,
  serializeMessages,
  type LocaleMessages,
} from './mergeLocales.ts';
import { missingManifestPages } from './pages.ts';

/** manifest 宣告的圖示尺寸（T067）；PNG 由 npm run icons 產生並進版控，建置只負責複製 */
const ICON_SIZES = [16, 32, 48, 128] as const;

/** 把 assets/icon/png/ 的四張 PNG 複製到 <outDir>/icons/；任一張缺檔就讓建置失敗 */
function copyIcons(srcDir: string, destDir: string): void {
  const files = ICON_SIZES.map((size) => `icon-${size}.png`);
  const missing = files.filter((file) => !existsSync(join(srcDir, file)));
  if (missing.length > 0) {
    throw new Error(
      `找不到圖示 PNG（${srcDir}）：${missing.join(', ')}；請先執行 npm run icons 產生`,
    );
  }
  rmSync(destDir, { recursive: true, force: true });
  mkdirSync(destDir, { recursive: true });
  for (const file of files) copyFileSync(join(srcDir, file), join(destDir, file));
}

export function manifestPlugin(mode: BuildMode): Plugin {
  let outDir = '';
  let localesDir = '';
  let iconSrcDir = '';
  let locales: Record<string, LocaleMessages> = {};
  return {
    name: 'bugpack-manifest',
    apply: 'build',
    configResolved(config: ResolvedConfig) {
      outDir = resolve(config.root, config.build.outDir);
      localesDir = resolve(config.root, 'src/locales');
      iconSrcDir = resolve(config.root, 'assets/icon/png');
    },
    buildStart() {
      const sources = readLocaleSources(localesDir);
      // watch 模式下改語系檔也要重建
      for (const [lang, files] of Object.entries(sources)) {
        for (const { file } of files) this.addWatchFile(join(localesDir, lang, file));
      }
      locales = mergeLocales(sources);
    },
    closeBundle() {
      mkdirSync(outDir, { recursive: true });
      const manifest = buildManifest(mode);
      // manifest 指到的頁面（options_ui、之後的 default_popup）必須真的有建出來
      const missing = missingManifestPages(manifest, outDir);
      if (missing.length > 0) {
        throw new Error(`manifest 宣告的頁面不存在於 ${outDir}：${missing.join(', ')}`);
      }
      copyIcons(iconSrcDir, join(outDir, 'icons'));
      writeFileSync(join(outDir, 'manifest.json'), JSON.stringify(manifest, null, 2) + '\n');
      const localesOut = join(outDir, '_locales');
      rmSync(localesOut, { recursive: true, force: true });
      for (const [lang, messages] of Object.entries(locales)) {
        mkdirSync(join(localesOut, lang), { recursive: true });
        writeFileSync(join(localesOut, lang, 'messages.json'), serializeMessages(messages));
      }
    },
  };
}
