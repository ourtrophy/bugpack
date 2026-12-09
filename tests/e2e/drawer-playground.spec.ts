// 抽屜 playground E2E：headless Chromium 對 playground 頁（宿主設 html{font-size:62.5%}、*{color:red !important}）
// - 抽屜本文字級 ≥ 13px、顏色不是宿主的紅色
// - writeText 失敗時改走 execCommand 仍能複製；兩者都失敗時出現 E3、全文被選取
// - 截圖（正常、E1、E3、全文）存主工作區 .claude/shots/t006/ 供美術審查
import { mkdirSync } from 'node:fs';
import { resolve } from 'node:path';
import { expect, test, type Page } from '@playwright/test';
import { createServer, type ViteDevServer } from 'vite';

const repoRoot = resolve(import.meta.dirname, '../..');
/** 截圖位置：可用 BP_SHOTS_DIR 覆寫（worktree 內工作時指向主工作區） */
const shotsDir = process.env.BP_SHOTS_DIR ?? resolve(repoRoot, '.claude/shots/t006');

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

test.use({ viewport: { width: 1280, height: 800 } });

async function openPlayground(page: Page, state: string, extraQuery = ''): Promise<void> {
  await page.goto(`${baseUrl}/src/dev/drawer-playground.html?state=${state}${extraQuery}`);
  await page.locator('[data-testid="bp-state"]').waitFor();
  // 等開啟動畫（160ms）結束再量／拍
  await page.waitForFunction(() => {
    const aside = document
      .querySelector('bugpack-root')
      ?.shadowRoot?.querySelector('[data-testid="bp-state"]');
    return !!aside && aside.getAnimations().every((a) => a.playState === 'finished');
  });
}

/** 讀 playground 提供的全文 */
function getMarkdown(page: Page): Promise<string> {
  return page.evaluate(
    () =>
      (window as unknown as { __BP_PLAYGROUND__: { markdown: string } }).__BP_PLAYGROUND__.markdown,
  );
}

/** 掃 shadow root 內所有直接含文字的元素，回傳字級與顏色 */
function measureTexts(page: Page) {
  return page.evaluate(() => {
    const root = document.querySelector('bugpack-root')?.shadowRoot;
    if (!root) throw new Error('找不到 bugpack-root');
    const results: { text: string; fontSize: number; color: string }[] = [];
    for (const el of root.querySelectorAll('*')) {
      const ownText = Array.from(el.childNodes)
        .filter((n) => n.nodeType === Node.TEXT_NODE)
        .map((n) => n.textContent ?? '')
        .join('')
        .trim();
      if (!ownText) continue;
      const style = getComputedStyle(el);
      results.push({
        text: ownText.slice(0, 40),
        fontSize: Number.parseFloat(style.fontSize),
        color: style.color,
      });
    }
    const aside = root.querySelector('[data-testid="bp-state"]') as HTMLElement;
    const asideStyle = getComputedStyle(aside);
    return {
      results,
      aside: { fontSize: Number.parseFloat(asideStyle.fontSize), color: asideStyle.color },
      hostRootFontSize: getComputedStyle(document.documentElement).fontSize,
      hostTextColor: getComputedStyle(document.querySelector('h1') as HTMLElement).color,
    };
  });
}

test('宿主 rem 縮小與全站紅字不影響抽屜：本文 ≥ 13px、不是紅色', async ({ page }) => {
  await openPlayground(page, 'normal');
  // 展開已知限制，讓量測涵蓋更多文字
  await page.locator('[data-testid="bp-limits-toggle"]').click();
  const m = await measureTexts(page);

  // 前提：宿主頁的惡意樣式確實生效
  // Chromium 有最小字級保護，62.5% 量到的是 12px 左右；只要確定小於預設 16px 即可
  expect(Number.parseFloat(m.hostRootFontSize)).toBeLessThan(16);
  expect(m.hostTextColor).toBe('rgb(255, 0, 0)');

  expect(m.aside.fontSize).toBeGreaterThanOrEqual(13);
  expect(m.aside.color).not.toBe('rgb(255, 0, 0)');
  expect(m.results.length).toBeGreaterThan(15);
  for (const r of m.results) {
    expect(r.fontSize, `「${r.text}」字級`).toBeGreaterThanOrEqual(13);
    expect(r.color, `「${r.text}」顏色`).not.toBe('rgb(255, 0, 0)');
  }

  await page.locator('[data-testid="bp-limits-toggle"]').click();
  mkdirSync(shotsDir, { recursive: true });
  await page.screenshot({ path: resolve(shotsDir, 'normal.png') });
});

test('開啟後不點任何東西，直接按 Esc 就能關閉（焦點已移進抽屜）', async ({ page }) => {
  await openPlayground(page, 'normal');
  await page.keyboard.press('Escape');
  await expect(page.locator('[data-testid="bp-state"]')).toHaveCount(0);
  // 宿主頁的 keydown 監聽沒收到抽屜裡的 Esc（keyGuard 隔離）
  await expect(page.locator('#host-log')).toHaveText('Drawer closed (reload to reopen).');
});

test('E1 狀態截圖', async ({ page }) => {
  await openPlayground(page, 'e1');
  await expect(page.locator('[data-testid="bp-state"]')).toHaveAttribute('data-state', 'e1');
  mkdirSync(shotsDir, { recursive: true });
  await page.screenshot({ path: resolve(shotsDir, 'e1.png') });
});

test('檢視全文：字級 ≥ 13px，截圖', async ({ page }) => {
  await openPlayground(page, 'full');
  await expect(page.locator('[data-testid="bp-state"]')).toHaveAttribute('data-state', 'fulltext');
  const markdown = await getMarkdown(page);
  await expect(page.locator('[data-testid="bp-pre"]')).toHaveText(markdown, {
    useInnerText: false,
  });
  const m = await measureTexts(page);
  for (const r of m.results) {
    expect(r.fontSize, `「${r.text}」字級`).toBeGreaterThanOrEqual(13);
    expect(r.color, `「${r.text}」顏色`).not.toBe('rgb(255, 0, 0)');
  }
  // 不能出現水平捲軸
  const overflow = await page.evaluate(() => {
    const pre = document
      .querySelector('bugpack-root')
      ?.shadowRoot?.querySelector('[data-testid="bp-pre"]') as HTMLElement;
    return pre.scrollWidth - pre.clientWidth;
  });
  expect(overflow).toBeLessThanOrEqual(0);
  mkdirSync(shotsDir, { recursive: true });
  await page.screenshot({ path: resolve(shotsDir, 'fulltext.png') });
});

test('writeText 被拒時改走 execCommand，剪貼簿內容等於全文', async ({ page, context }) => {
  await context.grantPermissions(['clipboard-read', 'clipboard-write'], { origin: baseUrl });
  await page.addInitScript(() => {
    const w = window as unknown as { __writeTextCalls: number; __execCalls: number };
    w.__writeTextCalls = 0;
    w.__execCalls = 0;
    Object.defineProperty(navigator.clipboard, 'writeText', {
      configurable: true,
      value: () => {
        w.__writeTextCalls += 1;
        return Promise.reject(new Error('e2e: writeText blocked'));
      },
    });
    const original = document.execCommand.bind(document);
    document.execCommand = (...args: Parameters<Document['execCommand']>) => {
      w.__execCalls += 1;
      return original(...args);
    };
  });
  await openPlayground(page, 'normal');
  const markdown = await getMarkdown(page);

  await page.locator('[data-testid="bp-copy"]').click();
  await expect(page.locator('[data-testid="bp-copy"]')).toContainText(
    'Copied — paste into Claude Code, Cursor, or Windsurf',
  );

  const calls = await page.evaluate(() => {
    const w = window as unknown as { __writeTextCalls: number; __execCalls: number };
    return { writeText: w.__writeTextCalls, exec: w.__execCalls };
  });
  expect(calls).toEqual({ writeText: 1, exec: 1 });
  // Windows 剪貼簿會把 LF 存成 CRLF，比對前統一換行
  const clip = await page.evaluate(() => navigator.clipboard.readText());
  expect(clip.replace(/\r\n/g, '\n')).toBe(markdown);
  // 備援 textarea 已移除
  expect(await page.locator('body > textarea').count()).toBe(0);
});

test('writeText 與 execCommand 都失敗：出現 E3、全文被選取', async ({ page }) => {
  await page.addInitScript(() => {
    Object.defineProperty(navigator.clipboard, 'writeText', {
      configurable: true,
      value: () => Promise.reject(new Error('e2e: writeText blocked')),
    });
    document.execCommand = () => false;
  });
  await openPlayground(page, 'normal');
  const markdown = await getMarkdown(page);

  await page.locator('[data-testid="bp-copy"]').click();
  await expect(page.locator('[data-testid="bp-state"]')).toHaveAttribute('data-state', 'e3');
  await expect(page.locator('[data-testid="bp-copy-failed"]')).toBeVisible();
  await expect(page.locator('[data-testid="bp-download"]')).toHaveText('Download .md');
  await expect(page.locator('[data-testid="bp-pre"]')).toBeVisible();

  const selected = await page.evaluate(() => window.getSelection()?.toString() ?? '');
  expect(selected).toBe(markdown);
  expect(await page.locator('body > textarea').count()).toBe(0);
});

test('E3 狀態截圖（playground ?state=e3）', async ({ page }) => {
  await openPlayground(page, 'e3');
  await expect(page.locator('[data-testid="bp-state"]')).toHaveAttribute('data-state', 'e3');
  mkdirSync(shotsDir, { recursive: true });
  await page.screenshot({ path: resolve(shotsDir, 'e3.png') });
});

// ── T009：全文遮蔽導覽、摘要數值字型 ──

/** T009 截圖位置：可用 BP_T009_SHOTS_DIR 覆寫 */
const t009ShotsDir = process.env.BP_T009_SHOTS_DIR ?? resolve(repoRoot, '.claude/shots/t009');

/**
 * 截圖前等「目前這處」落定：data-active 在第 index 處（0 起算）、底色已是 emerald-700、pre.scrollTop 連續兩次相同
 */
async function waitActiveSettled(page: Page, index: number): Promise<void> {
  const probe = () =>
    page.evaluate(() => {
      const root = document.querySelector('bugpack-root')?.shadowRoot;
      const pre = root?.querySelector('[data-testid="bp-pre"]') as HTMLElement | null;
      const active = root?.querySelector('[data-active="true"]') as HTMLElement | null;
      return {
        index: active?.dataset.bpMark ?? null,
        bg: active ? getComputedStyle(active).backgroundColor : null,
        scrollTop: pre?.scrollTop ?? -1,
      };
    });
  await expect.poll(async () => (await probe()).index).toBe(String(index));
  await expect.poll(async () => (await probe()).bg).toBe('rgb(4, 120, 87)');
  let last = -2;
  await expect
    .poll(async () => {
      const { scrollTop } = await probe();
      const stable = scrollTop === last;
      last = scrollTop;
      return stable;
    })
    .toBe(true);
}

async function shot(page: Page, name: string): Promise<void> {
  mkdirSync(t009ShotsDir, { recursive: true });
  await page.screenshot({ path: resolve(t009ShotsDir, name) });
}

/** 全文導覽的量測：目前這處是否在 <pre> 可視範圍、宿主頁捲動、pre 與按鈕幾何 */
function measureNav(page: Page) {
  return page.evaluate(() => {
    const root = document.querySelector('bugpack-root')?.shadowRoot;
    if (!root) throw new Error('找不到 bugpack-root');
    const pre = root.querySelector('[data-testid="bp-pre"]') as HTMLElement;
    const active = root.querySelector('[data-active="true"]') as HTMLElement | null;
    const nav = root.querySelector('[data-testid="bp-nav"]') as HTMLElement;
    const next = root.querySelector('[data-testid="bp-nav-next"]') as HTMLElement | null;
    const preRect = pre.getBoundingClientRect();
    const activeRect = active?.getBoundingClientRect();
    return {
      activeText: active?.textContent ?? null,
      activeVisible:
        !!activeRect && activeRect.top >= preRect.top && activeRect.bottom <= preRect.bottom,
      preScrollTop: pre.scrollTop,
      preScrollHeight: pre.scrollHeight,
      hostScrollY: window.scrollY,
      nextLeft: next?.getBoundingClientRect().left ?? null,
      navOverflow: nav.scrollWidth - nav.clientWidth,
      asideOverflow: (() => {
        const aside = root.querySelector('[data-testid="bp-state"]') as HTMLElement;
        return aside.scrollWidth - aside.clientWidth;
      })(),
    };
  });
}

test.describe('T009 全文遮蔽導覽', () => {
  // 視窗矮一點：全文放不下，捲動才有意義
  test.use({ viewport: { width: 1280, height: 520 } });

  test('– / N 起算；下一處兩次為 2 / N，目前這處在 <pre> 可視範圍；宿主頁不捲動、行高不變', async ({
    page,
  }) => {
    await page.emulateMedia({ reducedMotion: 'reduce' });
    await openPlayground(page, 'full');
    const markdown = await getMarkdown(page);
    const nav = page.locator('[data-testid="bp-nav"]');
    await expect(nav).toHaveAttribute('data-total', '3');
    await expect(page.locator('[data-testid="bp-nav-status"]')).toHaveText('3 redactions');
    await expect(page.locator('[data-testid="bp-nav-count"]')).toHaveText('– / 3');
    await expect(page.locator('[data-active="true"]')).toHaveCount(0);
    const before = await measureNav(page);

    // 宿主頁 <mark> 預設是黃底：抽屜的 <mark> 不可露出 #FFFF00
    const markBg = await page
      .locator('[data-testid="bp-mark"]')
      .first()
      .evaluate((el) => getComputedStyle(el).backgroundColor);
    expect(markBg).not.toBe('rgb(255, 255, 0)');

    await page.locator('[data-testid="bp-nav-next"]').click();
    await page.locator('[data-testid="bp-nav-next"]').click();
    await expect(page.locator('[data-testid="bp-nav-count"]')).toHaveText('2 / 3');
    await expect.poll(async () => (await measureNav(page)).activeVisible).toBe(true);
    const after = await measureNav(page);
    expect(after.activeText).toBe('[REDACTED_PARAM]');
    expect(after.hostScrollY).toBe(before.hostScrollY);
    expect(after.preScrollHeight).toBe(before.preScrollHeight);
    // 計數變化不會擠動按鈕
    expect(after.nextLeft).toBe(before.nextLeft);
    // pre 內容仍等於全文
    await expect(page.locator('[data-testid="bp-pre"]')).toHaveText(markdown, {
      useInnerText: false,
    });
    await waitActiveSettled(page, 1);
    // 只有一處是深色
    await expect(page.locator('[data-active="true"]')).toHaveCount(1);
    await shot(page, 'fulltext-nav-en.png');

    // 循環：第 3 處 → 再下一處回 1 / 3；上一處回 3 / 3
    await page.locator('[data-testid="bp-nav-next"]').click();
    await expect(page.locator('[data-testid="bp-nav-count"]')).toHaveText('3 / 3');
    await page.locator('[data-testid="bp-nav-next"]').click();
    await expect(page.locator('[data-testid="bp-nav-count"]')).toHaveText('1 / 3');
    await page.locator('[data-testid="bp-nav-prev"]').click();
    await expect(page.locator('[data-testid="bp-nav-count"]')).toHaveText('3 / 3');
    await expect.poll(async () => (await measureNav(page)).activeVisible).toBe(true);
    expect((await measureNav(page)).hostScrollY).toBe(before.hostScrollY);
  });

  test('預設動效（smooth）也會捲到目前這處', async ({ page }) => {
    await openPlayground(page, 'full');
    await page.locator('[data-testid="bp-nav-prev"]').click();
    await expect(page.locator('[data-testid="bp-nav-count"]')).toHaveText('3 / 3');
    await expect.poll(async () => (await measureNav(page)).activeVisible).toBe(true);
    expect((await measureNav(page)).preScrollTop).toBeGreaterThan(0);
  });

  test('0 處遮蔽：只顯示 No sensitive data detected，沒有按鈕與 0 / 0', async ({ page }) => {
    await openPlayground(page, 'full-none');
    await expect(page.locator('[data-testid="bp-nav-status"]')).toHaveText('No sensitive data detected');
    await expect(page.locator('[data-testid="bp-nav-prev"]')).toHaveCount(0);
    await expect(page.locator('[data-testid="bp-nav-next"]')).toHaveCount(0);
    await expect(page.locator('[data-testid="bp-nav-count"]')).toHaveCount(0);
    await expect(page.locator('[data-testid="bp-mark"]')).toHaveCount(0);
    await shot(page, 'fulltext-none-en.png');
  });

  test('zh_TW 全文：導覽列文案、不溢出；截圖', async ({ page }) => {
    await page.emulateMedia({ reducedMotion: 'reduce' });
    await openPlayground(page, 'full', '&lang=zh_TW');
    await expect(page.locator('[data-testid="bp-nav-status"]')).toHaveText('遮蔽 3 處');
    await expect(page.locator('[data-testid="bp-nav-prev"]')).toHaveText('上一處');
    await expect(page.locator('[data-testid="bp-nav-next"]')).toHaveText('下一處');
    await page.locator('[data-testid="bp-nav-next"]').click();
    await page.locator('[data-testid="bp-nav-next"]').click();
    await expect(page.locator('[data-testid="bp-nav-count"]')).toHaveText('2 / 3');
    const m = await measureNav(page);
    expect(m.navOverflow).toBeLessThanOrEqual(0);
    // 導覽列單列（420px 抽屜下不折行）：高度 42px 左右
    const navHeight = await page
      .locator('[data-testid="bp-nav"]')
      .evaluate((el) => el.getBoundingClientRect().height);
    expect(navHeight).toBeLessThan(50);
    await waitActiveSettled(page, 1);
    await shot(page, 'fulltext-nav-zh_TW.png');
  });

  for (const lang of ['en', 'zh_TW']) {
    test(`320px 寬（${lang}）：導覽列折行、沒有水平溢出`, async ({ page }) => {
      await page.setViewportSize({ width: 320, height: 640 });
      await openPlayground(page, 'full', `&lang=${lang}`);
      const m = await measureNav(page);
      expect(m.navOverflow).toBeLessThanOrEqual(0);
      expect(m.asideOverflow).toBeLessThanOrEqual(0);
    });
  }
});

test.describe('T009 摘要數值字型', () => {
  for (const lang of ['en', 'zh_TW']) {
    test(`SummaryRow 數值為無襯線＋tabular-nums（${lang}），截圖`, async ({ page }) => {
      await openPlayground(page, 'normal', `&lang=${lang}`);
      const styles = await page.evaluate(() => {
        const root = document.querySelector('bugpack-root')?.shadowRoot;
        const summary = root?.querySelector('[data-testid="bp-summary"]');
        if (!summary) throw new Error('找不到摘要');
        return Array.from(summary.querySelectorAll('.tabular-nums')).map((el) => ({
          numeric: getComputedStyle(el).fontVariantNumeric,
          family: getComputedStyle(el).fontFamily,
        }));
      });
      expect(styles.length).toBe(4);
      for (const s of styles) {
        expect(s.numeric).toContain('tabular-nums');
        expect(s.family.toLowerCase()).not.toContain('mono');
      }
      await shot(page, `summary-${lang}.png`);
    });
  }
});

test('T009 焦點：點 View full text 焦點到 Back，Esc 直接關閉且宿主頁沒收到；Back 後焦點回 View full text', async ({
  page,
}) => {
  await openPlayground(page, 'normal');
  const activeTestId = () =>
    page.evaluate(
      () =>
        (document.querySelector('bugpack-root')?.shadowRoot?.activeElement as HTMLElement | null)
          ?.dataset.testid ?? null,
    );
  await page.locator('[data-testid="bp-fulltext"]').click();
  await expect.poll(activeTestId).toBe('bp-back');
  await page.locator('[data-testid="bp-back"]').click();
  await expect.poll(activeTestId).toBe('bp-fulltext');
  await page.locator('[data-testid="bp-fulltext"]').click();
  await expect.poll(activeTestId).toBe('bp-back');
  await page.keyboard.press('Escape');
  await expect(page.locator('[data-testid="bp-state"]')).toHaveCount(0);
  await expect(page.locator('#host-log')).toHaveText('Drawer closed (reload to reopen).');
});
