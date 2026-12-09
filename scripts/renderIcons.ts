// 由 SVG 母版產生擴充功能圖示 PNG（npm run icons；T067、architecture 第 19.1 節）
// 雙母版（R027 美術指示）：16、32 由 icon-small.svg 以 1×／2× 向量描繪；48、128 由 icon.svg 描繪。
// 每個尺寸都直接從向量描繪，禁止先轉 128 PNG 再縮。輸出透明背景 PNG 到 assets/icon/png/，PNG 進版控。
import { mkdirSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { chromium } from '@playwright/test';

const root = resolve(import.meta.dirname, '..');
const iconDir = join(root, 'assets/icon');
const outDir = join(iconDir, 'png');

/** 每個輸出尺寸對應的來源 SVG */
const TARGETS: ReadonlyArray<{ size: number; source: string }> = [
  { size: 16, source: 'icon-small.svg' },
  { size: 32, source: 'icon-small.svg' },
  { size: 48, source: 'icon.svg' },
  { size: 128, source: 'icon.svg' },
];

/** 把 SVG 根元素的 width/height 改成目標尺寸（viewBox 不動，由瀏覽器做向量縮放） */
function resizeSvg(svg: string, size: number): string {
  return svg.replace(/<svg\b[^>]*>/, (tag) =>
    tag
      .replace(/\swidth="[^"]*"/, ` width="${size}"`)
      .replace(/\sheight="[^"]*"/, ` height="${size}"`),
  );
}

async function main(): Promise<void> {
  mkdirSync(outDir, { recursive: true });
  const browser = await chromium.launch({ channel: 'chromium', headless: true });
  try {
    for (const { size, source } of TARGETS) {
      const svg = resizeSvg(readFileSync(join(iconDir, source), 'utf8'), size);
      const page = await browser.newPage({
        viewport: { width: size, height: size },
        deviceScaleFactor: 1,
      });
      // 內嵌 SVG 填滿 N×N 視窗；背景透明，display:block 避免行內基線多出空白
      await page.setContent(
        `<!doctype html><html><head><style>html,body{margin:0;padding:0;background:transparent;overflow:hidden}svg{display:block}</style></head><body>${svg}</body></html>`,
      );
      const file = join(outDir, `icon-${size}.png`);
      await page.screenshot({
        path: file,
        omitBackground: true,
        clip: { x: 0, y: 0, width: size, height: size },
      });
      await page.close();
      console.log(`已輸出 ${file}（來源 ${source}）`);
    }
  } finally {
    await browser.close();
  }
}

await main();
