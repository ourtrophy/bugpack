// 截圖轉 PNG E2E：真實 Chromium 用 Vite 開發伺服器直接載入 src 模組
// 頁面由 page.route 回一張空白頁，不碰產品頁，也不需要載入擴充功能
import { resolve } from 'node:path';
import { expect, test } from '@playwright/test';
import { createServer, type ViteDevServer } from 'vite';

type ShotImageModule = typeof import('../../src/content/ui/shotImage.ts');
type ClipboardModule = typeof import('../../src/content/ui/clipboard.ts');

const repoRoot = resolve(import.meta.dirname, '../..');
const SHOT_IMAGE = '/src/content/ui/shotImage.ts';
const CLIPBOARD = '/src/content/ui/clipboard.ts';
const PNG_SIGNATURE = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];

let server: ViteDevServer;
let baseUrl: string;

test.beforeAll(async () => {
  server = await createServer({
    configFile: resolve(repoRoot, 'vite.playground.config.ts'),
    server: { port: 0, strictPort: false },
    logLevel: 'error',
  });
  await server.listen();
  const address = server.resolvedUrls?.local[0];
  if (!address) throw new Error('Vite 伺服器沒有回報網址');
  baseUrl = address.replace(/\/$/, '');
});

test.afterAll(async () => {
  await server?.close();
});

test.beforeEach(async ({ page }) => {
  await page.route('**/blank', (route) =>
    route.fulfill({ contentType: 'text/html', body: '<!doctype html><title>blank</title>' }),
  );
  await page.goto(`${baseUrl}/blank`);
});

/** 在頁面產生 JPEG：左半紅、右半藍，用來確認整張有等比例縮進去 */
function makeJpeg(width: number, height: number): string {
  const canvas = document.createElement('canvas');
  canvas.width = width;
  canvas.height = height;
  const ctx = canvas.getContext('2d')!;
  ctx.fillStyle = 'rgb(255, 0, 0)';
  ctx.fillRect(0, 0, width / 2, height);
  ctx.fillStyle = 'rgb(0, 0, 255)';
  ctx.fillRect(width / 2, 0, width / 2, height);
  return canvas.toDataURL('image/jpeg', 0.9);
}

test('4000×1000 的 JPEG 轉成 2560×640 的 PNG，畫面完整', async ({ page }) => {
  const jpeg = await page.evaluate(`(${makeJpeg.toString()})(4000, 1000)`);
  const result = await page.evaluate(
    async ({ path, dataUrl }) => {
      const mod = (await import(path)) as ShotImageModule;
      const source = await mod.decodeShot(dataUrl);
      const png = await mod.shotToPng(dataUrl);
      const bitmap = await createImageBitmap(png);
      const canvas = new OffscreenCanvas(bitmap.width, bitmap.height);
      const ctx = canvas.getContext('2d')!;
      ctx.drawImage(bitmap, 0, 0);
      const pixel = (x: number, y: number) => [...ctx.getImageData(x, y, 1, 1).data];
      return {
        source: [source?.width, source?.height],
        type: png.type,
        head: [...new Uint8Array(await png.slice(0, 24).arrayBuffer())],
        // 紅藍交界在正中央：取交界兩側，沒縮放或被裁切時交界會跑掉
        left: pixel(bitmap.width / 2 - 20, 5),
        right: pixel(bitmap.width / 2 + 20, bitmap.height - 5),
      };
    },
    { path: SHOT_IMAGE, dataUrl: jpeg as string },
  );

  expect(result.source).toEqual([4000, 1000]);
  expect(result.type).toBe('image/png');
  expect(result.head.slice(0, 8)).toEqual(PNG_SIGNATURE);
  // IHDR 的寬、高在第 16～23 位元組（big-endian）
  const header = Buffer.from(result.head);
  expect([header.readUInt32BE(16), header.readUInt32BE(20)]).toEqual([2560, 640]);
  // JPEG 有損，顏色留誤差
  expect(result.left[0]).toBeGreaterThan(240);
  expect(result.left[2]).toBeLessThan(15);
  expect(result.right[0]).toBeLessThan(15);
  expect(result.right[2]).toBeGreaterThan(240);
});

test('copyImage 真的把 PNG 放進剪貼簿，而且只有圖片', async ({ page, context }) => {
  await context.grantPermissions(['clipboard-read', 'clipboard-write'], { origin: baseUrl });
  const jpeg = await page.evaluate(`(${makeJpeg.toString()})(300, 200)`);
  const result = await page.evaluate(
    async ({ path, dataUrl }) => {
      const mod = (await import(path)) as ClipboardModule;
      const copied = await mod.copyImage(dataUrl);
      const items = await navigator.clipboard.read();
      const bitmap = await createImageBitmap(await items[0]!.getType('image/png'));
      return { copied, types: items.map((i) => [...i.types]), size: [bitmap.width, bitmap.height] };
    },
    { path: CLIPBOARD, dataUrl: jpeg as string },
  );
  expect(result).toEqual({ copied: 'ok', types: [['image/png']], size: [300, 200] });
});
