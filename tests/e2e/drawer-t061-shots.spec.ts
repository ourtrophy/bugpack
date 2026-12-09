// T061 截圖與版面驗收（R025 第 9 節）：摘要卡「疑似業務錯誤」列
// - 抽屜：playground 頁（宿主 html{font-size:62.5%}、*{color:red !important}），?state=suspected、?lang=en|zh_TW
// - 情境：Console 0、Failed APIs 0、Suspected 1、User actions 5；不出現 E1 卡
// 截圖存 .claude/shots/t061/，可用 BP_SHOTS_DIR 覆寫
import { mkdirSync } from 'node:fs';
import { resolve } from 'node:path';
import { expect, test, type Page } from '@playwright/test';
import { createServer, type ViteDevServer } from 'vite';

const repoRoot = resolve(import.meta.dirname, '../..');
const shotsDir = process.env.BP_SHOTS_DIR ?? resolve(repoRoot, '.claude/shots/t061');

test.describe('抽屜摘要：疑似業務錯誤列（playground）', () => {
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

  async function open(page: Page, lang: 'en' | 'zh_TW'): Promise<void> {
    await page.goto(`${baseUrl}/src/dev/drawer-playground.html?state=suspected&lang=${lang}`);
    // 有疑似業務錯誤時不是 E1
    await expect(page.locator('[data-testid="bp-state"]')).toHaveAttribute('data-state', 'ready');
    await page.waitForFunction(() => {
      const aside = document
        .querySelector('bugpack-root')
        ?.shadowRoot?.querySelector('[data-testid="bp-state"]');
      return !!aside && aside.getAnimations().every((a) => a.playState === 'finished');
    });
  }

  /** 摘要卡各列的字級、高度、右緣（數值右緣要與上下列對齊） */
  function measure(page: Page) {
    return page.evaluate(() => {
      const root = document.querySelector('bugpack-root')?.shadowRoot;
      const summary = root?.querySelector<HTMLElement>('[data-testid="bp-summary"]');
      const list = summary?.querySelector('.space-y-1\\.5');
      const rows = Array.from(list?.children ?? []) as HTMLElement[];
      const suspected = root?.querySelector<HTMLElement>('[data-testid="bp-summary-suspected"]');
      const label = suspected?.firstElementChild as HTMLElement | null | undefined;
      const value = suspected?.lastElementChild as HTMLElement | null | undefined;
      const icon = suspected?.querySelector('svg');
      return {
        rowCount: rows.length,
        suspectedIndex: suspected ? rows.indexOf(suspected) : -1,
        // 每列最後一個子元素（數值）的右緣
        valueRights: rows.map((r) => r.lastElementChild?.getBoundingClientRect().right ?? 0),
        labelLefts: rows.map((r) => r.firstElementChild?.getBoundingClientRect().left ?? 0),
        suspectedHeight: suspected?.getBoundingClientRect().height ?? 0,
        labelFontSize: label ? Number.parseFloat(getComputedStyle(label).fontSize) : 0,
        valueFontSize: value ? Number.parseFloat(getComputedStyle(value).fontSize) : 0,
        labelColor: label ? getComputedStyle(label).color : '',
        valueText: value?.textContent ?? '',
        iconWidth: icon?.getBoundingClientRect().width ?? 0,
        // E1 卡標題（en／zh_TW）都不應出現
        e1Text:
          (root?.textContent?.includes('No console errors or failed APIs captured') ?? false) ||
          (root?.textContent?.includes('沒有擷取到 Console 錯誤或失敗的 API') ?? false),
      };
    });
  }

  for (const lang of ['en', 'zh_TW'] as const) {
    test(`疑似業務錯誤（${lang}）：Failed APIs 下方一列、13px、單行、數值與上下列右緣對齊`, async ({
      page,
    }) => {
      await page.setViewportSize({ width: 1280, height: 800 });
      await open(page, lang);
      const m = await measure(page);
      expect(m.e1Text).toBe(false);
      expect(m.rowCount).toBe(4);
      expect(m.suspectedIndex).toBe(2);
      expect(m.valueText).toBe('1');
      expect(m.labelFontSize).toBe(13);
      expect(m.valueFontSize).toBe(13);
      // 宿主頁 *{color:red !important} 不滲進來；amber-900 = rgb(120, 53, 15)
      expect(m.labelColor).toBe('rgb(120, 53, 15)');
      expect(m.iconWidth).toBe(14);
      // 單行：行高 20px＋上下 py-1 共 8px
      expect(m.suspectedHeight).toBe(28);
      // 右欄數值零錯位、左緣圖示與上下列標籤切齊
      for (const right of m.valueRights) expect(right).toBeCloseTo(m.valueRights[0]!, 0);
      for (const left of m.labelLefts) expect(left).toBeCloseTo(m.labelLefts[0]!, 0);
      mkdirSync(shotsDir, { recursive: true });
      await page.screenshot({
        path: resolve(shotsDir, `suspected-${lang}.png`),
        animations: 'disabled',
      });
    });
  }
});
