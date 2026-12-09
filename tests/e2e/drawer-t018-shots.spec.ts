// T018 截圖與版面驗收（R012 第 6.2 節）：E3 含「Open in new tab」、全文底部設定頁連結、360px 窄視窗、設定頁 #redaction 聚焦
// - 抽屜：playground 頁（宿主 html{font-size:62.5%}、*{color:red !important}），?state=e3|full、?lang=en|zh_TW
// - 設定頁：真的擴充功能（dist-e2e/），開 #redaction 確認焦點在黑名單輸入框
// 截圖存 .claude/shots/t018/，可用 BP_SHOTS_DIR 覆寫
import { mkdirSync } from 'node:fs';
import { resolve } from 'node:path';
import { expect, test, type Page } from '@playwright/test';
import { createServer, type ViteDevServer } from 'vite';
import {
  createUserDataDir,
  getServiceWorker,
  launchWithExtension,
  removeUserDataDir,
  waitForInstall,
} from './fixtures.ts';

const repoRoot = resolve(import.meta.dirname, '../..');
const shotsDir = process.env.BP_SHOTS_DIR ?? resolve(repoRoot, '.claude/shots/t018');

test.describe('抽屜（playground）', () => {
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
    if (!address) throw new Error('playground 伺服器沒有回報網址');
    baseUrl = address.replace(/\/$/, '');
  });

  test.afterAll(async () => {
    await server?.close();
  });

  async function open(page: Page, state: 'e3' | 'full', lang: 'en' | 'zh_TW'): Promise<void> {
    await page.goto(`${baseUrl}/src/dev/drawer-playground.html?state=${state}&lang=${lang}`);
    await expect(page.locator('[data-testid="bp-state"]')).toHaveAttribute(
      'data-state',
      state === 'e3' ? 'e3' : 'fulltext',
    );
    await page.waitForFunction(() => {
      const aside = document
        .querySelector('bugpack-root')
        ?.shadowRoot?.querySelector('[data-testid="bp-state"]');
      return !!aside && aside.getAnimations().every((a) => a.playState === 'finished');
    });
  }

  /** 新元素的字級（62.5% 宿主頁仍要 ≥ 13px）、高度與是否單行 */
  function measure(page: Page) {
    return page.evaluate(() => {
      const root = document.querySelector('bugpack-root')?.shadowRoot;
      const get = (id: string) => root?.querySelector<HTMLElement>(`[data-testid="${id}"]`) ?? null;
      const info = (el: HTMLElement | null) =>
        el
          ? {
              fontSize: Number.parseFloat(getComputedStyle(el).fontSize),
              height: el.getBoundingClientRect().height,
              top: el.getBoundingClientRect().top,
              right: el.getBoundingClientRect().right,
              color: getComputedStyle(el).color,
            }
          : null;
      const link = get('bp-open-options');
      const prefix = link?.parentElement?.firstElementChild as HTMLElement | null;
      const aside = get('bp-state');
      return {
        openTab: info(get('bp-open-tab')),
        download: info(get('bp-download')),
        link: info(link),
        prefix: info(prefix),
        asideRight: aside?.getBoundingClientRect().right ?? 0,
        asideScroll: aside ? aside.scrollWidth - aside.clientWidth : -1,
        docScroll: document.documentElement.scrollWidth - window.innerWidth,
      };
    });
  }

  for (const lang of ['en', 'zh_TW'] as const) {
    test(`E3（${lang}）：Download 與 Open in new tab 同列、字級 13px、底部連結可見`, async ({
      page,
    }) => {
      await page.setViewportSize({ width: 1280, height: 720 });
      await open(page, 'e3', lang);
      const m = await measure(page);
      expect(m.openTab?.fontSize).toBe(13);
      expect(m.link?.fontSize).toBe(13);
      expect(m.prefix?.fontSize).toBe(13);
      expect(m.openTab?.color).not.toBe('rgb(255, 0, 0)');
      // 單列並排、高度 34px（不折字）
      expect(m.openTab?.top).toBe(m.download?.top);
      expect(m.openTab?.height).toBe(34);
      // 連結單行（min-h 24px）
      expect(m.link?.height).toBe(24);
      mkdirSync(shotsDir, { recursive: true });
      await page.screenshot({ path: resolve(shotsDir, `e3-${lang}.png`), animations: 'disabled' });
    });

    test(`全文（${lang}）：底部設定頁連結單行`, async ({ page }) => {
      await page.setViewportSize({ width: 1280, height: 720 });
      await open(page, 'full', lang);
      const m = await measure(page);
      expect(m.openTab).toBeNull();
      expect(m.link?.fontSize).toBe(13);
      expect(m.link?.height).toBe(24);
      expect(m.prefix?.top).toBe(m.link!.top + 3);
      mkdirSync(shotsDir, { recursive: true });
      await page.screenshot({
        path: resolve(shotsDir, `fulltext-${lang}.png`),
        animations: 'disabled',
      });
    });
  }

  test('360px 窄視窗（en、E3）：按鈕與連結自然折行、零水平捲軸、按鈕不折字', async ({ page }) => {
    await page.setViewportSize({ width: 360, height: 720 });
    await open(page, 'e3', 'en');
    const m = await measure(page);
    expect(m.docScroll).toBeLessThanOrEqual(0);
    expect(m.asideScroll).toBeLessThanOrEqual(0);
    // 折成兩列：Open in new tab 在 Download 下面，高度仍是 34px
    expect(m.openTab!.top).toBeGreaterThan(m.download!.top);
    expect(m.openTab?.height).toBe(34);
    // 問句與連結折成兩行，連結本身不斷行
    expect(m.link!.top).toBeGreaterThan(m.prefix!.top);
    expect(m.link?.height).toBe(24);
    mkdirSync(shotsDir, { recursive: true });
    await page.screenshot({
      path: resolve(shotsDir, 'e3-narrow-360-en.png'),
      animations: 'disabled',
    });
  });
});

test('設定頁 #redaction（en）：焦點在黑名單輸入框', async () => {
  mkdirSync(shotsDir, { recursive: true });
  const userDataDir = createUserDataDir();
  const context = await launchWithExtension(userDataDir, 'en');
  try {
    const sw = await getServiceWorker(context);
    await waitForInstall(sw);
    const id = new URL(sw.url()).host;
    const page = await context.newPage();
    await page.setViewportSize({ width: 1280, height: 800 });
    await page.goto(`chrome-extension://${id}/src/options/index.html#redaction`);
    const textarea = page.getByTestId('options-blacklist');
    await expect(textarea).toBeEnabled();
    await expect(textarea).toBeFocused();
    await expect(textarea).toBeInViewport();
    await expect.poll(() => page.evaluate(() => document.getAnimations().length)).toBe(0);
    await page.screenshot({
      path: resolve(shotsDir, 'options-redaction-focus-en.png'),
      animations: 'disabled',
    });
  } finally {
    await context.close();
    removeUserDataDir(userDataDir);
  }
});
