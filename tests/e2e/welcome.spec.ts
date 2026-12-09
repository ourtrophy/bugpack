// 歡迎頁 E2E（T015）：全新 profile 安裝後自動開歡迎頁；1280×800 收合狀態無捲動（en、zh-TW、快捷鍵未設定）
// 截圖（一般、未設定、zh_TW）存 .claude/shots/t015/，可用 BP_SHOTS_DIR 覆寫
import { mkdirSync } from 'node:fs';
import { resolve } from 'node:path';
import type { BrowserContext, Page } from '@playwright/test';
import {
  createUserDataDir,
  expect,
  getServiceWorker,
  launchWithExtension,
  removeUserDataDir,
  test,
  waitForInstall,
} from './fixtures.ts';

const repoRoot = resolve(import.meta.dirname, '../..');
const shotsDir = process.env.BP_SHOTS_DIR ?? resolve(repoRoot, '.claude/shots/t015');
const WELCOME_PATH = '/src/welcome/index.html';

/** 等 SW 在安裝時開出的歡迎頁分頁，並調成 1280×800 */
async function findWelcomePage(context: BrowserContext): Promise<Page> {
  let welcome: Page | undefined;
  await expect
    .poll(() => {
      welcome = context.pages().find((page) => page.url().endsWith(WELCOME_PATH));
      return welcome !== undefined;
    })
    .toBe(true);
  const page = welcome as Page;
  await page.setViewportSize({ width: 1280, height: 800 });
  await page.waitForLoadState('load');
  return page;
}

/** 收合狀態不可捲動：scrollHeight <= innerHeight */
async function expectNoScroll(page: Page): Promise<void> {
  const size = await page.evaluate(() => ({
    scrollHeight: document.scrollingElement?.scrollHeight ?? Number.POSITIVE_INFINITY,
    innerHeight: window.innerHeight,
  }));
  expect(size.innerHeight).toBe(800);
  expect(size.scrollHeight, JSON.stringify(size)).toBeLessThanOrEqual(size.innerHeight);
}

async function withFreshProfile(
  lang: string,
  body: (context: BrowserContext) => Promise<void>,
): Promise<void> {
  const userDataDir = createUserDataDir();
  const context = await launchWithExtension(userDataDir, lang);
  try {
    await body(context);
  } finally {
    await context.close();
    removeUserDataDir(userDataDir);
  }
}

test.beforeAll(() => {
  mkdirSync(shotsDir, { recursive: true });
});

test('全新安裝後自動開歡迎頁：顯示實際按鍵、1280×800 無捲動', async () => {
  await withFreshProfile('en', async (context) => {
    const sw = await getServiceWorker(context);
    await waitForInstall(sw);
    const page = await findWelcomePage(context);
    // 只開一個歡迎頁
    expect(context.pages().filter((p) => p.url().endsWith(WELCOME_PATH))).toHaveLength(1);

    await expect(page).toHaveTitle('Welcome to BugPack');
    await expect(page.getByRole('heading', { level: 1 })).toHaveText('BugPack is installed');
    await expect(page.getByTestId('welcome-step-2')).toContainText(
      'Your localhost tabs are already recorded',
    );
    // 第 3 步：實際按鍵拆成鍵帽
    await expect(page.getByTestId('welcome-shortcut-capture-dashcam').locator('kbd')).toHaveText([
      'Ctrl',
      'Shift',
      'Y',
    ]);
    await expect(page.getByTestId('welcome-shortcut-toggle-manual-rec').locator('kbd')).toHaveText([
      'Ctrl',
      'Shift',
      'E',
    ]);
    await expect(page.getByTestId('welcome-shortcut-unset')).toHaveCount(0);
    await expectNoScroll(page);
    await page.screenshot({ path: resolve(shotsDir, 'welcome-en.png') });

    // 展開已知限制後允許自然捲動，6 條都在
    await page.getByTestId('welcome-limits-toggle').click();
    await expect(page.locator('#welcome-limits li')).toHaveCount(6);
    await expect(page.getByTestId('welcome-limits-toggle')).toHaveAttribute(
      'aria-expanded',
      'true',
    );
  });
});

test('快捷鍵未設定：顯示「Not set」與修改提示，仍無捲動；點連結開 chrome://extensions/shortcuts', async () => {
  await withFreshProfile('en', async (context) => {
    const sw = await getServiceWorker(context);
    await waitForInstall(sw);
    const page = await findWelcomePage(context);
    // 模擬 Chrome 沒指派 toggle-manual-rec（預設組合被保留時 shortcut 為空字串）
    await page.addInitScript(() => {
      const original = chrome.commands.getAll.bind(chrome.commands);
      chrome.commands.getAll = (async () =>
        (await original()).map((command) =>
          command.name === 'toggle-manual-rec' ? { ...command, shortcut: '' } : command,
        )) as typeof chrome.commands.getAll;
    });
    await page.reload();

    const manualRow = page.getByTestId('welcome-shortcut-toggle-manual-rec');
    await expect(manualRow.getByTestId('welcome-shortcut-unset')).toHaveText('Not set');
    await expect(manualRow.locator('kbd')).toHaveCount(0);
    await expect(page.getByTestId('welcome-shortcut-capture-dashcam').locator('kbd')).toHaveCount(
      3,
    );
    await expect(page.getByTestId('welcome-open-shortcuts')).toHaveText('Open shortcut settings');
    await expect(page.getByTestId('welcome-copy-url')).toHaveText('Copy URL');
    await expectNoScroll(page);
    await page.screenshot({ path: resolve(shotsDir, 'welcome-unset-en.png') });

    // 沒有 tabs 權限讀不到 chrome:// 分頁的網址，改由 Playwright 看新開的分頁
    const opened = context.waitForEvent('page');
    await page.getByTestId('welcome-open-shortcuts').click();
    const shortcutsPage = await opened;
    await expect.poll(() => shortcutsPage.url()).toContain('chrome://extensions/shortcuts');

    // T042：400px 窄版未設定列上下直排，不可水平溢出
    await page.bringToFront();
    await page.setViewportSize({ width: 400, height: 800 });
    const width = await page.evaluate(() => ({
      scrollWidth: document.scrollingElement?.scrollWidth ?? Number.POSITIVE_INFINITY,
      innerWidth: window.innerWidth,
    }));
    expect(width.scrollWidth, JSON.stringify(width)).toBeLessThanOrEqual(width.innerWidth);
    await page.screenshot({ path: resolve(shotsDir, 'welcome-unset-400-en.png'), fullPage: true });
  });
});

test('zh-TW：歡迎頁為繁體中文，1280×800 無捲動（含快捷鍵未設定）', async () => {
  await withFreshProfile('zh-TW', async (context) => {
    const sw = await getServiceWorker(context);
    await waitForInstall(sw);
    const page = await findWelcomePage(context);

    await expect(page).toHaveTitle('歡迎使用 BugPack');
    await expect(page.locator('html')).toHaveAttribute('lang', 'zh-TW');
    await expect(page.getByRole('heading', { level: 1 })).toHaveText('BugPack 安裝完成');
    // T042：徽章拿掉，改斷言 Dashcam 首次出現即附「行車記錄器」說明
    await expect(page.getByTestId('welcome-step-2')).toContainText('Dashcam');
    await expect(page.getByTestId('welcome-step-2')).toContainText('行車記錄器');
    await expect(page.getByTestId('welcome-shortcut-capture-dashcam').locator('kbd')).toHaveCount(
      3,
    );
    await expect(page.getByText('Your localhost tabs are already recorded')).toHaveCount(0);
    await expectNoScroll(page);
    await page.screenshot({ path: resolve(shotsDir, 'welcome-zh_TW.png') });

    // 繁中＋未設定（最高的版面）也不可捲動
    await page.addInitScript(() => {
      chrome.commands.getAll = (async () => [
        { name: 'capture-dashcam', shortcut: '', description: '' },
        { name: 'toggle-manual-rec', shortcut: '', description: '' },
      ]) as unknown as typeof chrome.commands.getAll;
    });
    await page.reload();
    await expect(page.getByTestId('welcome-shortcut-unset')).toHaveCount(2);
    await expect(page.getByTestId('welcome-copy-url')).toHaveText('複製網址');
    await expectNoScroll(page);
    await page.screenshot({ path: resolve(shotsDir, 'welcome-unset-zh_TW.png') });
  });
});

// ── T050／T069：頁尾隱私連結（只拍圖＋版面斷言） ─────────────────────────
// T069 起 links.ts 已填真實隱私頁網址，直接載入 dist-e2e，不再注入假值
const t069ShotsDir = process.env.BP_SHOTS_DIR ?? resolve(repoRoot, '.claude/shots/t069');
const REAL_PRIVACY_URL = 'https://github.com/ourtrophy/bugpack/blob/main/PRIVACY.md';

for (const lang of ['en', 'zh-TW'] as const) {
  test(`T050 截圖：歡迎頁頁尾隱私連結（${lang}，真實網址）`, async () => {
    mkdirSync(t069ShotsDir, { recursive: true });
    const suffix = lang === 'en' ? 'en' : 'zh_TW';
    const userDataDir = createUserDataDir();
    const context = await launchWithExtension(userDataDir, lang);
    try {
      const sw = await getServiceWorker(context);
      await waitForInstall(sw);
      const page = await findWelcomePage(context);
      const link = page.getByTestId('welcome-privacy-link');
      await expect(link).toHaveText(lang === 'en' ? 'Privacy policy' : '隱私權政策');
      await expect(link).toHaveAttribute('href', REAL_PRIVACY_URL);
      await expect(link).toHaveAttribute('target', '_blank');
      await expect(page.locator('a')).toHaveCount(1);
      await expect(page.locator('body')).not.toContainText(/donat|paypal|ko-fi|coffee|捐款|咖啡/i);

      // 與「已知限制」同一列（同高、垂直置中）且靠右：不另起一列
      const sameRow = async () => {
        const linkBox = await link.boundingBox();
        const toggleBox = await page.getByTestId('welcome-limits-toggle').boundingBox();
        expect(linkBox && toggleBox).toBeTruthy();
        expect(Math.abs((linkBox?.y ?? 0) - (toggleBox?.y ?? 1))).toBeLessThanOrEqual(1);
        expect(linkBox?.height).toBe(toggleBox?.height);
        expect(linkBox?.x ?? 0).toBeGreaterThan(toggleBox?.x ?? 0);
      };
      await sameRow();
      await expectNoScroll(page);
      await expect(page.locator('body')).not.toContainText('TODO_');
      await page.screenshot({ path: resolve(t069ShotsDir, `welcome-privacy-real-${suffix}.png`) });

      // 最高的版面（兩個快捷鍵都未設定）也不可捲動
      await page.addInitScript(() => {
        chrome.commands.getAll = (async () => [
          { name: 'capture-dashcam', shortcut: '', description: '' },
          { name: 'toggle-manual-rec', shortcut: '', description: '' },
        ]) as unknown as typeof chrome.commands.getAll;
      });
      await page.reload();
      await expect(page.getByTestId('welcome-shortcut-unset')).toHaveCount(2);
      await expectNoScroll(page);
      await page.screenshot({
        path: resolve(t069ShotsDir, `welcome-privacy-real-unset-${suffix}.png`),
      });

      // 400px 窄版：仍同列、無水平溢出
      await page.setViewportSize({ width: 400, height: 800 });
      await sameRow();
      const width = await page.evaluate(() => ({
        scrollWidth: document.scrollingElement?.scrollWidth ?? Number.POSITIVE_INFINITY,
        innerWidth: window.innerWidth,
      }));
      expect(width.scrollWidth, JSON.stringify(width)).toBeLessThanOrEqual(width.innerWidth);
      await page.screenshot({
        path: resolve(t069ShotsDir, `welcome-privacy-real-400-${suffix}.png`),
        fullPage: true,
      });
    } finally {
      await context.close();
      removeUserDataDir(userDataDir);
    }
  });
}
