// 預覽頁帶圖（T080）：http:// 站開預覽頁複製截圖、換頁後取回補拍、移除與復原、Esc 順序、跨 context 的鎖
// 都用 <all_urls> 副本，拍得到圖；包住 SW 的 captureVisibleTab 記錄次數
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
/** 錄製頁與換頁後新頁面的底色；都沒有在我們的 UI 用到 */
const OLD_COLOR: [number, number, number] = [0, 200, 120];
const NEW_COLOR: [number, number, number] = [200, 0, 160];

const pageHtml = (color: number[]) => `<!doctype html>
<html lang="en" style="background:rgb(${color.join(',')})">
<head><meta charset="utf-8"><title>T080</title></head>
<body></body></html>`;

interface Fixtures {
  /** 測試頁網址；/next 是另一個底色 */
  urlOf: (host: string, path?: string) => string;
}

const test = base.extend<Fixtures>({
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
  urlOf: async ({}, use) => {
    const server = createServer((req, res) => {
      const color = req.url?.startsWith('/next') ? NEW_COLOR : OLD_COLOR;
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' }).end(pageHtml(color));
    });
    await new Promise<void>((done) => server.listen(0, done));
    const { port } = server.address() as AddressInfo;
    await use((host, path = '/') => `http://${host}:${port}${path}`);
    server.closeAllConnections();
    await new Promise<void>((done) => server.close(() => done()));
  },
});

interface SwScope {
  __bugpackTest: {
    toggleManual(tabId: number): Promise<void>;
    manualShortcut(tabId: number): Promise<void>;
    popupCommand(command: 'openPending', tabId: number): Promise<void>;
    getPending(tabId: number): Promise<{ packId: string } | undefined>;
  };
  __shotCount: number;
  __releaseLock?: () => void;
}

/** 記錄 captureVisibleTab 的次數；delayMs：按下快門前先等一段時間 */
async function spyShots(sw: Worker, delayMs = 0): Promise<void> {
  await sw.evaluate((delay) => {
    const scope = self as unknown as SwScope;
    const raw = chrome.tabs.captureVisibleTab.bind(chrome.tabs) as (
      ...args: unknown[]
    ) => Promise<string>;
    scope.__shotCount = 0;
    Object.assign(chrome.tabs, {
      captureVisibleTab: async (...args: unknown[]) => {
        scope.__shotCount += 1;
        if (delay > 0) await new Promise((done) => setTimeout(done, delay));
        return raw(...args);
      },
    });
  }, delayMs);
}
const shotCount = (sw: Worker) => sw.evaluate(() => (self as unknown as SwScope).__shotCount);

/** 開頁並等畫面更新穩定：剛載入時有一小段沒有 rAF，會被當成等不到畫面更新而不拍 */
async function settle(page: Page): Promise<void> {
  await page.bringToFront();
  await page.waitForFunction(() => performance.now() > 600);
}

const toggleManual = (sw: Worker, tabId: number) =>
  sw.evaluate((id) => (self as unknown as SwScope).__bugpackTest.toggleManual(id), tabId);

/** 在 from 錄到一筆 console.error，整頁換到 to，等到打包可以取回；回傳分頁 id */
async function recordThenNavigate(
  sw: Worker,
  page: Page,
  from: string,
  to: string,
): Promise<number> {
  await page.goto(from);
  await settle(page);
  const tabId = await tabIdOf(sw, page);
  await toggleManual(sw, tabId);
  await expect(page.getByTestId('bp-recbar')).toBeVisible();
  await page.evaluate(() => console.error('T080 boom'));
  await page.goto(to);
  await expect
    .poll(() =>
      sw.evaluate(
        async (id) => !!(await (self as unknown as SwScope).__bugpackTest.getPending(id)),
        tabId,
      ),
    )
    .toBe(true);
  await settle(page);
  return tabId;
}

/** 等同在 Popup 按取回；回傳開出來的預覽頁 */
async function retrieve(sw: Worker, context: BrowserContext, tabId: number): Promise<Page> {
  const opened = context.waitForEvent('page');
  await sw.evaluate(
    (id) => (self as unknown as SwScope).__bugpackTest.popupCommand('openPending', id),
    tabId,
  );
  const preview = await opened;
  await expect(preview.getByTestId('bp-copy')).toBeVisible();
  return preview;
}

/** storage.session 裡的截圖紀錄（dataUrl 只回報有沒有） */
const storedShots = (sw: Worker) =>
  sw.evaluate(async () => {
    const all = await chrome.storage.session.get(null);
    return Object.entries(all)
      .filter(([key]) => key.startsWith('shot:'))
      .map(([, value]) => {
        const { status, kind, dataUrl } = value as Record<string, string | undefined>;
        return { status, kind, hasImage: !!dataUrl };
      });
  });

/** 存下的那張圖裡，和指定顏色不同的像素比例 */
const storedShotForeignRatio = (sw: Worker, color: number[]) =>
  sw.evaluate(async (expected) => {
    const all = await chrome.storage.session.get(null);
    const key = Object.keys(all).find((name) => name.startsWith('shot:'));
    const { dataUrl } = all[key ?? ''] as { dataUrl: string };
    const bytes = Uint8Array.from(atob(dataUrl.split(',')[1] ?? ''), (c) => c.charCodeAt(0));
    const bitmap = await createImageBitmap(new Blob([bytes], { type: 'image/jpeg' }));
    const ctx = new OffscreenCanvas(bitmap.width, bitmap.height).getContext('2d')!;
    ctx.drawImage(bitmap, 0, 0);
    const { data } = ctx.getImageData(0, 0, bitmap.width, bitmap.height);
    let foreign = 0;
    for (let i = 0; i < data.length; i += 4) {
      // 6：JPEG 壓縮的誤差
      if (expected.some((value, c) => Math.abs((data[i + c] ?? 0) - value) > 6)) foreign += 1;
    }
    return foreign / (data.length / 4);
  }, color);

const shotRow = (page: Page) => page.getByTestId('bp-shot');
const expectImage = (page: Page) =>
  expect(shotRow(page).locator('[data-shot-ready="true"]')).toBeVisible();

async function readFullText(page: Page): Promise<string> {
  await page.getByTestId('bp-fulltext').click();
  const text = await page.getByTestId('bp-pre').evaluate((pre) => pre.textContent ?? '');
  await page.getByTestId('bp-back').click();
  return text;
}

test('http 站：第一下複製文字，第二下開預覽頁，預覽頁直接從複製截圖開始', async ({
  sw,
  page,
  context,
  urlOf,
}) => {
  // 剪貼簿整個瀏覽器共用；app.test 不是安全來源不能授權，改從 localhost 讀
  const readerUrl = urlOf('localhost', '/reader');
  await context.grantPermissions(['clipboard-read', 'clipboard-write'], {
    origin: new URL(readerUrl).origin,
  });
  const reader = await context.newPage();
  await reader.goto(readerUrl);

  await page.goto(urlOf('app.test'));
  await settle(page);
  const tabId = await tabIdOf(sw, page);
  await toggleManual(sw, tabId);
  await expect(page.getByTestId('bp-recbar')).toBeVisible();
  await toggleManual(sw, tabId);
  await expectImage(page);

  const copy = page.getByTestId('bp-copy');
  await copy.click();
  await expect(copy).toHaveText('Text copied');
  await reader.bringToFront();
  await expect
    .poll(() => reader.evaluate(() => navigator.clipboard.readText()))
    .toContain('**Screenshot**');
  await page.bringToFront();
  await expect(copy).toHaveText('Open in new tab to copy screenshot');

  const opened = context.waitForEvent('page');
  await copy.click();
  const preview = await opened;
  const previewCopy = preview.getByTestId('bp-copy');
  await expect(previewCopy).toHaveText('Copy screenshot next');
  await expectImage(preview);
  expect(await readFullText(preview)).toContain('visible area at capture time');
  await previewCopy.click();
  await expect(previewCopy).toHaveText('Screenshot copied');
  await reader.bringToFront();
  await expect
    .poll(() =>
      reader.evaluate(async () =>
        (await navigator.clipboard.read()).flatMap((item) => [...item.types]),
      ),
    )
    .toEqual(['image/png']);
});

test('換頁到同主機：拍到新頁面並標明換頁後；重新整理與第二次取回沿用同一張', async ({
  sw,
  page,
  context,
  urlOf,
}) => {
  await spyShots(sw);
  const tabId = await recordThenNavigate(sw, page, urlOf('app.test'), urlOf('app.test', '/next'));
  const preview = await retrieve(sw, context, tabId);
  await expectImage(preview);
  await expect(shotRow(preview)).toContainText('Screenshot (after navigation)');
  expect(await storedShotForeignRatio(sw, NEW_COLOR)).toBe(0);
  const text = await readFullText(preview);
  expect(text).toContain('visible area after navigation');
  expect(text).toContain('T080 boom');

  await preview.reload();
  await expectImage(preview);
  await page.bringToFront();
  await page.waitForTimeout(SHOT_INTERVAL_MS);
  await expectImage(await retrieve(sw, context, tabId));
  expect(await shotCount(sw)).toBe(1);
});

test('換頁到不同主機：完全不拍，說明分頁已在其他網站，文字照常', async ({
  sw,
  page,
  context,
  urlOf,
}) => {
  await spyShots(sw);
  const tabId = await recordThenNavigate(sw, page, urlOf('app.test'), urlOf('other.test', '/next'));
  const preview = await retrieve(sw, context, tabId);
  await expect(shotRow(preview)).toContainText('the tab had moved to another site');
  expect(await shotCount(sw)).toBe(0);
  const text = await readFullText(preview);
  expect(text).toContain('T080 boom');
  expect(text).not.toContain('**Screenshot**');
});

test('設定關閉：取回時不拍，沒有截圖列', async ({ sw, page, context, urlOf }) => {
  await spyShots(sw);
  await sw.evaluate(async () => {
    const { settings } = await chrome.storage.local.get('settings');
    await chrome.storage.local.set({
      settings: { ...(settings as object | undefined), attachScreenshot: false },
    });
  });
  const tabId = await recordThenNavigate(sw, page, urlOf('app.test'), urlOf('app.test', '/next'));
  const preview = await retrieve(sw, context, tabId);
  await expect(shotRow(preview)).toHaveCount(0);
  expect(await shotCount(sw)).toBe(0);
  expect(await storedShots(sw)).toEqual([]);
});

test('預覽頁移除：storage 馬上沒有圖，可復原；重新整理後不再出現；丟掉打包後什麼都不留', async ({
  sw,
  page,
  context,
  urlOf,
}) => {
  const tabId = await recordThenNavigate(sw, page, urlOf('app.test'), urlOf('app.test', '/next'));
  const preview = await retrieve(sw, context, tabId);
  const record = (status: string, hasImage: boolean) => [
    { status, kind: 'afterNavigation', hasImage },
  ];
  await expectImage(preview);
  expect(await storedShots(sw)).toEqual(record('ok', true));

  await preview.getByTestId('bp-shot-remove').click();
  await expect.poll(() => storedShots(sw)).toEqual(record('removed', false));
  await preview.getByTestId('bp-shot-restore').click();
  await expectImage(preview);
  await expect.poll(() => storedShots(sw)).toEqual(record('ok', true));

  await preview.getByTestId('bp-shot-remove').click();
  await expect.poll(() => storedShots(sw)).toEqual(record('removed', false));
  await preview.reload();
  await expect(preview.getByTestId('bp-copy')).toBeVisible();
  await expect(shotRow(preview)).toHaveCount(0);

  await preview.getByTestId('preview-discard').click();
  await preview.getByTestId('preview-discard-confirm').click();
  await expect(preview.getByTestId('preview-empty')).toBeVisible();
  const keys = await sw.evaluate(async () => Object.keys(await chrome.storage.session.get(null)));
  expect(keys.filter((key) => /^(pending|shot):/.test(key))).toEqual([]);
});

test('有圖時按「確定丟掉」：打包與圖都刪掉', async ({ sw, page, context, urlOf }) => {
  const tabId = await recordThenNavigate(sw, page, urlOf('app.test'), urlOf('app.test', '/next'));
  const preview = await retrieve(sw, context, tabId);
  await expectImage(preview);
  await preview.getByTestId('preview-discard').click();
  await preview.getByTestId('preview-discard-confirm').click();
  await expect(preview.getByTestId('preview-empty')).toBeVisible();
  const keys = await sw.evaluate(async () => Object.keys(await chrome.storage.session.get(null)));
  expect(keys.filter((key) => /^(pending|shot):/.test(key))).toEqual([]);
});

test('新頁面開著抽屜時取回：抽屜不入鏡，拍完恢復可見', async ({ sw, page, context, urlOf }) => {
  // localhost 才有 Dashcam，換頁後能再開抽屜
  const tabId = await recordThenNavigate(sw, page, urlOf('localhost'), urlOf('localhost', '/next'));
  await capture(sw, page);
  await expect(page.locator('bugpack-root aside')).toBeVisible();
  await page.waitForTimeout(SHOT_INTERVAL_MS);
  const preview = await retrieve(sw, context, tabId);
  await expectImage(preview);
  expect(await storedShotForeignRatio(sw, NEW_COLOR)).toBe(0);
  await expect
    .poll(() =>
      page.locator('bugpack-root').evaluate((el) => ({
        hidden: el.hasAttribute('data-bp-shot-hidden'),
        opacity: getComputedStyle(el).opacity,
      })),
    )
    .toEqual({ hidden: false, opacity: '1' });

  // 對照組：不藏時抽屜真的會入鏡
  await page.bringToFront();
  await page.waitForTimeout(SHOT_INTERVAL_MS);
  await sw.evaluate(async (id) => {
    const { windowId } = await chrome.tabs.get(id);
    const dataUrl = await chrome.tabs.captureVisibleTab(windowId, { format: 'jpeg', quality: 90 });
    const all = await chrome.storage.session.get(null);
    const key = Object.keys(all).find((name) => name.startsWith('shot:'))!;
    await chrome.storage.session.set({ [key]: { ...(all[key] as object), dataUrl } });
  }, tabId);
  expect(await storedShotForeignRatio(sw, NEW_COLOR)).toBeGreaterThan(0.005);
});

test('確認態且檢視層開著按 Esc：先關檢視層，再按一次才取消確認；檢視層有淡入', async ({
  sw,
  page,
  context,
  urlOf,
}) => {
  const tabId = await recordThenNavigate(sw, page, urlOf('app.test'), urlOf('app.test', '/next'));
  const preview = await retrieve(sw, context, tabId);
  await expectImage(preview);
  const viewer = preview.getByTestId('bp-shot-viewer');
  const banner = preview.getByTestId('preview-banner');
  await preview.getByTestId('preview-discard').click();
  await preview.getByTestId('bp-shot-thumb').click();
  await expect(viewer).toBeVisible();
  const animation = () => viewer.evaluate((el) => getComputedStyle(el).animationName);
  expect(await animation()).toBe('bp-viewer-in');
  await preview.emulateMedia({ reducedMotion: 'reduce' });
  expect(await animation()).toBe('none');

  await preview.keyboard.press('Escape');
  await expect(viewer).toHaveCount(0);
  await expect(banner).toHaveAttribute('data-confirming', 'true');
  await preview.keyboard.press('Escape');
  await expect(banner).not.toHaveAttribute('data-confirming', 'true');
});

test('幾乎同時取回兩次（Popup 與快捷鍵）：只拍一次、只開一頁、不開始錄製', async ({
  sw,
  page,
  context,
  urlOf,
}) => {
  await spyShots(sw, 300);
  const tabId = await recordThenNavigate(sw, page, urlOf('app.test'), urlOf('app.test', '/next'));
  await sw.evaluate(async (id) => {
    const scope = self as unknown as SwScope;
    const { popupCommand, manualShortcut } = scope.__bugpackTest;
    const presses = [popupCommand('openPending', id), popupCommand('openPending', id)];
    // 再按一次快捷鍵：這時已標記取回、還在拍照
    while (scope.__shotCount === 0) await new Promise((done) => setTimeout(done, 5));
    await Promise.all([...presses, manualShortcut(id)]);
  }, tabId);
  await page.waitForTimeout(500);
  const previews = context.pages().filter((p) => p.url().includes('/src/preview/'));
  expect(previews).toHaveLength(1);
  expect(await shotCount(sw)).toBe(1);
  await expect(page.getByTestId('bp-recbar')).toHaveCount(0);
});

test('SW 與預覽頁共用同一把 Web Lock：一邊持鎖時另一邊的寫入要等', async ({
  sw,
  page,
  context,
  urlOf,
}) => {
  const tabId = await recordThenNavigate(sw, page, urlOf('app.test'), urlOf('app.test', '/next'));
  const preview = await retrieve(sw, context, tabId);
  await expectImage(preview);

  /** 占住鎖，直到在同一個 context 呼叫 release */
  const hold = () =>
    new Promise<void>((held) => {
      void navigator.locks.request('bugpack-session', () => {
        held();
        return new Promise<void>((release) => {
          (globalThis as unknown as SwScope).__releaseLock = release;
        });
      });
    });
  const release = () => (globalThis as unknown as SwScope).__releaseLock?.();

  // SW 持鎖：預覽頁的移除要等
  await sw.evaluate(hold);
  await preview.getByTestId('bp-shot-remove').click();
  await expect(preview.getByTestId('bp-shot-restore')).toBeVisible();
  await preview.waitForTimeout(300);
  expect((await storedShots(sw))[0]?.status).toBe('ok');
  await sw.evaluate(release);
  await expect.poll(async () => (await storedShots(sw))[0]?.status).toBe('removed');

  // 預覽頁持鎖：SW 刪除打包要等
  await preview.evaluate(hold);
  await preview.getByTestId('preview-discard').click();
  await preview.getByTestId('preview-discard-confirm').click();
  await preview.waitForTimeout(300);
  await expect(preview.getByTestId('preview-empty')).toHaveCount(0);
  expect(await storedShots(sw)).toHaveLength(1);
  await preview.evaluate(release);
  await expect(preview.getByTestId('preview-empty')).toBeVisible();
  expect(await storedShots(sw)).toEqual([]);
});
