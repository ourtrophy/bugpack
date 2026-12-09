// T029 截圖與版面驗收（R014 第 2 節、第 6.2 節第 6 項）：抽屜 E3 盒「在新分頁開啟」失敗的簡短錯誤
// - playground 頁（宿主 html{font-size:62.5%}、*{color:red !important}），?state=e3&openTab=fail&lang=en|zh_TW
// - 截圖存 .claude/shots/t029/，可用 BP_SHOTS_DIR 覆寫
import { mkdirSync } from 'node:fs';
import { resolve } from 'node:path';
import { expect, test, type Page } from '@playwright/test';
import { createServer, type ViteDevServer } from 'vite';

const repoRoot = resolve(import.meta.dirname, '../..');
const shotsDir = process.env.BP_SHOTS_DIR ?? resolve(repoRoot, '.claude/shots/t029');

test.describe('抽屜 E3：在新分頁開啟失敗（playground）', () => {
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

  /** 開 E3 狀態並按「在新分頁開啟」（playground 回失敗），等錯誤出現 */
  async function openFailed(page: Page, lang: 'en' | 'zh_TW'): Promise<void> {
    await page.goto(`${baseUrl}/src/dev/drawer-playground.html?state=e3&openTab=fail&lang=${lang}`);
    await expect(page.locator('[data-testid="bp-state"]')).toHaveAttribute('data-state', 'e3');
    await page.waitForFunction(() => {
      const aside = document
        .querySelector('bugpack-root')
        ?.shadowRoot?.querySelector('[data-testid="bp-state"]');
      return !!aside && aside.getAnimations().every((a) => a.playState === 'finished');
    });
    await expect(page.getByTestId('bp-open-tab-error')).toHaveCount(0);
    await page.getByTestId('bp-open-tab').click();
    await expect(page.getByTestId('bp-open-tab-error')).toBeVisible();
    // 滑鼠移開，按鈕不留 hover 樣式
    await page.mouse.move(10, 10);
  }

  function measure(page: Page) {
    return page.evaluate(() => {
      const root = document.querySelector('bugpack-root')?.shadowRoot;
      const get = (id: string) => root?.querySelector<HTMLElement>(`[data-testid="${id}"]`) ?? null;
      const error = get('bp-open-tab-error')!;
      const errorStyle = getComputedStyle(error);
      const range = document.createRange();
      range.selectNodeContents(error);
      const aside = get('bp-state');
      const copy = get('bp-copy')!;
      return {
        fontSize: Number.parseFloat(errorStyle.fontSize),
        lineHeight: Number.parseFloat(errorStyle.lineHeight),
        fontWeight: errorStyle.fontWeight,
        color: errorStyle.color,
        height: error.getBoundingClientRect().height,
        textLeft: range.getBoundingClientRect().left,
        downloadLeft: get('bp-download')!.getBoundingClientRect().left,
        errorTop: error.getBoundingClientRect().top,
        actionsBottom: get('bp-download')!.parentElement!.getBoundingClientRect().bottom,
        boxBottom: get('bp-copy-failed')!.getBoundingClientRect().bottom,
        errorBottom: error.getBoundingClientRect().bottom,
        alertBoxes: root?.querySelectorAll('[role="alert"]').length ?? 0,
        iconsInBox: get('bp-copy-failed')!.querySelectorAll('svg').length,
        openTabDisabled: (get('bp-open-tab') as HTMLButtonElement).disabled,
        copyHeight: copy.getBoundingClientRect().height,
        copyBackground: getComputedStyle(copy).backgroundColor,
        preHeight: get('bp-pre')?.getBoundingClientRect().height ?? 0,
        asideScroll: aside ? aside.scrollWidth - aside.clientWidth : -1,
        docScroll: document.documentElement.scrollWidth - window.innerWidth,
      };
    });
  }

  for (const lang of ['en', 'zh_TW'] as const) {
    test(`${lang}（420px 抽屜）：錯誤在按鈕列正下方、對齊 pl-6、13px 單行，不搶主按鈕`, async ({
      page,
    }) => {
      await page.setViewportSize({ width: 1280, height: 720 });
      await openFailed(page, lang);
      await expect(page.getByTestId('bp-open-tab-error')).toHaveText(
        lang === 'en'
          ? 'Could not open a new tab. Try Download .md instead.'
          : '無法開啟新分頁，請改用「下載 .md」。',
      );
      const m = await measure(page);
      // 62.5% 宿主頁、*{color:red !important} 都不影響：13px/18px、font-medium、red-700
      expect(m.fontSize).toBe(13);
      expect(m.lineHeight).toBe(18);
      expect(m.fontWeight).toBe('500');
      expect(m.color).toBe('rgb(185, 28, 28)');
      // 單行（18px）、在按鈕列下方 8px（mt-2）、仍在紅盒內
      expect(m.height).toBe(18);
      expect(Math.round(m.errorTop - m.actionsBottom)).toBe(8);
      expect(m.errorBottom).toBeLessThanOrEqual(m.boxBottom);
      // 左緣和 Download 按鈕（pl-6）同一條線
      expect(Math.abs(m.textLeft - m.downloadLeft)).toBeLessThanOrEqual(0.5);
      // 沒有第二個提示框；盒內圖示只有標題的警示、Download、外開 3 顆
      expect(m.alertBoxes).toBe(1);
      expect(m.iconsInBox).toBe(3);
      // 失敗後按鈕解除停用；主按鈕仍是 40px 實心藍；全文區仍可讀
      expect(m.openTabDisabled).toBe(false);
      expect(m.copyHeight).toBe(40);
      expect(m.copyBackground).toBe('rgb(37, 99, 235)');
      expect(m.preHeight).toBeGreaterThanOrEqual(200);
      expect(m.docScroll).toBeLessThanOrEqual(0);
      await page.screenshot({
        path: resolve(shotsDir, `drawer-e3-open-tab-error-${lang}.png`),
        animations: 'disabled',
      });
    });
  }

  test('360px 窄視窗（en）：錯誤自然折 2 行、零水平捲軸', async ({ page }) => {
    await page.setViewportSize({ width: 360, height: 720 });
    await openFailed(page, 'en');
    const m = await measure(page);
    expect(m.fontSize).toBe(13);
    expect(m.height).toBe(36);
    expect(m.errorBottom).toBeLessThanOrEqual(m.boxBottom);
    expect(m.docScroll).toBeLessThanOrEqual(0);
    expect(m.asideScroll).toBeLessThanOrEqual(0);
    expect(m.copyHeight).toBe(40);
    await page.screenshot({
      path: resolve(shotsDir, 'drawer-e3-open-tab-error-narrow-360-en.png'),
      animations: 'disabled',
    });
  });
});
