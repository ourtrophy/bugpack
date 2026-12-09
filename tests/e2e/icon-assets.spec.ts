// T067 圖示素材檢查：不載入擴充功能，用一般 page 以 canvas 讀 assets/icon/png/ 的 PNG 像素
// a. 128 圖示安全區（R027：外接框 x/y 16..112、96±1px，四周 16px 全透明）
// b. 16／32／48 尺寸、非空、四角透明
// c. 模擬工具列（淺色／深色）與 128 放大檢視截圖，存 .claude/shots/t067/
import { mkdirSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { expect, test, type Page } from '@playwright/test';

const root = resolve(import.meta.dirname, '../..');
const pngDir = join(root, 'assets/icon/png');
const shotDir = join(root, '.claude/shots/t067');

function dataUrl(size: number): string {
  return `data:image/png;base64,${readFileSync(join(pngDir, `icon-${size}.png`)).toString('base64')}`;
}

interface AlphaInfo {
  width: number;
  height: number;
  /** 非透明（alpha > 0）像素的外接框；全透明時為 null */
  bbox: { minX: number; minY: number; maxX: number; maxY: number } | null;
  opaqueCount: number;
  corners: number[];
  /** x 或 y 落在 [inset, size - inset) 之外、alpha > 0 的像素數 */
  outsideCount: number;
}

/** 在瀏覽器以 canvas 解碼 PNG，回傳 alpha 統計 */
async function readAlpha(page: Page, size: number, inset = 0): Promise<AlphaInfo> {
  return page.evaluate(
    async ({ src, inset }) => {
      const img = new Image();
      img.src = src;
      await img.decode();
      const { naturalWidth: w, naturalHeight: h } = img;
      const canvas = document.createElement('canvas');
      canvas.width = w;
      canvas.height = h;
      const ctx = canvas.getContext('2d');
      if (!ctx) throw new Error('canvas 2d 不可用');
      ctx.drawImage(img, 0, 0);
      const data = ctx.getImageData(0, 0, w, h).data;
      const alphaAt = (x: number, y: number): number => data[(y * w + x) * 4 + 3] ?? 0;
      let minX = w;
      let minY = h;
      let maxX = -1;
      let maxY = -1;
      let opaqueCount = 0;
      let outsideCount = 0;
      for (let y = 0; y < h; y++) {
        for (let x = 0; x < w; x++) {
          if (alphaAt(x, y) === 0) continue;
          opaqueCount++;
          minX = Math.min(minX, x);
          minY = Math.min(minY, y);
          maxX = Math.max(maxX, x);
          maxY = Math.max(maxY, y);
          if (x < inset || y < inset || x >= w - inset || y >= h - inset) outsideCount++;
        }
      }
      return {
        width: w,
        height: h,
        bbox: opaqueCount > 0 ? { minX, minY, maxX, maxY } : null,
        opaqueCount,
        corners: [alphaAt(0, 0), alphaAt(w - 1, 0), alphaAt(0, h - 1), alphaAt(w - 1, h - 1)],
        outsideCount,
      };
    },
    { src: dataUrl(size), inset },
  );
}

test.describe('T067 圖示素材', () => {
  test('a. 128 圖示：外接框 96±1px、完全落在 [16, 112)，四周 16px 全透明', async ({ page }) => {
    const info = await readAlpha(page, 128, 16);
    expect(info.width).toBe(128);
    expect(info.height).toBe(128);
    expect(info.bbox).not.toBeNull();
    const { minX, minY, maxX, maxY } = info.bbox ?? { minX: 0, minY: 0, maxX: 0, maxY: 0 };
    const bboxW = maxX - minX + 1;
    const bboxH = maxY - minY + 1;
    // 任務單驗收 88～96px；美術指示收緊為 96±1，兩者交集為 95～96
    expect(bboxW).toBeGreaterThanOrEqual(95);
    expect(bboxW).toBeLessThanOrEqual(96);
    expect(bboxH).toBeGreaterThanOrEqual(95);
    expect(bboxH).toBeLessThanOrEqual(96);
    expect(minX).toBeGreaterThanOrEqual(16);
    expect(minY).toBeGreaterThanOrEqual(16);
    expect(maxX).toBeLessThan(112);
    expect(maxY).toBeLessThan(112);
    expect(info.outsideCount).toBe(0);
  });

  for (const size of [16, 32, 48]) {
    test(`b. ${size} 圖示：尺寸正確、有非透明像素、四角透明`, async ({ page }) => {
      const info = await readAlpha(page, size);
      expect(info.width).toBe(size);
      expect(info.height).toBe(size);
      expect(info.opaqueCount).toBeGreaterThan(0);
      expect(info.corners).toEqual([0, 0, 0, 0]);
    });
  }

  test('c. 模擬工具列（淺色／深色）與 128 放大檢視截圖', async ({ page }) => {
    mkdirSync(shotDir, { recursive: true });
    const src16 = dataUrl(16);
    const src32 = dataUrl(32);
    const src128 = dataUrl(128);
    // 一條工具列：1x（16px 圖）與 2x（32px 圖縮成 16px 顯示）並排，兩種底色各一組
    const bar = (bg: string, label: string): string => `
      <div class="bar" style="background:${bg}">
        <span class="slot"><img src="${src16}" width="16" height="16" alt="1x"></span>
        <span class="slot"><img src="${src32}" width="16" height="16" alt="2x"></span>
        <span class="label">${label}</span>
      </div>`;
    const page2x = await page
      .context()
      .browser()
      ?.newPage({
        viewport: { width: 240, height: 80 },
        deviceScaleFactor: 2,
      });
    if (!page2x) throw new Error('無法開新頁面');
    for (const [name, bgs, color] of [
      ['toolbar-light', ['#FFFFFF', '#F1F3F4'], '#5f6368'],
      ['toolbar-dark', ['#202124', '#35363A'], '#9aa0a6'],
    ] as const) {
      await page2x.setContent(`<!doctype html><html><head><style>
        body{margin:0;font:11px sans-serif;color:${color}}
        .bar{display:flex;align-items:center;gap:8px;height:40px;padding:0 12px}
        .slot{display:inline-flex;width:28px;height:28px;align-items:center;justify-content:center}
        .label{margin-left:8px}
      </style></head><body>${bar(bgs[0], `${bgs[0]}  1x | 2x`)}${bar(bgs[1], `${bgs[1]}  1x | 2x`)}</body></html>`);
      await page2x.evaluate(() => Promise.all([...document.images].map((img) => img.decode())));
      await page2x.screenshot({ path: join(shotDir, `${name}.png`) });
    }
    await page2x.close();

    // 128 放大 4 倍、像素不平滑，底為棋盤格以看出 16px 透明邊；外加 16..112 安全區參考線
    await page.setViewportSize({ width: 560, height: 560 });
    await page.setContent(`<!doctype html><html><head><style>
      body{margin:0;background:#888}
      .board{position:relative;margin:24px;width:512px;height:512px;
        background-color:#fff;
        background-image:linear-gradient(45deg,#ccc 25%,transparent 25%,transparent 75%,#ccc 75%),
          linear-gradient(45deg,#ccc 25%,transparent 25%,transparent 75%,#ccc 75%);
        background-size:32px 32px;background-position:0 0,16px 16px}
      .board img{position:absolute;inset:0;width:512px;height:512px;image-rendering:pixelated}
      .safe{position:absolute;left:64px;top:64px;width:384px;height:384px;outline:1px dashed #f0f;pointer-events:none}
    </style></head><body><div class="board"><img src="${src128}" alt="128"><div class="safe"></div></div></body></html>`);
    await page.evaluate(() => Promise.all([...document.images].map((img) => img.decode())));
    await page.screenshot({ path: join(shotDir, 'icon-128.png') });
  });
});
