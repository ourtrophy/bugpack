// 設定頁截圖（T014）：整頁 en／zh_TW、快捷鍵未設定、400px 窄視窗、已知限制展開
// 存 .claude/shots/t014/，可用 BP_SHOTS_DIR 覆寫
// 本檔也涵蓋 T041（讀取失敗、網域表格）、T043（快捷鍵未設定 zh_TW、黑名單略過提示）、
// T045（黑名單已儲存徽章）、T069／T071（「關於」真實連結含 Ko-fi 捐款，存 .claude/shots/t071/）的截圖
// （原 T050 注入假捐款連結測試已於 T071 併入 T069／T071 測試）
// 注意：設定載入後 2,048 字元膠囊、開關等有 150ms 的 transition-colors；
// 不等過場結束就拍，會拍到「載入前（未選中）」的顏色（T014 第 2 輪退件根因），
// 所以截圖一律 animations: 'disabled'，並先等頁面沒有進行中的動畫
import { mkdirSync } from 'node:fs';
import { resolve } from 'node:path';
import type { Page } from '@playwright/test';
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
const shotsDir = process.env.BP_SHOTS_DIR ?? resolve(repoRoot, '.claude/shots/t014');

async function expectNoHorizontalScroll(page: Page): Promise<void> {
  const { scrollWidth, innerWidth } = await page.evaluate(() => ({
    scrollWidth: document.documentElement.scrollWidth,
    innerWidth: window.innerWidth,
  }));
  expect(scrollWidth).toBeLessThanOrEqual(innerWidth);
}

/** 等五個區塊都載入完成，且過場動畫都跑完 */
async function waitLoaded(page: Page): Promise<void> {
  await expect(page.getByTestId('options-domain-row')).toHaveCount(3);
  await expect(page.getByTestId('options-shortcut-capture-dashcam')).not.toHaveAttribute(
    'data-state',
    'loading',
  );
  await expect(page.getByTestId('options-redact-pii')).toBeVisible();
  await expect(page.getByTestId('options-blacklist')).toBeEnabled();
  await expect(page.getByTestId('options-default-preset')).toBeEnabled();
  await expect(page.getByTestId('options-max-body-2048')).toBeChecked();
  await expect.poll(() => page.evaluate(() => document.getAnimations().length)).toBe(0);
}

async function shot(page: Page, name: string, fullPage = true): Promise<void> {
  await page.screenshot({ path: resolve(shotsDir, name), fullPage, animations: 'disabled' });
}

for (const lang of ['en', 'zh-TW'] as const) {
  test(`設定頁截圖（${lang}）`, async () => {
    mkdirSync(shotsDir, { recursive: true });
    const userDataDir = createUserDataDir();
    const context = await launchWithExtension(userDataDir, lang);
    try {
      const sw = await getServiceWorker(context);
      await waitForInstall(sw);
      const id = new URL(sw.url()).host;
      const page = await context.newPage();
      await page.setViewportSize({ width: 1280, height: 800 });
      await page.goto(`chrome-extension://${id}/src/options/index.html`);
      await waitLoaded(page);
      // T072：確認真的以該語系載入（Linux 靠 env 決定語系，避免拿到英文還照拍）
      await expect(page.locator('html')).toHaveAttribute('lang', lang === 'en' ? 'en' : 'zh-TW');
      await expectNoHorizontalScroll(page);
      await shot(page, `options-full-${lang === 'en' ? 'en' : 'zh_TW'}.png`);
      if (lang !== 'en') return;

      // 已知限制展開
      await page.getByTestId('options-known-limits-toggle').click();
      await expect(page.locator('#options-known-limits li')).toHaveCount(6);
      await page.locator('#about').screenshot({
        path: resolve(shotsDir, 'options-about-limits-open-en.png'),
        animations: 'disabled',
      });

      // 快捷鍵未設定（toggle-manual-rec 回空字串）
      await page.addInitScript(() => {
        const original = chrome.commands.getAll.bind(chrome.commands);
        chrome.commands.getAll = (async () =>
          (await original()).map((command) =>
            command.name === 'toggle-manual-rec' ? { ...command, shortcut: '' } : command,
          )) as typeof chrome.commands.getAll;
      });
      await page.reload();
      await waitLoaded(page);
      await expect(page.getByTestId('options-shortcut-unset')).toHaveCount(1);
      await page.locator('#shortcuts').screenshot({
        path: resolve(shotsDir, 'options-shortcut-unset-en.png'),
        animations: 'disabled',
      });

      // 400px 窄視窗
      await page.setViewportSize({ width: 400, height: 800 });
      await expectNoHorizontalScroll(page);
      await shot(page, 'options-400px-en.png');
    } finally {
      await context.close();
      removeUserDataDir(userDataDir);
    }
  });
}

// T043：只拍圖的案例——快捷鍵未設定（zh_TW）、黑名單略過提示、400px 輸出區膠囊單行
test('設定頁截圖（T043：快捷鍵未設定 zh_TW、黑名單略過提示）', async () => {
  mkdirSync(shotsDir, { recursive: true });
  for (const lang of ['zh-TW', 'en'] as const) {
    const userDataDir = createUserDataDir();
    const context = await launchWithExtension(userDataDir, lang);
    try {
      const sw = await getServiceWorker(context);
      await waitForInstall(sw);
      const id = new URL(sw.url()).host;
      const page = await context.newPage();
      await page.setViewportSize({ width: 1280, height: 800 });
      if (lang === 'zh-TW') {
        // 快捷鍵未設定（toggle-manual-rec 回空字串）
        await page.addInitScript(() => {
          const original = chrome.commands.getAll.bind(chrome.commands);
          chrome.commands.getAll = (async () =>
            (await original()).map((command) =>
              command.name === 'toggle-manual-rec' ? { ...command, shortcut: '' } : command,
            )) as typeof chrome.commands.getAll;
        });
      }
      await page.goto(`chrome-extension://${id}/src/options/index.html`);
      await waitLoaded(page);
      if (lang === 'zh-TW') {
        // T072：確認真的以繁中載入
        await expect(page.locator('html')).toHaveAttribute('lang', 'zh-TW');
        await expect(page.getByTestId('options-shortcut-unset')).toHaveCount(1);
        await expect(page.getByTestId('options-shortcut-unset-reason')).toBeVisible();
        await page.locator('#shortcuts').screenshot({
          path: resolve(shotsDir, 'options-shortcut-unset-zh_TW.png'),
          animations: 'disabled',
        });
        continue;
      }

      // 黑名單：輸入單一字元後失焦 → 略過提示
      const textarea = page.getByTestId('options-blacklist');
      await textarea.fill('a\nProjectFalcon');
      await textarea.blur();
      await expect(page.getByTestId('options-blacklist-skipped')).toHaveText(
        'Skipped (too short): a',
      );
      await expect(page.getByTestId('options-redaction-saved')).toHaveAttribute(
        'data-visible',
        'false',
      );
      await expect.poll(() => page.evaluate(() => document.getAnimations().length)).toBe(0);
      await page.locator('#redaction').screenshot({
        path: resolve(shotsDir, 'options-blacklist-skipped-en.png'),
        animations: 'disabled',
      });

      // 400px：輸出區兩顆膠囊各自單行、沒有水平捲軸
      await page.setViewportSize({ width: 400, height: 800 });
      await expectNoHorizontalScroll(page);
      for (const value of [2048, 5120]) {
        const height = await page
          .getByTestId(`options-max-body-${value}`)
          .locator('xpath=..')
          .evaluate((el) => el.getBoundingClientRect().height);
        expect(height).toBeLessThanOrEqual(36);
      }
      const tops = await page
        .locator('[role="radiogroup"] label')
        .evaluateAll((els) => els.map((el) => Math.round(el.getBoundingClientRect().top)));
      expect(new Set(tops).size).toBe(1);
    } finally {
      await context.close();
      removeUserDataDir(userDataDir);
    }
  }
});

// T045：只拍圖的案例——遮蔽區「已儲存 · 3 項」徽章（en／zh_TW 1280px、en 400px）
// 徽章只亮 1 秒：用 page.clock 凍結計時器，徽章停在顯示狀態，等淡入過場結束才拍（R021 §4 第 6 點）
test('設定頁截圖（T045：黑名單已儲存 · 3 項徽章）', async () => {
  mkdirSync(shotsDir, { recursive: true });
  for (const lang of ['en', 'zh-TW'] as const) {
    const userDataDir = createUserDataDir();
    const context = await launchWithExtension(userDataDir, lang);
    try {
      const sw = await getServiceWorker(context);
      await waitForInstall(sw);
      const id = new URL(sw.url()).host;
      const page = await context.newPage();
      await page.clock.install();
      await page.setViewportSize({ width: 1280, height: 800 });
      await page.goto(`chrome-extension://${id}/src/options/index.html`);
      await waitLoaded(page);

      const textarea = page.getByTestId('options-blacklist');
      await textarea.fill('staging.mycompany.com\nProjectFalcon\nAcmeCorp');
      await textarea.blur();
      const badge = page.getByTestId('options-redaction-saved');
      await expect(badge).toHaveAttribute('data-visible', 'true');
      await expect(badge).toHaveText(lang === 'en' ? 'Saved · 3 items' : '已儲存 · 3 項');
      await expect(page.getByTestId('options-blacklist-skipped')).toHaveCount(0);
      await expect.poll(() => page.evaluate(() => document.getAnimations().length)).toBe(0);
      const suffix = lang === 'en' ? 'en' : 'zh_TW';
      await page.locator('#redaction').screenshot({
        path: resolve(shotsDir, `options-redaction-saved-${suffix}.png`),
        animations: 'disabled',
      });
      if (lang !== 'en') continue;

      // 400px：標題與徽章同一行、都不折行，整頁沒有水平捲軸
      await page.setViewportSize({ width: 400, height: 800 });
      await expectNoHorizontalScroll(page);
      const title = page.locator('#options-redaction-title');
      const titleBox = await title.boundingBox();
      const badgeBox = await badge.boundingBox();
      expect(titleBox).not.toBeNull();
      expect(badgeBox).not.toBeNull();
      if (titleBox && badgeBox) {
        expect(titleBox.height).toBeLessThanOrEqual(24);
        expect(badgeBox.height).toBeLessThanOrEqual(24);
        expect(Math.abs(titleBox.y + titleBox.height / 2 - (badgeBox.y + badgeBox.height / 2))).toBeLessThan(2);
        expect(badgeBox.x - (titleBox.x + titleBox.width)).toBeGreaterThanOrEqual(12);
      }
      await expect(badge).toHaveAttribute('data-visible', 'true');
      await expect.poll(() => page.evaluate(() => document.getAnimations().length)).toBe(0);
      await page.locator('#redaction').screenshot({
        path: resolve(shotsDir, 'options-redaction-saved-400px-en.png'),
        animations: 'disabled',
      });
    } finally {
      await context.close();
      removeUserDataDir(userDataDir);
    }
  }
});

// T041：只拍圖的案例——讀取設定失敗、網域表格（停用＋權限失效＋一般自訂）、窄版輸入長網域
test('設定頁截圖（T041：讀取失敗、網域表格各狀態）', async () => {
  mkdirSync(shotsDir, { recursive: true });
  const userDataDir = createUserDataDir();
  const context = await launchWithExtension(userDataDir, 'en');
  try {
    const sw = await getServiceWorker(context);
    await waitForInstall(sw);
    const id = new URL(sw.url()).host;
    const url = `chrome-extension://${id}/src/options/index.html`;

    // 1. 讀取失敗：讓讀 settings 的 chrome.storage.local.get 一律 reject（只影響這個分頁）
    const failing = await context.newPage();
    await failing.setViewportSize({ width: 1280, height: 800 });
    await failing.addInitScript(() => {
      const local = chrome.storage.local;
      const original = local.get.bind(local) as (keys: unknown) => Promise<unknown>;
      local.get = ((keys: unknown) =>
        keys === 'settings'
          ? Promise.reject(new Error('t041 shot: read failed'))
          : original(keys)) as typeof local.get;
    });
    await failing.goto(url);
    for (const testId of [
      'options-domains-load-failed',
      'options-redaction-load-failed',
      'options-output-load-failed',
    ]) {
      await expect(failing.getByTestId(testId)).toBeVisible();
    }
    await expect(failing.getByTestId('options-domain-list')).toHaveCount(0);
    await expect.poll(() => failing.evaluate(() => document.getAnimations().length)).toBe(0);
    await expectNoHorizontalScroll(failing);
    await shot(failing, 'options-load-failed-en.png');
    await failing.close();

    // 2. 網域表格：localhost 停用、一列權限失效、一列一般自訂（e2e 版有 http://*.test/* 權限）
    const page = await context.newPage();
    await page.setViewportSize({ width: 1280, height: 800 });
    await page.goto(url);
    await waitLoaded(page);
    await page
      .locator('[data-testid="options-domain-row"][data-pattern="*://localhost/*"]')
      .getByRole('switch')
      .click();
    await expect(
      page.locator(
        '[data-testid="options-domain-row"][data-pattern="*://localhost/*"] [data-testid="options-domain-status"]',
      ),
    ).toHaveAttribute('data-status', 'disabled');
    await page.evaluate(async () => {
      const { settings } = (await chrome.storage.local.get('settings')) as {
        settings: { dashcamDomains: { pattern: string; enabled: boolean; builtin: boolean }[] };
      };
      await chrome.storage.local.set({
        settings: {
          ...settings,
          dashcamDomains: [
            ...settings.dashcamDomains,
            { pattern: 'http://app.test/*', enabled: true, builtin: false },
            { pattern: 'https://staging.revoked-example.com/*', enabled: true, builtin: false },
          ],
        },
      });
    });
    await expect(page.getByTestId('options-domain-row')).toHaveCount(5);
    await expect(page.getByTestId('options-domain-regrant')).toHaveCount(1);
    await expect(page.getByTestId('options-saved')).toHaveAttribute('data-visible', 'false');
    await expect.poll(() => page.evaluate(() => document.getAnimations().length)).toBe(0);
    await page.locator('#domains').screenshot({
      path: resolve(shotsDir, 'options-domains-states-en.png'),
      animations: 'disabled',
    });

    // 3. 400px：同一張表在窄版＋輸入長網域看「將會授權」單行截斷
    await page.setViewportSize({ width: 400, height: 800 });
    await page
      .getByTestId('options-domain-input')
      .fill('very-long-subdomain.staging.example-company.com');
    const code = page.getByTestId('options-will-grant').locator('code');
    await expect(code).toHaveAttribute(
      'title',
      'https://very-long-subdomain.staging.example-company.com/*',
    );
    const lineCount = await code.evaluate(
      (el) => el.getBoundingClientRect().height / parseFloat(getComputedStyle(el).lineHeight),
    );
    expect(lineCount).toBeLessThan(2);
    await expectNoHorizontalScroll(page);
    await expect.poll(() => page.evaluate(() => document.getAnimations().length)).toBe(0);
    await page.locator('#domains').screenshot({
      path: resolve(shotsDir, 'options-domains-400px-en.png'),
      animations: 'disabled',
    });
  } finally {
    await context.close();
    removeUserDataDir(userDataDir);
  }
});

// ── T069／T071：「關於」用真實建置重拍（R007 #11），不注入任何假值 ─────────
// T071 起所有連結（含 Ko-fi 捐款）都是真實值；原 T050「注入假捐款連結」測試的斷言併入這裡
const t071ShotsDir = process.env.BP_SHOTS_DIR ?? resolve(repoRoot, '.claude/shots/t071');
const REPORT_MAILTO_PREFIX = /^mailto:support@ourtrophy\.net\?subject=BugPack%20report&body=/;

for (const lang of ['en', 'zh-TW'] as const) {
  test(`T069／T071 截圖：設定頁「關於」真實連結（${lang}）`, async () => {
    mkdirSync(t071ShotsDir, { recursive: true });
    const suffix = lang === 'en' ? 'en' : 'zh_TW';
    const userDataDir = createUserDataDir();
    const context = await launchWithExtension(userDataDir, lang);
    try {
      const sw = await getServiceWorker(context);
      await waitForInstall(sw);
      const id = new URL(sw.url()).host;
      const page = await context.newPage();
      await page.setViewportSize({ width: 1280, height: 800 });
      await page.goto(`chrome-extension://${id}/src/options/index.html`);
      await waitLoaded(page);
      // T072：確認真的以該語系載入
      await expect(page.locator('html')).toHaveAttribute('lang', lang === 'en' ? 'en' : 'zh-TW');

      const about = page.locator('#about');
      await expect(about.getByTestId('options-about-links').locator('a')).toHaveCount(3);
      await expect(page.getByTestId('options-link-privacy')).toHaveAttribute(
        'href',
        'https://github.com/ourtrophy/bugpack/blob/main/PRIVACY.md',
      );
      await expect(page.getByTestId('options-link-source')).toHaveAttribute(
        'href',
        'https://github.com/ourtrophy/bugpack',
      );
      const issues = page.getByTestId('options-link-issues');
      await expect(issues).toHaveAttribute('href', REPORT_MAILTO_PREFIX);
      // 原 T050：mailto 不開新分頁、內文帶擴充功能版本
      await expect(issues).not.toHaveAttribute('target', /.*/);
      const version = await sw.evaluate(() => chrome.runtime.getManifest().version);
      expect(decodeURIComponent((await issues.getAttribute('href')) ?? '')).toContain(
        `Extension version: ${version}`,
      );
      // 原 T050：一般網頁連結開新分頁
      await expect(page.getByTestId('options-link-privacy')).toHaveAttribute('target', '_blank');
      await expect(page.getByTestId('options-rules-source').locator('a')).toHaveAttribute(
        'href',
        'https://github.com/ourtrophy/bugpack/blob/HEAD/src/core/redactionRules.ts',
      );
      // T071：捐款列只有 Ko-fi 一個真實連結
      const donate = page.getByTestId('options-donate');
      await expect(donate).toHaveCount(1);
      const donateLink = donate.locator('a');
      await expect(donateLink).toHaveCount(1);
      await expect(donateLink).toHaveAttribute('href', 'https://ko-fi.com/ourtrophy');
      await expect(donateLink).toHaveAttribute('target', '_blank');
      await expect(donateLink).toHaveAttribute('rel', 'noopener');
      await expect(donate).toContainText('Ko-fi');
      await expect(donate).not.toContainText(/paypal/i);
      await expect(page.locator('body')).not.toContainText('TODO_');
      expect(await page.locator('[href*="TODO_"]').count()).toBe(0);

      await about.screenshot({
        path: resolve(t071ShotsDir, `options-about-real-${suffix}.png`),
        animations: 'disabled',
      });

      await page.setViewportSize({ width: 400, height: 800 });
      await expectNoHorizontalScroll(page);
      await about.screenshot({
        path: resolve(t071ShotsDir, `options-about-real-400-${suffix}.png`),
        animations: 'disabled',
      });
    } finally {
      await context.close();
      removeUserDataDir(userDataDir);
    }
  });
}
