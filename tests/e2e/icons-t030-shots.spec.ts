// T030 截圖與筆畫量測（R015 第 3 節）：SVG 筆畫屬性 camelCase → kebab-case 前後對照
// - 抽屜：playground 頁（ready、E3 警示、打包中 spinner、已複製勾號）
// - 錄製條：真的擴充功能（dist-e2e/）＋本機測試伺服器（首次提示、打包失敗錯誤條、被取代資訊條）
// - 一律 1280×720、en；截圖存 .claude/shots/t030/，可用 BP_SHOTS_DIR 覆寫（改前拍到 .claude/shots/t030/before/）
import { mkdirSync } from 'node:fs';
import { resolve } from 'node:path';
import type { Page, Worker } from '@playwright/test';
import { createServer, type ViteDevServer } from 'vite';
import { capture, expect, getBadge, tabIdOf, test } from './fixtures.ts';
import type { UiState } from '../../src/services/storage.ts';

const repoRoot = resolve(import.meta.dirname, '../..');
const shotsDir = process.env.BP_SHOTS_DIR ?? resolve(repoRoot, '.claude/shots/t030');

type HookScope = { __bugpackTest: { toggleManual(tabId: number): Promise<void> } };

function setUi(sw: Worker, ui: Partial<UiState>): Promise<void> {
  return sw.evaluate((value) => chrome.storage.local.set({ ui: value }), ui);
}

/** 首次提示已看過 2 次：不受提示干擾 */
const TIP_SEEN: Partial<UiState> = { recTipShownCount: 2, recTipDismissed: false };

async function startRecording(sw: Worker, page: Page): Promise<void> {
  const tabId = await tabIdOf(sw, page);
  await sw.evaluate((id) => (self as unknown as HookScope).__bugpackTest.toggleManual(id), tabId);
  await expect(page.getByTestId('bp-recbar')).toBeVisible();
}

/** 量 shadow root 內某個 svg 第一條 path 的實際筆畫（computed style，使用者座標系） */
function strokeOf(page: Page, host: string, selector: string) {
  return page.evaluate(
    ([hostTag, sel]) => {
      const svg = document.querySelector(hostTag)?.shadowRoot?.querySelector<SVGElement>(sel);
      const path = svg?.querySelector('path');
      if (!svg || !path) return null;
      const style = getComputedStyle(path);
      return {
        size: svg.getBoundingClientRect().width,
        strokeWidth: style.strokeWidth,
        strokeLinecap: style.strokeLinecap,
        strokeLinejoin: style.strokeLinejoin,
      };
    },
    [host, selector] as const,
  );
}

/** 錄製條外擴 16px 的裁切特寫（R015 第 3 節） */
async function shootBarCrop(page: Page, name: string, animations: 'disabled' | 'allow'): Promise<void> {
  const box = (await page.getByTestId('bp-recbar').boundingBox())!;
  const viewport = page.viewportSize()!;
  const pad = 16;
  const x = Math.max(0, box.x - pad);
  const y = Math.max(0, box.y - pad);
  await page.screenshot({
    path: resolve(shotsDir, `${name}.png`),
    animations,
    clip: {
      x,
      y,
      width: Math.min(viewport.width - x, box.width + pad * 2),
      height: Math.min(viewport.height - y, box.height + pad * 2),
    },
  });
}

/**
 * 讓 ISOLATED world 的 JSON.stringify 拋錯（CDP 進擴充功能的 isolated 執行環境改寫）：
 * 打包時 markdownFormatter 對點擊文字用 JSON.stringify → packAndOpen 拋錯 → 錄製條顯示錯誤
 */
async function breakIsolatedJson(page: Page): Promise<void> {
  const cdp = await page.context().newCDPSession(page);
  const contexts: Array<{ id: number; origin: string; auxData?: { type?: string } }> = [];
  cdp.on('Runtime.executionContextCreated', (event) => contexts.push(event.context));
  await cdp.send('Runtime.enable');
  const isolated = contexts.filter(
    (context) =>
      context.auxData?.type === 'isolated' && context.origin.startsWith('chrome-extension://'),
  );
  expect(isolated.length).toBeGreaterThan(0);
  for (const context of isolated) {
    await cdp.send('Runtime.evaluate', {
      contextId: context.id,
      expression: `(() => { JSON.stringify = () => { throw new Error('t030: pack fails'); }; })()`,
    });
  }
  await cdp.detach();
}

/** 讓 ISOLATED world 讀 chrome.storage.local 變慢：重現「停止並打包被較新的擷取取代」（同 recbar.spec.ts T028） */
async function slowIsolatedStorage(page: Page, delayMs: number): Promise<void> {
  const cdp = await page.context().newCDPSession(page);
  const contexts: Array<{ id: number; origin: string; auxData?: { type?: string } }> = [];
  cdp.on('Runtime.executionContextCreated', (event) => contexts.push(event.context));
  await cdp.send('Runtime.enable');
  const isolated = contexts.filter(
    (context) =>
      context.auxData?.type === 'isolated' && context.origin.startsWith('chrome-extension://'),
  );
  expect(isolated.length).toBeGreaterThan(0);
  for (const context of isolated) {
    await cdp.send('Runtime.evaluate', {
      contextId: context.id,
      expression: `(() => {
        const area = chrome.storage.local;
        const original = area.get.bind(area);
        area.get = (...args) => new Promise((resolve) => setTimeout(resolve, ${delayMs})).then(() => original(...args));
      })()`,
    });
  }
  await cdp.detach();
}

test.describe('T030：抽屜圖示（playground）', () => {
  let server: ViteDevServer;
  let baseUrl: string;

  test.beforeAll(async () => {
    mkdirSync(shotsDir, { recursive: true });
    server = await createServer({
      configFile: resolve(repoRoot, 'vite.playground.config.ts'),
      server: { port: 0, strictPort: false },
      logLevel: 'error',
    });
    await server.listen();
    const address = server.resolvedUrls?.local[0];
    if (!address) throw new Error('playground 伺服器沒有回報網址');
    baseUrl = address.replace(/\/$/, '');
  });

  test.afterAll(async () => {
    await server?.close();
  });

  /** 開 playground 並等抽屜滑入動畫結束、滑鼠移開 */
  async function openDrawer(page: Page, state: string): Promise<void> {
    await page.setViewportSize({ width: 1280, height: 720 });
    await page.goto(`${baseUrl}/src/dev/drawer-playground.html?state=${state}&lang=en`);
    await expect(page.locator('[data-testid="bp-state"]')).toBeVisible();
    await page.waitForFunction(() => {
      const aside = document
        .querySelector('bugpack-root')
        ?.shadowRoot?.querySelector('[data-testid="bp-state"]');
      return !!aside && aside.getAnimations().every((a) => a.playState === 'finished');
    });
    await page.mouse.move(10, 10);
  }

  async function shoot(page: Page, name: string): Promise<void> {
    await page.screenshot({ path: resolve(shotsDir, `${name}.png`), animations: 'disabled' });
  }

  test('ready、E3 警示、打包中、已複製：截圖', async ({ page }) => {
    await openDrawer(page, 'normal');
    await shoot(page, 'drawer-ready-en');

    await openDrawer(page, 'e3');
    await expect(page.getByTestId('bp-copy-failed')).toBeVisible();
    await shoot(page, 'drawer-e3-alert-en');

    await openDrawer(page, 'packing');
    await expect(page.locator('[data-testid="bp-state"]')).toHaveAttribute('data-state', 'packing');
    await shoot(page, 'drawer-packing-en');

    // 已複製：剪貼簿改成一定成功，點複製後拍勾號
    await openDrawer(page, 'normal');
    await page.evaluate(() => {
      Object.defineProperty(navigator.clipboard, 'writeText', {
        configurable: true,
        value: () => Promise.resolve(),
      });
    });
    await page.getByTestId('bp-copy').click();
    await page.mouse.move(10, 10);
    // 「已複製」只顯示一小段時間，看到就拍
    await expect(page.getByTestId('bp-copy')).toContainText('Copied');
    await shoot(page, 'drawer-copied-en');
  });

  test('筆畫量測：關閉 × 為 1.5px 圓端圓角；spinner 1.75、底軌 stroke-opacity 0.25', async ({
    page,
  }) => {
    await openDrawer(page, 'normal');
    expect(await strokeOf(page, 'bugpack-root', '[data-testid="bp-close"] svg')).toEqual({
      size: 16,
      strokeWidth: '1.5px',
      strokeLinecap: 'round',
      strokeLinejoin: 'round',
    });

    await openDrawer(page, 'packing');
    const spinner = await page.evaluate(() => {
      const svg = document.querySelector('bugpack-root')?.shadowRoot?.querySelector('svg.animate-spin');
      const circle = svg?.querySelector('circle');
      if (!svg || !circle) return null;
      return {
        strokeWidth: getComputedStyle(svg.querySelector('path')!).strokeWidth,
        strokeOpacity: getComputedStyle(circle).strokeOpacity,
      };
    });
    expect(spinner).toEqual({ strokeWidth: '1.75px', strokeOpacity: '0.25' });
  });
});

test.describe('T030：錄製條圖示（擴充功能）', () => {
  test.beforeAll(() => {
    mkdirSync(shotsDir, { recursive: true });
  });

  test('首次提示：截圖；放棄 × 為 1.5px 圓端', async ({ page, sw, server }) => {
    await page.setViewportSize({ width: 1280, height: 720 });
    await setUi(sw, { recTipShownCount: 0, recTipDismissed: false });
    await page.goto(server.testUrl());
    await startRecording(sw, page);
    await expect(page.getByTestId('bp-recbar-tip')).toBeVisible();
    await page.mouse.move(10, 10);
    await page.screenshot({ path: resolve(shotsDir, 'recbar-tip-en.png'), animations: 'disabled' });
    await shootBarCrop(page, 'recbar-tip-crop-en', 'disabled');
    expect(
      await strokeOf(page, 'bugpack-recbar', '[data-testid="bp-recbar-discard"] svg'),
    ).toMatchObject({ strokeWidth: '1.5px', strokeLinecap: 'round', strokeLinejoin: 'round' });
  });

  test('打包失敗錯誤條：截圖；14px 警示在 shadow root 內量到 1.3px 圓端（T047 新規格）', async ({
    page,
    sw,
    server,
  }) => {
    await page.setViewportSize({ width: 1280, height: 720 });
    await setUi(sw, TIP_SEEN);
    await page.goto(server.testUrl());
    await startRecording(sw, page);
    // 先有一筆帶文字的點擊（打包時會用到 JSON.stringify）
    await page.click('#push');
    await breakIsolatedJson(page);
    await page.getByTestId('bp-recbar-stop').click();
    await expect(page.getByTestId('bp-recbar-error')).toBeVisible({ timeout: 5_000 });
    await page.mouse.move(10, 10);
    await page.screenshot({ path: resolve(shotsDir, 'recbar-error-en.png'), animations: 'disabled' });
    await shootBarCrop(page, 'recbar-error-crop-en', 'disabled');
    expect(
      await strokeOf(page, 'bugpack-recbar', '[data-testid="bp-recbar-error"] svg'),
    ).toEqual({ size: 14, strokeWidth: '1.3px',strokeLinecap: 'round', strokeLinejoin: 'round' });
  });

  test('被較新的擷取取代：資訊條裁切截圖', async ({ page, sw, server }) => {
    await page.setViewportSize({ width: 1280, height: 720 });
    await setUi(sw, TIP_SEEN);
    await page.goto(server.localUrl());
    await expect.poll(() => getBadge(sw, page)).toBe('•');
    await startRecording(sw, page);
    // 移到左上角，避免被右側抽屜蓋住
    const timer = (await page.getByTestId('bp-recbar-timer').boundingBox())!;
    await page.mouse.move(timer.x + timer.width / 2, timer.y + timer.height / 2);
    await page.mouse.down();
    await page.mouse.move(120, 60, { steps: 12 });
    await page.mouse.up();
    await expect(page.getByTestId('bp-recbar')).toHaveAttribute('data-corner', 'tl');
    await page.waitForTimeout(300);

    await slowIsolatedStorage(page, 800);
    await page.getByTestId('bp-recbar-stop').click();
    await capture(sw, page);
    await expect(page.getByTestId('recbar-superseded')).toBeVisible({ timeout: 5_000 });
    // 'disabled' 會把資訊條的淡出動畫快轉到結尾（opacity 0），要用 'allow'
    await shootBarCrop(page, 'recbar-superseded-crop-en', 'allow');
  });
});
