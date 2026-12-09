// 預覽分頁截圖（T011、T029）：預覽正常（en、zh_TW，1280×720）、二段確認態（鍵盤進入，拍得到焦點框）、
// 已過期空狀態（en 1280、zh_TW 400）、已丟掉空狀態（en、zh_TW 1280）、400px 窄視窗 zh_TW
// 存 .claude/shots/t029/（R014 第 6.2 節的檔名），可用 BP_SHOTS_DIR 覆寫。打包直接寫進 storage.session（版面驗收用，不經錄製流程）
// T032：另拍丟掉失敗提示（en、zh_TW 各 1280／400）存 .claude/shots/t032/
// 同時檢查 R008 第 6 節的看點：1280×720 無外層捲軸、400px 無水平捲軸、<aside> 不是 fixed 且 ≤ 720px
import { mkdirSync } from 'node:fs';
import { resolve } from 'node:path';
import type { Page, Worker } from '@playwright/test';
import type { PendingPack } from '../../src/services/storage.ts';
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
const shotsDir = process.env.BP_SHOTS_DIR ?? resolve(repoRoot, '.claude/shots/t029');

function samplePack(now: number): PendingPack {
  const startedAt = now - 15_000;
  return {
    packId: 'shot-pack',
    tabId: 1,
    kind: 'navigation',
    createdAt: now,
    events: [
      {
        id: 'e1',
        type: 'click',
        timestamp: startedAt + 2_000,
        selector: 'button#checkout',
        text: 'Place order',
      },
      {
        id: 'e2',
        type: 'network',
        timestamp: startedAt + 2_300,
        method: 'POST',
        url: 'https://app.example.com/api/orders',
        status: 500,
        durationMs: 182,
        isFailed: true,
        failureKind: 'http',
        responseBody: '{"error":"Internal Server Error","contact":"ada@example.com"}',
      },
      {
        id: 'e3',
        type: 'console',
        timestamp: startedAt + 2_400,
        level: 'error',
        message: 'Order submit failed: 500',
        count: 1,
      },
    ],
    meta: {
      url: 'https://app.example.com/checkout?step=2',
      viewport: '1280x720',
      userAgent: 'Mozilla/5.0',
      lateInjection: true,
      startedAt,
      endedAt: now,
      dropped: { quota: 0, expired: 0 },
    },
  };
}

async function seed(sw: Worker): Promise<string> {
  const pack = samplePack(Date.now());
  await sw.evaluate(async (value) => {
    await chrome.storage.session.set({ [`pending:${value.packId}`]: value });
  }, pack);
  return pack.packId;
}

async function expectNoScroll(page: Page, axis: 'x' | 'y'): Promise<void> {
  const size = await page.evaluate(() => ({
    scrollWidth: document.documentElement.scrollWidth,
    scrollHeight: document.documentElement.scrollHeight,
    innerWidth: window.innerWidth,
    innerHeight: window.innerHeight,
  }));
  if (axis === 'x') expect(size.scrollWidth).toBeLessThanOrEqual(size.innerWidth);
  else expect(size.scrollHeight).toBeLessThanOrEqual(size.innerHeight);
}

/**
 * 用鍵盤進入「丟掉」確認態（T029）：Tab 到「丟掉這次打包」再按 Enter。
 * 滑鼠 click 不會觸發 :focus-visible，截圖拍不到焦點框；鍵盤進入後焦點落在「取消」且看得到焦點環
 */
async function enterConfirmByKeyboard(page: Page): Promise<void> {
  const discard = page.getByTestId('preview-discard');
  // 抽屜就緒時會用程式把焦點移進 <aside>（Drawer 的 visible effect）。先等這件事發生，
  // 否則 Tab 到一半焦點會被搶走（隨機失敗的主因：剛 goto 完、橫幅已出現但抽屜還在打包中）
  await expect(page.getByTestId('bp-summary')).toBeVisible();
  await expect
    .poll(() =>
      page.evaluate(() =>
        Boolean(document.querySelector('[data-testid="bp-state"]')?.contains(document.activeElement)),
      ),
    )
    .toBe(true);
  // 從文件開頭 Tab 到「丟掉」（它是文件裡第一個可聚焦元素）。
  // 只 blur 不夠：Chrome 的 Tab 起點仍停在原本的焦點（抽屜），要繞過瀏覽器外框才回到文件開頭，headless 下會隨機掉焦點；
  // 也不用 Shift+Tab（從第一個元素往回會離開文件）。改成在 <body> 最前面放一個暫時的起點（不在 Tab 順序裡、不佔版面），
  // 用程式聚焦它把起點設在文件開頭，再用鍵盤 Tab；Tab 到之後移除。
  // 前一步若是滑鼠操作，偶爾第一輪還不算鍵盤焦點（不是 :focus-visible）：整輪重來
  let focusVisible = false;
  for (let attempt = 0; attempt < 3 && !focusVisible; attempt += 1) {
    await page.evaluate(() => {
      const start = document.createElement('span');
      start.id = 'bp-e2e-tab-start';
      start.tabIndex = -1;
      start.style.cssText = 'position:fixed;top:0;left:0;width:0;height:0;overflow:hidden;';
      document.body.prepend(start);
      start.focus();
    });
    for (let i = 0; i < 40; i += 1) {
      await page.keyboard.press('Tab');
      if (await discard.evaluate((el) => el === document.activeElement)) break;
    }
    await page.evaluate(() => document.getElementById('bp-e2e-tab-start')?.remove());
    await expect(discard).toBeFocused();
    focusVisible = await discard.evaluate((el) => el.matches(':focus-visible'));
  }
  expect(focusVisible).toBe(true);
  await page.keyboard.press('Enter');
  const cancel = page.getByTestId('preview-discard-cancel');
  await expect(page.getByTestId('preview-banner')).toHaveAttribute('data-confirming', 'true');
  await expect(cancel).toBeFocused();
  // 焦點框真的畫得出來：2px 藍色焦點環（box-shadow），間隔色是橫幅的 red-50，不是白色
  const ring = await cancel.evaluate((el) => ({
    focusVisible: el.matches(':focus-visible'),
    shadow: getComputedStyle(el).boxShadow,
  }));
  expect(ring.focusVisible).toBe(true);
  expect(ring.shadow).toContain('rgb(37, 99, 235)');
  expect(ring.shadow).toContain('rgb(254, 242, 242)');
  // Tab 經過抽屜時捲動區可能被捲下去：重設回頂部，確認態截圖才拍得到完整的遮蔽卡（不移動焦點）
  await page.evaluate(() => {
    for (const el of document.querySelectorAll<HTMLElement>('body *')) {
      if (el.scrollTop > 0) el.scrollTop = 0;
    }
  });
  await expect(cancel).toBeFocused();
}

async function shot(page: Page, name: string): Promise<void> {
  await expect.poll(() => page.evaluate(() => document.getAnimations().length)).toBe(0);
  await page.screenshot({ path: resolve(shotsDir, name), animations: 'disabled' });
}

for (const lang of ['en', 'zh-TW'] as const) {
  const tag = lang === 'en' ? 'en' : 'zh_TW';
  test(`預覽分頁截圖（${lang}）`, async () => {
    mkdirSync(shotsDir, { recursive: true });
    const userDataDir = createUserDataDir();
    const context = await launchWithExtension(userDataDir, lang);
    try {
      const sw = await getServiceWorker(context);
      await waitForInstall(sw);
      const id = new URL(sw.url()).host;
      const packId = await seed(sw);
      const page = await context.newPage();
      await page.setViewportSize({ width: 1280, height: 720 });

      // 預覽正常
      await page.goto(`chrome-extension://${id}/src/preview/index.html?pack=${packId}`);
      await expect(page.getByTestId('preview-banner')).toBeVisible();
      await expect(page.getByTestId('bp-summary')).toBeVisible();
      await expect(page.locator('html')).toHaveAttribute('lang', lang === 'en' ? 'en' : 'zh-TW');
      await expect(page).toHaveTitle(
        lang === 'en' ? 'BugPack Preview · app.example.com' : 'BugPack 打包結果 · app.example.com',
      );
      const aside = await page.getByTestId('bp-state').evaluate((el) => ({
        position: getComputedStyle(el).position,
        width: el.getBoundingClientRect().width,
        shadow: getComputedStyle(el).boxShadow,
      }));
      expect(aside.position).not.toBe('fixed');
      expect(aside.width).toBeLessThanOrEqual(720);
      expect(aside.shadow).toBe('none');
      // 全部字級 ≥ 13px
      const minFont = await page.evaluate(() =>
        Math.min(
          ...[...document.querySelectorAll('body *')]
            .filter((el) => (el.textContent ?? '').trim() !== '' && el.children.length === 0)
            .map((el) => parseFloat(getComputedStyle(el).fontSize)),
        ),
      );
      expect(minFont).toBeGreaterThanOrEqual(13);
      await expectNoScroll(page, 'y');
      await expectNoScroll(page, 'x');
      // T029：橫幅不寫秒數；「丟掉」是中性灰無框文字（slate-600、透明底）
      const bannerText = await page.getByTestId('preview-banner-text').innerText();
      expect(bannerText).toBe(
        lang === 'en'
          ? 'Recording stopped because the page navigated or reloaded. Everything recorded before that is packed below.'
          : '頁面跳轉或重新載入，錄製已自動結束。跳轉前錄到的內容都在下面。',
      );
      expect(bannerText).not.toMatch(/\d/);
      const discardStyle = await page.getByTestId('preview-discard').evaluate((el) => ({
        color: getComputedStyle(el).color,
        background: getComputedStyle(el).backgroundColor,
        borderWidth: getComputedStyle(el).borderTopWidth,
      }));
      expect(discardStyle).toEqual({
        color: 'rgb(71, 85, 105)',
        background: 'rgba(0, 0, 0, 0)',
        borderWidth: '0px',
      });
      await shot(page, `preview-${tag}-1280.png`);

      if (lang === 'en') {
        // 1280px 確認態（鍵盤進入）
        await enterConfirmByKeyboard(page);
        await expectNoScroll(page, 'x');
        await shot(page, `preview-${tag}-1280-confirm.png`);
        await page.keyboard.press('Escape');
        await expect(page.getByTestId('preview-discard')).toBeFocused();
      } else {
        // 400px 窄視窗（zh_TW 才拍）：一般態與二段確認態（鍵盤進入）
        await page.setViewportSize({ width: 400, height: 720 });
        await expectNoScroll(page, 'x');
        await shot(page, `preview-${tag}-400.png`);
        await enterConfirmByKeyboard(page);
        await expect(page.getByTestId('preview-discard-confirm')).toBeVisible();
        await expectNoScroll(page, 'x');
        await shot(page, `preview-${tag}-400-confirm.png`);
        await page.getByTestId('preview-discard-cancel').click();
        await page.setViewportSize({ width: 1280, height: 720 });
      }

      // 已過期空狀態（直接開不存在的打包）
      await page.goto(`chrome-extension://${id}/src/preview/index.html?pack=expired-pack`);
      await expect(page.getByTestId('preview-empty')).toBeVisible();
      await expect(page.getByTestId('preview-empty')).toHaveAttribute('data-reason', 'expired');
      await expect(page.getByTestId('preview-empty-title')).toHaveText(
        lang === 'en' ? 'This pack has expired or was discarded' : '這份打包已過期或已被丟掉',
      );
      await expect(page).toHaveTitle(
        lang === 'en' ? 'BugPack · Pack expired' : 'BugPack · 打包已過期',
      );
      await expect(page.getByTestId('preview-empty')).not.toContainText(/pending/i);
      await expectNoScroll(page, 'x');
      if (lang === 'en') {
        await shot(page, `empty-expired-${tag}-1280.png`);
      } else {
        await page.setViewportSize({ width: 400, height: 720 });
        await expectNoScroll(page, 'x');
        await shot(page, `empty-expired-${tag}-400.png`);
        await page.setViewportSize({ width: 1280, height: 720 });
      }

      // 已丟掉空狀態（T029）：回到打包，確認丟掉 → SW 刪除後才切換
      await page.goto(`chrome-extension://${id}/src/preview/index.html?pack=${packId}`);
      await expect(page.getByTestId('preview-banner')).toBeVisible();
      await enterConfirmByKeyboard(page);
      await page.getByTestId('preview-discard-confirm').click();
      await expect(page.getByTestId('preview-empty')).toHaveAttribute('data-reason', 'discarded');
      await expect(page.getByTestId('preview-empty-title')).toHaveText(
        lang === 'en' ? 'Pack discarded' : '已丟掉這次打包',
      );
      await expect(page.getByTestId('preview-empty-next')).toHaveText(
        lang === 'en'
          ? 'To try again, go back to the page and reproduce the bug.'
          : '要重來的話，回到原頁面再重現一次 Bug。',
      );
      await expect(page).toHaveTitle(
        lang === 'en' ? 'BugPack · Pack discarded' : 'BugPack · 已丟掉這次打包',
      );
      // SW 真的刪了
      expect(
        await sw.evaluate(
          async (key) => Object.keys(await chrome.storage.session.get(key)).length,
          `pending:${packId}`,
        ),
      ).toBe(0);
      await expectNoScroll(page, 'x');
      await expectNoScroll(page, 'y');
      await shot(page, `empty-discarded-${tag}-1280.png`);
    } finally {
      await context.close();
      removeUserDataDir(userDataDir);
    }
  });
}

// T032：丟掉失敗提示（R017 第 5 節的檔名）。只在測試頁端覆寫 chrome.runtime.sendMessage 讓它回 { ok: false }，不動 SW
const errorShotsDir = process.env.BP_SHOTS_DIR_T032 ?? resolve(repoRoot, '.claude/shots/t032');

for (const lang of ['en', 'zh-TW'] as const) {
  const tag = lang === 'en' ? 'en' : 'zh_TW';
  test(`預覽分頁丟掉失敗提示截圖（${lang}）`, async () => {
    mkdirSync(errorShotsDir, { recursive: true });
    const userDataDir = createUserDataDir();
    const context = await launchWithExtension(userDataDir, lang);
    try {
      const sw = await getServiceWorker(context);
      await waitForInstall(sw);
      const id = new URL(sw.url()).host;
      const packId = await seed(sw);
      const page = await context.newPage();
      await page.setViewportSize({ width: 1280, height: 720 });
      await page.goto(`chrome-extension://${id}/src/preview/index.html?pack=${packId}`);
      await expect(page.getByTestId('preview-banner')).toBeVisible();
      await page.evaluate(() => {
        const failing = async () => ({ ok: false });
        // 直接 defineProperty 覆寫（chrome.runtime 上的屬性可能唯讀，一般指派不一定生效）
        Object.defineProperty(chrome.runtime, 'sendMessage', { value: failing, configurable: true });
      });

      // 鍵盤進確認態（焦點在「取消」），Shift+Tab 回到「確定丟掉」再按 Enter
      await enterConfirmByKeyboard(page);
      await page.keyboard.press('Shift+Tab');
      const confirm = page.getByTestId('preview-discard-confirm');
      await expect(confirm).toBeFocused();
      await page.keyboard.press('Enter');

      const error = page.getByTestId('preview-discard-error');
      await expect(error).toBeVisible();
      await expect(error).toHaveAttribute('role', 'alert');
      await expect(error).toHaveText(
        lang === 'en'
          ? 'Could not discard this pack. Try again or close this tab.'
          : '無法丟掉這次打包，請再試一次或關閉分頁。',
      );
      // 紅字 red-700、仍在確認態、焦點留在「確定丟掉」、打包還在
      expect(await error.evaluate((el) => getComputedStyle(el).color)).toBe('rgb(185, 28, 28)');
      await expect(page.getByTestId('preview-banner')).toHaveAttribute('data-confirming', 'true');
      await expect(confirm).toBeFocused();
      expect(
        await sw.evaluate(
          async (key) => Object.keys(await chrome.storage.session.get(key)).length,
          `pending:${packId}`,
        ),
      ).toBe(1);
      await page.evaluate(() => {
        for (const el of document.querySelectorAll<HTMLElement>('body *')) {
          if (el.scrollTop > 0) el.scrollTop = 0;
        }
      });

      await expectNoScroll(page, 'x');
      await expectNoScroll(page, 'y');
      await shot(page, resolve(errorShotsDir, `preview-discard-error-${tag}-1280.png`));
      await page.setViewportSize({ width: 400, height: 720 });
      await expect(error).toBeVisible();
      await expectNoScroll(page, 'x');
      await shot(page, resolve(errorShotsDir, `preview-discard-error-${tag}-400.png`));
    } finally {
      await context.close();
      removeUserDataDir(userDataDir);
    }
  });
}
