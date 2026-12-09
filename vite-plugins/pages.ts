// 擴充功能頁面的入口偵測與 manifest 宣告頁面的檢查（vite.pages.config.ts、manifest.ts 共用，可單元測試）
import { existsSync, statSync } from 'node:fs';
import { join, resolve } from 'node:path';
import type { ExtensionManifest } from '../manifest.config.ts';

/** 會自動偵測的頁面：src/<name>/index.html */
export const PAGE_NAMES = ['popup', 'options', 'welcome', 'preview'] as const;

/**
 * src/<name>/index.html 存在才加入入口，之後新增頁面的卡不用改 vite.pages.config.ts。
 * src/<name>/ 資料夾存在卻沒有 index.html 時丟錯（多半是檔名打錯，靜默略過會出貨缺頁）。
 */
export function pageInputs(
  root: string,
  names: readonly string[] = PAGE_NAMES,
): Record<string, string> {
  const inputs: Record<string, string> = {};
  for (const name of names) {
    const dir = resolve(root, 'src', name);
    const html = join(dir, 'index.html');
    if (existsSync(html)) {
      inputs[name] = html;
    } else if (existsSync(dir) && statSync(dir).isDirectory()) {
      throw new Error(`src/${name}/ 存在但找不到 src/${name}/index.html`);
    }
  }
  return inputs;
}

/** manifest 宣告的擴充功能頁面（options_ui.page、action.default_popup），相對於輸出資料夾 */
export function manifestPages(manifest: ExtensionManifest): string[] {
  const pages: string[] = [];
  const optionsPage = (manifest as { options_ui?: { page?: string } }).options_ui?.page;
  if (optionsPage) pages.push(optionsPage);
  const popup = (manifest.action as { default_popup?: string }).default_popup;
  if (popup) pages.push(popup);
  return pages;
}

/** 回傳 manifest 宣告、但輸出資料夾裡不存在的頁面 */
export function missingManifestPages(manifest: ExtensionManifest, outDir: string): string[] {
  return manifestPages(manifest).filter((page) => !existsSync(join(outDir, page)));
}
