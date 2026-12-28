// 藏起自己的 UI（T085）：產品的抽屜（真正的 mountRoot 與 styles.css）加上隱藏屬性後拍照取樣
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import type { BrowserContext, Page, Worker } from '@playwright/test';
import {
  capture,
  createUserDataDir,
  expect,
  launchWithExtension,
  makeAllUrlsExtension,
  removeUserDataDir,
  tabIdOf,
  test as base,
} from './fixtures.ts';

/** Chrome 每秒最多 2 次 captureVisibleTab；連續拍照的間隔 */
const SHOT_INTERVAL_MS = 600;
/** 頁面底色：抽屜沒有用到的顏色 */
const PAGE_COLOR: [number, number, number] = [0, 200, 120];
/** JPEG 壓縮造成的誤差 */
const TOLERANCE = 6;

/** 整頁單一底色的 localhost 頁；載入 <all_urls> 副本才拍得到圖 */
const test = base.extend<{ plainUrl: string }>({
  context: async ({}, use) => {
    const extension = makeAllUrlsExtension();
    const userDataDir = createUserDataDir();
    let context: BrowserContext | undefined;
    try {
      context = await launchWithExtension(userDataDir, 'en', extension.path);
      await use(context);
    } finally {
      await context?.close();
      removeUserDataDir(userDataDir);
      extension.remove();
    }
  },
  plainUrl: async ({}, use) => {
    const html = `<!doctype html><html lang="en" style="background:rgb(${PAGE_COLOR.join(',')})">
<head><meta charset="utf-8"><title>plain</title></head><body></body></html>`;
    const server = createServer((_req, res) => {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' }).end(html);
    });
    await new Promise<void>((done) => server.listen(0, done));
    await use(`http://localhost:${(server.address() as AddressInfo).port}/`);
    server.closeAllConnections();
    await new Promise<void>((done) => server.close(() => done()));
  },
});

interface Rect {
  x: number;
  y: number;
  width: number;
  height: number;
}

/** 等 2 個 rAF 後拍照，回傳區域內和頁面底色不同的像素比例 */
async function foreignRatio(sw: Worker, page: Page, rect: Rect): Promise<number> {
  await page.evaluate(
    () =>
      new Promise<void>((done) => {
        requestAnimationFrame(() => requestAnimationFrame(() => done()));
      }),
  );
  return sw.evaluate(
    async ({ tabId, area, color, tolerance }) => {
      const { windowId } = await chrome.tabs.get(tabId);
      const dataUrl = await chrome.tabs.captureVisibleTab(windowId, {
        format: 'jpeg',
        quality: 90,
      });
      const bytes = Uint8Array.from(atob(dataUrl.split(',')[1] ?? ''), (c) => c.charCodeAt(0));
      const bitmap = await createImageBitmap(new Blob([bytes], { type: 'image/jpeg' }));
      const ctx = new OffscreenCanvas(bitmap.width, bitmap.height).getContext('2d');
      if (!ctx) throw new Error('拿不到 2d context');
      ctx.drawImage(bitmap, 0, 0);
      const { data } = ctx.getImageData(area.x, area.y, area.width, area.height);
      let foreign = 0;
      for (let i = 0; i < data.length; i += 4) {
        if (color.some((value, c) => Math.abs((data[i + c] ?? 0) - value) > tolerance)) {
          foreign += 1;
        }
      }
      return foreign / (data.length / 4);
    },
    { tabId: await tabIdOf(sw, page), area: rect, color: PAGE_COLOR, tolerance: TOLERANCE },
  );
}

/** 開抽屜並等滑入動畫結束，回傳抽屜在畫面內的範圍 */
async function openDrawer(sw: Worker, page: Page, url: string): Promise<Rect> {
  await page.goto(url);
  await page.bringToFront();
  await capture(sw, page);
  const drawer = page.locator('bugpack-root aside');
  await expect(drawer).toBeVisible();
  await drawer.evaluate((el) =>
    Promise.all(el.getAnimations({ subtree: true }).map((animation) => animation.finished)),
  );
  const box = await drawer.boundingBox();
  const viewport = page.viewportSize();
  if (!box || !viewport) throw new Error('量不到抽屜位置');
  const x = Math.ceil(box.x);
  const y = Math.ceil(box.y);
  const rect = {
    x,
    y,
    width: Math.min(viewport.width, Math.floor(box.x + box.width)) - x,
    height: Math.min(viewport.height, Math.floor(box.y + box.height)) - y,
  };
  expect(rect.width).toBeGreaterThan(200);
  expect(rect.height).toBeGreaterThan(200);
  return rect;
}

/** 在抽屜的焦點元素上做記號，之後確認還是同一個 */
async function markFocus(page: Page): Promise<void> {
  const marked = await page.evaluate(() => {
    const active = document.querySelector('bugpack-root')?.shadowRoot?.activeElement;
    active?.setAttribute('data-test-focus', '');
    return !!active;
  });
  expect(marked).toBe(true);
}

const focusKept = (page: Page): Promise<boolean> =>
  page.evaluate(
    () =>
      document
        .querySelector('bugpack-root')
        ?.shadowRoot?.activeElement?.hasAttribute('data-test-focus') ?? false,
  );

const setHidden = (page: Page, hidden: boolean): Promise<void> =>
  page.evaluate((value) => {
    document.querySelector('bugpack-root')?.toggleAttribute('data-bp-shot-hidden', value);
  }, hidden);

test('加上隱藏屬性：抽屜位置全是頁面底色，還原後看得見，焦點不變', async ({
  sw,
  page,
  plainUrl,
}) => {
  const rect = await openDrawer(sw, page, plainUrl);
  await page.getByTestId('bp-fulltext').focus();
  await markFocus(page);
  // 開抽屜時產品已自動拍過一張，也算進每秒次數上限
  await page.waitForTimeout(SHOT_INTERVAL_MS);
  // 對照：沒隱藏時抽屜拍得到
  expect(await foreignRatio(sw, page, rect)).toBeGreaterThan(0.9);

  await setHidden(page, true);
  await page.waitForTimeout(SHOT_INTERVAL_MS);
  expect(await foreignRatio(sw, page, rect)).toBe(0);
  expect(await focusKept(page)).toBe(true);

  await setHidden(page, false);
  await page.waitForTimeout(SHOT_INTERVAL_MS);
  expect(await foreignRatio(sw, page, rect)).toBeGreaterThan(0.9);
  expect(await focusKept(page)).toBe(true);
});
