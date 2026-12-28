// 打包流程接上截圖（T079）：真實瀏覽器跑完整流程（藏 UI → SW 拍照 → 開抽屜 → 兩步複製）
// - 除「一般 dist-e2e」外都用 <all_urls> 副本，拍得到圖
// - 包住 SW 的 captureVisibleTab，記下每張原圖供取樣，也能延遲或讓它永不回覆
// - 量到的耗時用 [T079] 開頭印出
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
import { startTrapServer } from './trapServer.ts';

/** Chrome 每秒最多 2 次 captureVisibleTab；連續拍照的間隔，也大於圖片沿用時間 */
const SHOT_INTERVAL_MS = 600;
/** 頁面底色：抽屜與錄製條都沒有用到的顏色 */
const PAGE_COLOR: [number, number, number] = [0, 200, 120];
/** JPEG 壓縮造成的誤差 */
const TOLERANCE = 6;

const PLAIN_HTML = `<!doctype html><html lang="en" style="background:rgb(${PAGE_COLOR.join(',')})">
<head><meta charset="utf-8"><title>plain</title></head>
<body><script>console.error('T079 plain page boom');</script></body></html>`;

interface FlowFixtures {
  /** 整頁單一底色、有一筆 console.error 的 localhost 頁 */
  plainUrl: string;
}

const plainTest = base.extend<FlowFixtures>({
  plainUrl: async ({}, use) => {
    const server = createServer((_req, res) => {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' }).end(PLAIN_HTML);
    });
    await new Promise<void>((done) => server.listen(0, done));
    await use(`http://localhost:${(server.address() as AddressInfo).port}/`);
    server.closeAllConnections();
    await new Promise<void>((done) => server.close(() => done()));
  },
});

const test = plainTest.extend({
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
});

interface Hook {
  toggleManual(tabId: number): Promise<void>;
  capture(tabId: number): Promise<void>;
}
interface SwScope {
  __bugpackTest: Hook;
  /** 每次 captureVisibleTab 一筆；image 是真正拍到的原圖 */
  __shots: { image?: string }[];
}

type SpyMode = { delayMs?: number; hang?: boolean };

/** 包住 captureVisibleTab：記錄次數與原圖；可先等一段時間再拍，或永不回覆 */
async function spyShots(sw: Worker, mode: SpyMode = {}): Promise<void> {
  await sw.evaluate(({ delayMs = 0, hang = false }) => {
    const raw = chrome.tabs.captureVisibleTab.bind(chrome.tabs) as (
      ...args: unknown[]
    ) => Promise<string>;
    const shots: { image?: string }[] = [];
    Object.assign(self, { __shots: shots });
    Object.assign(chrome.tabs, {
      captureVisibleTab: async (...args: unknown[]) => {
        const shot: { image?: string } = {};
        shots.push(shot);
        if (hang) return new Promise(() => {});
        if (delayMs > 0) await new Promise((done) => setTimeout(done, delayMs));
        shot.image = await raw(...args);
        return shot.image;
      },
    });
  }, mode);
}

const shotCount = (sw: Worker): Promise<number> =>
  sw.evaluate(() => (self as unknown as SwScope).__shots.length);

/** 最後一次拍到的整張圖裡，和頁面底色不同的像素比例；沒有圖就丟例外 */
function lastShotForeignRatio(sw: Worker): Promise<number> {
  return sw.evaluate(
    async ({ color, tolerance }) => {
      const image = (self as unknown as SwScope).__shots.at(-1)?.image;
      if (!image) throw new Error('沒有拍到圖');
      const bytes = Uint8Array.from(atob(image.split(',')[1] ?? ''), (c) => c.charCodeAt(0));
      const bitmap = await createImageBitmap(new Blob([bytes], { type: 'image/jpeg' }));
      const ctx = new OffscreenCanvas(bitmap.width, bitmap.height).getContext('2d');
      if (!ctx) throw new Error('拿不到 2d context');
      ctx.drawImage(bitmap, 0, 0);
      const { data } = ctx.getImageData(0, 0, bitmap.width, bitmap.height);
      let foreign = 0;
      for (let i = 0; i < data.length; i += 4) {
        if (color.some((value, c) => Math.abs((data[i + c] ?? 0) - value) > tolerance)) {
          foreign += 1;
        }
      }
      return foreign / (data.length / 4);
    },
    { color: PAGE_COLOR, tolerance: TOLERANCE },
  );
}

/** 對照組：不藏 UI 直接拍一張，確認取樣看得到自己的 UI */
async function expectUiVisibleInRawShot(sw: Worker, page: Page): Promise<void> {
  await page.waitForTimeout(SHOT_INTERVAL_MS);
  const tabId = await tabIdOf(sw, page);
  await sw.evaluate(async (id) => {
    const { windowId } = await chrome.tabs.get(id);
    await chrome.tabs.captureVisibleTab(windowId, { format: 'jpeg', quality: 90 });
  }, tabId);
  expect(await lastShotForeignRatio(sw)).toBeGreaterThan(0.005);
}

async function toggleManual(sw: Worker, page: Page): Promise<void> {
  const tabId = await tabIdOf(sw, page);
  await sw.evaluate((id) => (self as unknown as SwScope).__bugpackTest.toggleManual(id), tabId);
}

/**
 * 開頁並等畫面更新穩定：剛載入的頁面在前 250ms 左右會有約 150ms 沒有 rAF，
 * 剛好碰上「150ms 內等不到畫面更新就不拍」，會時好時壞
 */
async function open(page: Page, url: string): Promise<void> {
  await page.goto(url);
  await page.bringToFront();
  await page.waitForFunction(() => performance.now() > 600);
}

const recBar = (page: Page) => page.getByTestId('bp-recbar');
const drawer = (page: Page) => page.locator('bugpack-root aside');
const shotRow = (page: Page) => page.getByTestId('bp-shot');
const copyButton = (page: Page) => page.getByTestId('bp-copy');

const expectImage = (page: Page) =>
  expect(shotRow(page).locator('[data-shot-ready="true"]')).toBeVisible();

async function expectNoImage(page: Page): Promise<void> {
  await expect(shotRow(page)).toHaveAttribute('data-status', 'failed');
  await expect(shotRow(page)).toContainText('No screenshot this time.');
}

async function readFullText(page: Page): Promise<string> {
  await page.getByTestId('bp-fulltext').click();
  const text = await page.getByTestId('bp-pre').evaluate((pre) => pre.textContent ?? '');
  await page.getByTestId('bp-back').click();
  return text;
}

/** 自己的宿主都沒有停在隱藏狀態 */
async function expectUiRestored(page: Page): Promise<void> {
  const hosts = await page.evaluate(() =>
    [...document.querySelectorAll('bugpack-root, bugpack-recbar')].map((el) => ({
      hidden: el.hasAttribute('data-bp-shot-hidden'),
      opacity: getComputedStyle(el).opacity,
    })),
  );
  expect(hosts.length).toBeGreaterThan(0);
  for (const host of hosts) expect(host).toEqual({ hidden: false, opacity: '1' });
}

const grantClipboard = (context: BrowserContext, url: string) =>
  context.grantPermissions(['clipboard-read', 'clipboard-write'], { origin: new URL(url).origin });

const clipboardTypes = (page: Page) =>
  page.evaluate(async () => (await navigator.clipboard.read()).flatMap((item) => [...item.types]));

/** 走完兩步：先文字、後圖片 */
async function copyTwoSteps(page: Page): Promise<void> {
  await expect(copyButton(page)).toHaveText('Copy for AI');
  await copyButton(page).click();
  await expect.poll(() => clipboardTypes(page)).toEqual(['text/plain']);
  expect(await page.evaluate(() => navigator.clipboard.readText())).toContain('**Screenshot**');
  await expect(copyButton(page)).toHaveText('Copy screenshot next');
  await copyButton(page).click();
  await expect.poll(() => clipboardTypes(page)).toEqual(['image/png']);
}

const median = (values: number[]): number =>
  [...values].sort((a, b) => a - b)[Math.floor(values.length / 2)] ?? NaN;

/** 擷取 5 次，量從快捷鍵處理函式開始到抽屜畫好（ISOLATED 畫完才回覆）的時間 */
async function measureCaptures(sw: Worker, page: Page, label: string): Promise<void> {
  const tabId = await tabIdOf(sw, page);
  const times: number[] = [];
  for (let i = 0; i < 5; i += 1) {
    await page.waitForTimeout(SHOT_INTERVAL_MS);
    times.push(
      await sw.evaluate(async (id) => {
        const start = performance.now();
        await (self as unknown as SwScope).__bugpackTest.capture(id);
        return performance.now() - start;
      }, tabId),
    );
    await expect(drawer(page)).toBeVisible();
    await page.keyboard.press('Escape');
    await expect(drawer(page)).toHaveCount(0);
  }
  console.log(
    `[T079] 擷取到抽屜（${label}）：${times.map(Math.round).join('/')}ms，中位數 ${Math.round(median(times))}ms`,
  );
  expect(median(times)).toBeLessThanOrEqual(1000);
  expect(Math.max(...times)).toBeLessThanOrEqual(2000);
}

// ── 三條路徑都有縮圖，而且拍不到自己的 UI ──

test('Dashcam 擷取：有縮圖；抽屜開著再擷取，圖裡沒有抽屜，焦點與 Esc 照常', async ({
  sw,
  page,
  plainUrl,
}) => {
  await spyShots(sw);
  await open(page, plainUrl);
  await capture(sw, page);
  await expectImage(page);
  expect(await readFullText(page)).toContain('**Screenshot**');
  await page.getByTestId('bp-shot-remove').focus();

  await page.waitForTimeout(SHOT_INTERVAL_MS);
  await capture(sw, page);
  await expectImage(page);
  expect(await shotCount(sw)).toBe(2);
  expect(await lastShotForeignRatio(sw)).toBe(0);
  await expectUiRestored(page);
  await expectUiVisibleInRawShot(sw, page);

  expect(
    await page.evaluate(() => !!document.querySelector('bugpack-root')?.shadowRoot?.activeElement),
  ).toBe(true);
  // 長按 Esc 關掉檢視層：重複的 keydown 不可接著關抽屜
  await page.getByTestId('bp-shot-thumb').click();
  await expect(page.getByTestId('bp-shot-viewer')).toBeVisible();
  await page.keyboard.down('Escape');
  await page.keyboard.down('Escape');
  await page.keyboard.up('Escape');
  await expect(page.getByTestId('bp-shot-viewer')).toHaveCount(0);
  await expect(drawer(page)).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(drawer(page)).toHaveCount(0);
});

for (const [name, stop] of [
  ['快捷鍵（SW 停止）', toggleManual],
  ['錄製條的停止鈕', (_sw: Worker, page: Page) => page.getByTestId('bp-recbar-stop').click()],
] as const) {
  test(`手動錄製由${name}停止：有縮圖，圖裡沒有錄製條`, async ({ sw, page, plainUrl }) => {
    await spyShots(sw);
    await open(page, plainUrl);
    await toggleManual(sw, page);
    await expect(recBar(page)).toBeVisible();
    await expectUiVisibleInRawShot(sw, page);

    await page.waitForTimeout(SHOT_INTERVAL_MS);
    await stop(sw, page);
    await expectImage(page);
    await expect(recBar(page)).toHaveCount(0);
    expect(await shotCount(sw)).toBe(2);
    expect(await lastShotForeignRatio(sw)).toBe(0);
    await expectUiRestored(page);
  });
}

test('錄製開始後立刻擷取：拍照期間才掛載的錄製條不入鏡', async ({ sw, page, plainUrl }) => {
  // 錄製條先讀 ui 狀態才掛載；讓它在拍照中途（按下快門之前）才讀完
  await spyShots(sw, { delayMs: 250 });
  await open(page, plainUrl);
  const tabId = await tabIdOf(sw, page);
  await sw.evaluate(async (id) => {
    await chrome.scripting.executeScript({
      target: { tabId: id },
      func: () => {
        const area = chrome.storage.local;
        const raw = area.get.bind(area) as (keys: unknown) => Promise<unknown>;
        Object.assign(area, {
          get: async (keys: unknown) => {
            if (JSON.stringify(keys)?.includes('ui')) {
              await new Promise((done) => setTimeout(done, 80));
            }
            return raw(keys);
          },
        });
      },
    });
  }, tabId);
  await page.evaluate(() => {
    const seen: boolean[] = [];
    Object.assign(window, { __barHiddenAtMount: seen });
    new MutationObserver((records) => {
      for (const node of records.flatMap((record) => [...record.addedNodes])) {
        if (node instanceof HTMLElement && node.localName === 'bugpack-recbar') {
          seen.push(node.hasAttribute('data-bp-shot-hidden'));
        }
      }
    }).observe(document.documentElement, { childList: true });
  });

  await sw.evaluate(async (id) => {
    const hook = (self as unknown as SwScope).__bugpackTest;
    await hook.toggleManual(id);
    await hook.capture(id);
  }, tabId);
  await expectImage(page);
  await expect(recBar(page)).toBeVisible();
  // 前提：錄製條真的是在拍照期間掛上的
  expect(
    await page.evaluate(
      () => (window as unknown as { __barHiddenAtMount: boolean[] }).__barHiddenAtMount,
    ),
  ).toEqual([true]);
  expect(await lastShotForeignRatio(sw)).toBe(0);
  await expectUiRestored(page);
});

// ── 拍不到圖：抽屜與文字照常 ──

plainTest('一般 dist-e2e（沒有授權）：抽屜照常開、文字可複製、顯示沒拍到', async ({
  sw,
  page,
  context,
  plainUrl,
}) => {
  await grantClipboard(context, plainUrl);
  await open(page, plainUrl);
  await capture(sw, page);
  await expectNoImage(page);
  const text = await readFullText(page);
  expect(text).toContain('T079 plain page boom');
  expect(text).not.toContain('Screenshot');
  await copyButton(page).click();
  await expect
    .poll(async () =>
      (await page.evaluate(() => navigator.clipboard.readText())).replaceAll('\r\n', '\n'),
    )
    .toBe(text);
  // 沒有第二步
  await page.waitForTimeout(2200);
  await expect(copyButton(page)).toHaveText('Copy for AI');
  await page.getByTestId('bp-close').click();
  await measureCaptures(sw, page, '沒圖');
});

test('擷取到抽屜的耗時（有圖）', async ({ sw, page, plainUrl }) => {
  await spyShots(sw);
  await open(page, plainUrl);
  await measureCaptures(sw, page, '有圖');
  expect(await shotCount(sw)).toBe(5);
});

test('captureVisibleTab 永不回覆：2 秒內出抽屜，UI 沒有停在透明狀態', async ({
  sw,
  page,
  plainUrl,
}) => {
  await spyShots(sw, { hang: true });
  await open(page, plainUrl);
  await toggleManual(sw, page);
  await expect(recBar(page)).toBeVisible();

  // 錄製中按 Dashcam 擷取：抽屜與錄製條同時在
  let start = Date.now();
  await capture(sw, page);
  await expect(drawer(page)).toBeVisible();
  expect(Date.now() - start).toBeLessThan(2000);
  await expectNoImage(page);
  await expectUiRestored(page);

  // 抽屜開著時由錄製條停止
  start = Date.now();
  await page.getByTestId('bp-recbar-stop').click();
  await expect(recBar(page)).toHaveCount(0);
  expect(Date.now() - start).toBeLessThan(2000);
  await expect(drawer(page)).toBeVisible();
  await expectNoImage(page);
  await expectUiRestored(page);
  expect(await shotCount(sw)).toBe(2);
  expect(await readFullText(page)).toContain('**Mode**: manual');
});

test('拍照期間切到另一個分頁：沒有圖，文字照常', async ({ sw, page, context, plainUrl }) => {
  await open(page, plainUrl);
  const tabId = await tabIdOf(sw, page);
  // 另一頁也要是拍得到的頁面：about:blank 本來就拍不到，證明不了有檢查分頁
  const other = await context.newPage();
  await other.goto(`${plainUrl}other`);
  await page.bringToFront();
  await expect
    .poll(() => sw.evaluate(async (id) => (await chrome.tabs.get(id)).active, tabId))
    .toBe(true);
  await spyShots(sw, { delayMs: 300 });
  const captured = capture(sw, page);
  await expect.poll(() => shotCount(sw)).toBe(1);
  await other.bringToFront();
  await captured;
  // 前提：真的拍到了另一個分頁的畫面，是檢查把它丟掉的
  await expect
    .poll(() => sw.evaluate(() => !!(self as unknown as SwScope).__shots.at(-1)?.image))
    .toBe(true);
  await page.bringToFront();
  await expectNoImage(page);
  const text = await readFullText(page);
  expect(text).toContain('T079 plain page boom');
  expect(text).not.toContain('Screenshot');
});

test('設定關閉：不拍照、沒有截圖列，Markdown 只少了截圖說明', async ({ sw, page, plainUrl }) => {
  await spyShots(sw);
  await open(page, plainUrl);
  await capture(sw, page);
  await expectImage(page);
  const withShot = await readFullText(page);
  expect(await shotCount(sw)).toBe(1);

  await sw.evaluate(async () => {
    const { settings } = await chrome.storage.local.get('settings');
    await chrome.storage.local.set({
      settings: { ...(settings as object | undefined), attachScreenshot: false },
    });
  });
  await capture(sw, page);
  await expect(shotRow(page)).toHaveCount(0);
  await expect(copyButton(page)).toBeEnabled();
  const without = await readFullText(page);
  expect(await shotCount(sw)).toBe(1);

  // 兩次擷取的時間不同，錄製秒數不比
  const normalize = (text: string) => text.replace(/\*\*Duration\*\*: \d+s/, '**Duration**: Ns');
  const expected = withShot.split('\n').filter((line) => !line.startsWith('- **Screenshot**'));
  expect(expected.length).toBe(withShot.split('\n').length - 1);
  expect(normalize(without)).toBe(normalize(expected.join('\n')));
});

// ── 連按、兩步複製 ──

test('1 秒內連按 3 次擷取：抽屜開著且有圖，最多拍 2 次', async ({ sw, page, plainUrl }) => {
  await spyShots(sw);
  await open(page, plainUrl);
  const tabId = await tabIdOf(sw, page);
  await sw.evaluate(async (id) => {
    const hook = (self as unknown as SwScope).__bugpackTest;
    const presses = [0, 400, 800].map(async (delayMs) => {
      await new Promise((done) => setTimeout(done, delayMs));
      await hook.capture(id);
    });
    await Promise.all(presses);
  }, tabId);
  await expectImage(page);
  await expect(drawer(page)).toHaveCount(1);
  const count = await shotCount(sw);
  expect(count).toBeGreaterThanOrEqual(1);
  expect(count).toBeLessThanOrEqual(2);
  await expectUiRestored(page);
});

test('兩步複製：先文字後 PNG；停在第二步時再擷取，回到第一步並可再走完', async ({
  sw,
  page,
  context,
  plainUrl,
}) => {
  await grantClipboard(context, plainUrl);
  await open(page, plainUrl);
  await capture(sw, page);
  await expectImage(page);
  await copyTwoSteps(page);
  await expect(copyButton(page)).toHaveText('Copy screenshot next');

  await page.waitForTimeout(SHOT_INTERVAL_MS);
  await capture(sw, page);
  await expect(copyButton(page)).toHaveText('Copy for AI');
  await expectImage(page);
  await copyTwoSteps(page);
});

// ── 網頁環境 ──

test('嚴格 CSP 頁：縮圖真的畫出來，沒有 CSP 違規', async ({ sw, page }) => {
  const server = await startTrapServer();
  try {
    await open(page, server.localUrl('/csp'));
    await expect(page.locator('body')).toHaveAttribute('data-done', 'csp');
    await capture(sw, page);
    await expectImage(page);
    // 滑入動畫結束後再取樣
    await drawer(page).evaluate((el) =>
      Promise.all(el.getAnimations({ subtree: true }).map((animation) => animation.finished)),
    );
    const box = await page.getByTestId('bp-shot-thumb').boundingBox();
    if (!box) throw new Error('量不到縮圖位置');
    // 取縮圖中央：頁面底色是白的，沒畫出來時會是縮圖框的灰底
    const png = await page.screenshot({
      clip: { x: box.x + 30, y: box.y + 25, width: 30, height: 15 },
    });
    const whiteRatio = await sw.evaluate(async (base64) => {
      const bytes = Uint8Array.from(atob(base64), (c) => c.charCodeAt(0));
      const bitmap = await createImageBitmap(new Blob([bytes], { type: 'image/png' }));
      const ctx = new OffscreenCanvas(bitmap.width, bitmap.height).getContext('2d');
      if (!ctx) throw new Error('拿不到 2d context');
      ctx.drawImage(bitmap, 0, 0);
      const { data } = ctx.getImageData(0, 0, bitmap.width, bitmap.height);
      let white = 0;
      for (let i = 0; i < data.length; i += 4) {
        if (Math.min(data[i] ?? 0, data[i + 1] ?? 0, data[i + 2] ?? 0) >= 250) white += 1;
      }
      return white / (data.length / 4);
    }, png.toString('base64'));
    expect(whiteRatio).toBeGreaterThan(0.95);
    expect(
      await page.evaluate(
        () => (window as unknown as { __cspViolations: unknown[] }).__cspViolations,
      ),
    ).toEqual([]);
  } finally {
    await server.close();
  }
});

test('MAIN world 監聽 message 並走訪 DOM：全程看不到圖片內容與 canvas', async ({
  sw,
  page,
  context,
  plainUrl,
}) => {
  await grantClipboard(context, plainUrl);
  await page.addInitScript(() => {
    const report = { leaks: [] as string[], messages: 0, sawThumb: false, sawFull: false };
    Object.assign(window, { __spy: report });
    const suspicious = (value: unknown): boolean => {
      if (value instanceof Blob || value instanceof ImageBitmap) return true;
      if (typeof value === 'string') return value.includes('data:image');
      if (typeof value !== 'object' || value === null) return false;
      return Object.values(value).some(suspicious);
    };
    window.addEventListener(
      'message',
      (event) => {
        report.messages += 1;
        if (suspicious(event.data)) report.leaks.push('message');
      },
      true,
    );
    const walk = (root: ParentNode): void => {
      for (const el of root.querySelectorAll<HTMLElement>('*')) {
        if (el.localName === 'canvas') report.leaks.push('canvas');
        for (const { name, value } of el.attributes) {
          if (value.includes('data:image')) report.leaks.push(`${el.localName}[${name}]`);
        }
        if (el.dataset?.testid === 'bp-shot-canvas') {
          if (el.shadowRoot) report.leaks.push('open canvas host');
          if (el.dataset.shotReady === 'true') {
            if (el.closest('[data-testid="bp-shot-thumb"]')) report.sawThumb = true;
            else report.sawFull = true;
          }
        }
        for (const node of el.childNodes) {
          if (node.nodeType === Node.TEXT_NODE && node.nodeValue?.includes('data:image')) {
            report.leaks.push('text');
          }
        }
        if (el.shadowRoot) walk(el.shadowRoot);
      }
    };
    setInterval(() => walk(document), 10);
  });
  await open(page, plainUrl);
  await toggleManual(sw, page);
  await expect(recBar(page)).toBeVisible();
  await toggleManual(sw, page);
  await expectImage(page);
  await page.getByTestId('bp-shot-thumb').click();
  await expect(
    page.getByTestId('bp-shot-viewer').locator('[data-shot-ready="true"]'),
  ).toBeVisible();
  await page.waitForTimeout(100);
  await page.keyboard.press('Escape');
  await copyTwoSteps(page);

  const spy = await page.evaluate(
    () =>
      (
        window as unknown as {
          __spy: { leaks: string[]; messages: number; sawThumb: boolean; sawFull: boolean };
        }
      ).__spy,
  );
  expect(spy.leaks).toEqual([]);
  // 前提：監聽與走訪真的有在跑，而且走得到縮圖與檢視層的宿主
  expect(spy.messages).toBeGreaterThan(0);
  expect(spy.sawThumb).toBe(true);
  expect(spy.sawFull).toBe(true);
});
