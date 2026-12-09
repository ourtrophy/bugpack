// T068 商店截圖（npm run store:shots）：真實擴充功能（dist-e2e/）＋虛構示範頁，en／zh_TW 各 5 張＋en 宣傳圖
// 做法（R028 美術指示）：
// - 真實畫面以 viewport 1280×720、DPR 1 拍成 PNG buffer（不縮放）
// - 另開一個「不載擴充功能」的瀏覽器當合成頁：上方 80px 品牌藍標題列、下方 1:1 貼上實拍圖，輸出 1280×800
// - 標題列不注入示範頁或設定頁 DOM
// 輸出：docs/store/screenshots/{en,zh_TW}/NN-<name>.png、docs/store/screenshots/promo-440x280.png
// 每個語系開跑前先清空該語系資料夾
import { mkdirSync, readFileSync, rmSync } from 'node:fs';
import { resolve } from 'node:path';
import {
  chromium,
  expect,
  test,
  type Browser,
  type Page,
  type Worker,
} from '@playwright/test';
import {
  capture,
  createUserDataDir,
  getServiceWorker,
  launchWithExtension,
  removeUserDataDir,
  tabIdOf,
  waitForInstall,
} from '../e2e/fixtures.ts';
import { DEMO_EMAIL, DEMO_NAME, DEMO_PROMO, startDemoServer, type DemoServer } from './demoServer.ts';

const repoRoot = resolve(import.meta.dirname, '../..');
const outRoot = resolve(repoRoot, 'docs/store/screenshots');
const iconSvg = readFileSync(resolve(repoRoot, 'assets/icon/icon.svg'));
const iconDataUrl = `data:image/svg+xml;base64,${iconSvg.toString('base64')}`;

/** 實拍尺寸（標題列下方）與輸出尺寸 */
const REAL = { width: 1280, height: 720 };
const OUT = { width: 1280, height: 800 };

type Lang = 'en' | 'zh_TW';

/** 標題列短句（R028 第 1 節表格；不含第三方品牌與 AI 工具名） */
const TITLES: Record<string, Record<Lang, string>> = {
  '01-recording': {
    en: 'Record a bug on any site, then stop & pack',
    zh_TW: '在任何網站手動錄製，重現後一鍵停止並打包',
  },
  '02-drawer-timeline': {
    en: 'Spot console errors, failed APIs & suspected business errors',
    zh_TW: '一覽 Console 錯誤、失敗 API 與疑似業務錯誤',
  },
  '03-markdown-for-ai': {
    en: 'Review the Markdown timeline & redactions before copying',
    zh_TW: '複製給 AI 前，先檢視完整 Markdown 時間軸與遮蔽內容',
  },
  '04-settings-redaction': {
    en: 'Auto-redact secrets locally & add your own blocklist',
    zh_TW: '本機自動遮蔽常見機密，並可自訂黑名單',
  },
  '05-dashcam-domains': {
    en: 'Keep the last 60s in the background on chosen domains',
    zh_TW: '在指定網域啟用 Dashcam，背景保留最近 60 秒',
  },
};

/** 抽屜「一句話說明」 */
const NOTES: Record<Lang, string> = {
  en: 'Checkout returns 500 after applying promo code',
  zh_TW: '套用優惠碼後結帳回傳 500 錯誤',
};

/** 自訂黑名單假值、Dashcam 自訂假網域（只用 *.test；e2e 建置有 http://*.test/* 權限，不會顯示撤銷） */
const BLACKLIST = ['corp.example.test', 'project-nebula'];
const EXTRA_DOMAINS = ['http://staging.shop.test/*', 'http://preview.app.test/*'];

/**
 * 04：遮蔽卡捲到距畫面上緣幾 px。實測（1280×720、卡片間距 20px）：
 * 上緣 ≤ 20 才能讓快捷鍵卡完全捲出；「已知限制」文字在 top=16 時落在 713～730（被切半），
 * 要完整進畫面須上緣 ≤ 6、要完全出畫面須上緣 ≥ 23（會露出快捷鍵卡），故取 4（文字約 701～718，留 2px）。
 */
const REDACTION_TOP = 4;

const FONT_EN =
  "-apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, 'Helvetica Neue', Arial, sans-serif";
const FONT_ZH =
  "-apple-system, BlinkMacSystemFont, 'Segoe UI', 'Microsoft JhengHei', 'PingFang TC', 'Noto Sans TC', Roboto, sans-serif";

interface ManualHook {
  toggleManual(tabId: number): Promise<void>;
}
type HookScope = { __bugpackTest: ManualHook };

// ─── 共用小工具 ─────────────────────────────────────────────────────────

/** 等字型載入、頁面（含 shadow tree）沒有進行中的動畫 */
async function waitStable(page: Page): Promise<void> {
  await page.evaluate(() => document.fonts.ready.then(() => undefined));
  await expect
    .poll(() =>
      page.evaluate(() => document.getAnimations().filter((a) => a.playState === 'running').length),
    )
    .toBe(0);
}

/** 拍 1280×720 實拍畫面（游標隱藏、動畫停用） */
async function shootReal(page: Page): Promise<Buffer> {
  await waitStable(page);
  return page.screenshot({ animations: 'disabled', caret: 'hide' });
}

/** 把滑鼠移到不會觸發 hover 的空白處 */
async function parkMouse(page: Page, x: number, y: number): Promise<void> {
  await page.mouse.move(x, y);
}

function escapeHtml(text: string): string {
  return text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

/** 合成：80px 標題列＋1:1 貼上實拍圖 → 1280×800 PNG */
async function compose(
  browser: Browser,
  real: Buffer,
  name: string,
  lang: Lang,
  outPath: string,
): Promise<void> {
  const title = TITLES[name]?.[lang];
  if (!title) throw new Error(`沒有 ${name} 的標題短句`);
  const page = await browser.newPage({ viewport: OUT, deviceScaleFactor: 1 });
  try {
    const font = lang === 'en' ? FONT_EN : FONT_ZH;
    const spacing = lang === 'en' ? '-0.01em' : '0';
    await page.setContent(`<!doctype html>
<html lang="${lang === 'en' ? 'en' : 'zh-Hant-TW'}">
<head><meta charset="utf-8" /><style>
  html, body { margin: 0; width: ${OUT.width}px; height: ${OUT.height}px; overflow: hidden; background: #F8FAFC; }
  .bar { position: absolute; left: 0; top: 0; width: 1280px; height: 80px; background: #2563EB; font-family: ${font}; }
  .badge { position: absolute; left: 32px; top: 22px; width: 36px; height: 36px; border-radius: 8px; background: #FFFFFF; overflow: hidden; }
  .badge img { display: block; width: 36px; height: 36px; }
  .title { position: absolute; left: 84px; top: 25px; font-size: 24px; line-height: 30px; font-weight: 700;
    color: #FFFFFF; letter-spacing: ${spacing}; white-space: nowrap; }
  .product { position: absolute; right: 32px; top: 30px; font-size: 15px; line-height: 20px; font-weight: 600;
    color: #EFF6FF; font-family: ${FONT_EN}; white-space: nowrap; }
  .shot { position: absolute; left: 0; top: 80px; width: ${REAL.width}px; height: ${REAL.height}px; display: block; }
</style></head>
<body>
  <div class="bar">
    <div class="badge"><img alt="" src="${iconDataUrl}" /></div>
    <div class="title" data-testid="title">${escapeHtml(title)}</div>
    <div class="product" data-testid="product">BugPack</div>
  </div>
  <img class="shot" alt="" width="${REAL.width}" height="${REAL.height}" src="data:image/png;base64,${real.toString('base64')}" />
</body></html>`);
    await page.evaluate(async () => {
      await document.fonts.ready;
      await Promise.all(Array.from(document.images).map((img) => img.decode()));
    });
    // 標題單行、不撞到右側產品名
    const layout = await page.evaluate(() => {
      const t = document.querySelector('[data-testid="title"]')!.getBoundingClientRect();
      const p = document.querySelector('[data-testid="product"]')!.getBoundingClientRect();
      return { titleRight: t.right, titleHeight: t.height, productLeft: p.left };
    });
    expect(layout.titleHeight).toBe(30);
    expect(layout.titleRight).toBeLessThan(layout.productLeft - 24);
    await page.screenshot({ path: outPath, animations: 'disabled' });
  } finally {
    await page.close();
  }
}

function setUi(sw: Worker, ui: Record<string, unknown>): Promise<void> {
  return sw.evaluate((value) => chrome.storage.local.set({ ui: value }), ui);
}

async function patchSettings(sw: Worker, patch: Record<string, unknown>): Promise<void> {
  await sw.evaluate(async (value) => {
    const { settings } = (await chrome.storage.local.get('settings')) as {
      settings?: Record<string, unknown>;
    };
    await chrome.storage.local.set({ settings: { ...(settings ?? {}), ...value } });
  }, patch);
}

/** 讀錄製條計時（mm:ss → 秒；格式不符回 -1） */
async function timerSeconds(page: Page): Promise<number> {
  const text = (await page.getByTestId('bp-recbar-timer').textContent()) ?? '';
  const match = /^(\d\d):(\d\d)$/.exec(text);
  return match ? Number(match[1]) * 60 + Number(match[2]) : -1;
}

/** 示範頁：填表單並套用優惠碼（疑似業務錯誤） */
async function fillAndApply(page: Page): Promise<void> {
  await page.locator('#name').fill(DEMO_NAME);
  await page.locator('#email').fill(DEMO_EMAIL);
  await page.locator('#promo').fill(DEMO_PROMO);
  await page.locator('#apply').click();
  await expect(page.locator('body')).toHaveAttribute('data-done', 'apply');
  await expect(page.locator('#coupon-msg')).toHaveText('Coupon expired for this tier');
}

/** 等到頁面載入後滿 ms 毫秒（performance.now 以導覽開始為 0；Dashcam 緩衝也從載入開始） */
async function waitPageTime(page: Page, ms: number): Promise<void> {
  await page.waitForFunction((target) => performance.now() >= target, ms, { polling: 20 });
}

async function openDemo(page: Page, server: DemoServer): Promise<void> {
  await page.setViewportSize(REAL);
  await page.emulateMedia({ reducedMotion: 'reduce' });
  await page.goto(server.checkoutUrl);
  await expect(page.locator('body')).toHaveAttribute('data-done', 'session');
}

/** 把抽屜 <pre> 捲到「### API Calls」位於頂部內距下方約 12px */
async function scrollPreToApiCalls(page: Page): Promise<void> {
  const ok = await page.evaluate(() => {
    const root = document.querySelector('bugpack-root')?.shadowRoot;
    const pre = root?.querySelector<HTMLElement>('[data-testid="bp-pre"]');
    if (!pre) return false;
    const walker = document.createTreeWalker(pre, NodeFilter.SHOW_TEXT);
    for (let node = walker.nextNode(); node; node = walker.nextNode()) {
      const index = node.textContent?.indexOf('### API Calls') ?? -1;
      if (index < 0) continue;
      const range = document.createRange();
      range.setStart(node, index);
      range.setEnd(node, index + 1);
      const target = range.getBoundingClientRect().top;
      const preTop = pre.getBoundingClientRect().top;
      const paddingTop = Number.parseFloat(getComputedStyle(pre).paddingTop) || 0;
      pre.scrollTop += target - preTop - paddingTop - 12;
      return true;
    }
    return false;
  });
  expect(ok).toBe(true);
}

/** 取消焦點（頁面與抽屜 shadow root），避免焦點框 */
async function blurAll(page: Page): Promise<void> {
  await page.evaluate(() => {
    (document.activeElement as HTMLElement | null)?.blur?.();
    for (const host of document.querySelectorAll('bugpack-root, bugpack-recbar')) {
      (host.shadowRoot?.activeElement as HTMLElement | null)?.blur?.();
    }
  });
}

/** 設定頁：等五個區塊載入完成、過場動畫跑完（同 options-shots.spec.ts 的等待條件） */
async function waitOptionsLoaded(page: Page, domainRows: number): Promise<void> {
  await expect(page.getByTestId('options-domain-row')).toHaveCount(domainRows);
  await expect(page.getByTestId('options-shortcut-capture-dashcam')).not.toHaveAttribute(
    'data-state',
    'loading',
  );
  await expect(page.getByTestId('options-redact-pii')).toBeVisible();
  await expect(page.getByTestId('options-blacklist')).toBeEnabled();
  await expect(page.getByTestId('options-default-preset')).toBeEnabled();
  await expect.poll(() => page.evaluate(() => document.getAnimations().length)).toBe(0);
}

// ─── 截圖 ───────────────────────────────────────────────────────────────

for (const lang of ['en', 'zh_TW'] as const) {
  test(`商店截圖（${lang}）`, async () => {
    const outDir = resolve(outRoot, lang);
    rmSync(outDir, { recursive: true, force: true });
    mkdirSync(outDir, { recursive: true });
    const out = (name: string) => resolve(outDir, `${name}.png`);

    const server = await startDemoServer();
    const composer = await chromium.launch({ channel: 'chromium', headless: true });
    const userDataDir = createUserDataDir();
    const context = await launchWithExtension(userDataDir, lang === 'en' ? 'en' : 'zh-TW');
    try {
      const sw = await getServiceWorker(context);
      await waitForInstall(sw);
      // 首次錄製提示已看過：錄製條不展開附帶條
      await setUi(sw, { recTipShownCount: 2, recTipDismissed: false });

      // ── 01 手動錄製中 ──
      const recPage = await context.newPage();
      await openDemo(recPage, server);
      const tabId = await tabIdOf(sw, recPage);
      await sw.evaluate(
        (id) => (self as unknown as HookScope).__bugpackTest.toggleManual(id),
        tabId,
      );
      await expect(recPage.getByTestId('bp-recbar')).toBeVisible();
      await fillAndApply(recPage);
      await blurAll(recPage);
      await parkMouse(recPage, 400, 700);
      await expect(recPage.getByTestId('bp-recbar-tip')).toHaveCount(0);
      await expect(recPage.getByTestId('bp-recbar-cap')).toHaveCount(0);
      // 錄製條在右下角，落在 Order Summary 卡片下方的空白區（不遮示範頁文字）
      const barBox = await recPage.getByTestId('bp-recbar').boundingBox();
      const summaryBox = await recPage.locator('aside .card').boundingBox();
      expect(barBox && summaryBox).toBeTruthy();
      if (barBox && summaryBox) {
        expect(Math.round(REAL.width - (barBox.x + barBox.width))).toBe(16);
        expect(Math.round(REAL.height - (barBox.y + barBox.height))).toBe(16);
        expect(barBox.y).toBeGreaterThan(summaryBox.y + summaryBox.height);
      }
      // 秒數固定停在 00:06 再拍（重拍一致；不可是 00:00）
      await expect.poll(() => timerSeconds(recPage), { timeout: 15_000, intervals: [50] }).toBe(6);
      await recPage.evaluate(() => document.fonts.ready.then(() => undefined));
      const recShot = await recPage.screenshot({ animations: 'disabled', caret: 'hide' });
      expect(await timerSeconds(recPage)).toBe(6);
      const count = Number.parseInt(
        (await recPage.getByTestId('bp-recbar-count').textContent()) ?? '',
        10,
      );
      expect(count).toBeGreaterThan(0);
      await compose(composer, recShot, '01-recording', lang, out('01-recording'));
      // 放棄這次錄製
      await recPage.getByTestId('bp-recbar-discard').click();
      await recPage.getByTestId('bp-recbar-confirm-discard').click();
      await expect(recPage.locator('bugpack-recbar')).toHaveCount(0);
      await recPage.close();

      // ── 02 抽屜摘要（Dashcam 擷取） ──
      // 依頁面載入後的時間點操作：時間軸間隔像真人，抽屜頁首「最近 N 秒」重拍固定為 8 秒
      const page = await context.newPage();
      await openDemo(page, server);
      await waitPageTime(page, 2_000);
      await fillAndApply(page);
      await waitPageTime(page, 5_000);
      await page.locator('#place').click();
      await expect(page.locator('body')).toHaveAttribute('data-done', 'place');
      await expect(page.locator('#error')).toHaveAttribute('data-visible', 'true');
      await blurAll(page);
      await parkMouse(page, 400, 700);
      await waitPageTime(page, 8_000);
      await capture(sw, page);
      const state = page.getByTestId('bp-state');
      await expect(state).toHaveAttribute('data-state', 'ready');
      await expect(page.getByTestId('bp-summary-suspected')).toBeVisible();
      await expect(state).toContainText(lang === 'en' ? 'Last 8 seconds' : '最近 8 秒');
      // 遮蔽卡要是綠色「有遮蔽」狀態（打到 Email 與敏感欄位）
      await expect(page.getByTestId('bp-redaction')).toContainText(
        lang === 'en' ? 'Auto-redacted' : '已自動遮蔽',
      );
      const note = page.getByTestId('bp-note');
      await note.fill(NOTES[lang]);
      await note.blur();
      // 摘要模式不出現垂直捲軸（shadow root 內沒有「可捲且內容溢出」的元素）
      const overflowing = await page.evaluate(() => {
        const root = document.querySelector('bugpack-root')?.shadowRoot;
        if (!root) return ['no-root'];
        return Array.from(root.querySelectorAll<HTMLElement>('*'))
          .filter((el) => {
            const overflowY = getComputedStyle(el).overflowY;
            return (
              (overflowY === 'auto' || overflowY === 'scroll') &&
              el.scrollHeight > el.clientHeight + 1
            );
          })
          .map((el) => el.getAttribute('data-testid') ?? el.tagName);
      });
      expect(overflowing).toEqual([]);
      // 示範頁右欄完全被抽屜蓋住（左緣 ≥ 抽屜左緣），抽屜左側不露出被切斷的卡片殘片
      const drawerLeft = (await state.boundingBox())?.x ?? -1;
      const asideLeft = (await page.locator('main.main > aside').boundingBox())?.x ?? -1;
      expect(drawerLeft).toBeGreaterThan(0);
      expect(asideLeft).toBeGreaterThanOrEqual(drawerLeft);
      await blurAll(page);
      await parkMouse(page, 400, 700);
      await compose(composer, await shootReal(page), '02-drawer-timeline', lang, out('02-drawer-timeline'));

      // ── 03 檢視全文 Markdown ──
      await page.getByTestId('bp-fulltext').click();
      await expect(state).toHaveAttribute('data-state', 'fulltext');
      await expect(page.getByTestId('bp-pre')).toBeVisible();
      const text = await page.getByTestId('bp-pre').evaluate((pre) => pre.textContent ?? '');
      expect(text).toContain('### API Calls');
      expect(text).toMatch(/\[REDACTED_[A-Z_]+\]/);
      await waitStable(page);
      await scrollPreToApiCalls(page);
      await blurAll(page);
      await parkMouse(page, 400, 700);
      await compose(composer, await shootReal(page), '03-markdown-for-ai', lang, out('03-markdown-for-ai'));
      await page.close();

      // ── 04／05 設定頁（storage 預寫，不經輸入 → 不會出現「已儲存」徽章） ──
      const settings = await sw.evaluate(async () => {
        const { settings } = (await chrome.storage.local.get('settings')) as {
          settings?: { dashcamDomains?: unknown[] };
        };
        return settings ?? {};
      });
      const domains = Array.isArray(settings.dashcamDomains) ? settings.dashcamDomains : [];
      await patchSettings(sw, {
        redactPii: true,
        customBlacklist: BLACKLIST,
        dashcamDomains: [
          ...domains,
          ...EXTRA_DOMAINS.map((pattern) => ({ pattern, enabled: true, builtin: false })),
        ],
      });
      const id = new URL(sw.url()).host;
      const options = await context.newPage();
      await options.setViewportSize(REAL);
      await options.emulateMedia({ reducedMotion: 'reduce' });
      await options.goto(`chrome-extension://${id}/src/options/index.html`);
      await waitOptionsLoaded(options, 5);
      await expect(options.getByTestId('options-blacklist')).toHaveValue(BLACKLIST.join('\n'));
      await expect(options.getByTestId('options-redact-pii')).toBeVisible();
      await expect(options.getByTestId('options-domain-regrant')).toHaveCount(0);
      await expect(options.getByTestId('options-redaction-saved')).not.toHaveAttribute(
        'data-visible',
        'true',
      );
      await parkMouse(options, 4, 4);

      await options.evaluate((top) => {
        const section = document.getElementById('redaction');
        if (!section) throw new Error('找不到遮蔽區');
        window.scrollTo(0, section.getBoundingClientRect().top + window.scrollY - top);
      }, REDACTION_TOP);
      // 遮蔽卡上緣留 REDACTION_TOP px，上一張卡片（快捷鍵）完全捲出畫面，不留底邊殘影
      const redactionLayout = await options.evaluate(() => {
        const section = document.getElementById('redaction')!;
        const prev = section.previousElementSibling;
        return {
          top: Math.round(section.getBoundingClientRect().top),
          prevBottom: prev ? prev.getBoundingClientRect().bottom : -1,
        };
      });
      expect(redactionLayout.top).toBe(REDACTION_TOP);
      expect(redactionLayout.prevBottom).toBeLessThanOrEqual(0);
      // 底部不可有半截殘字：About 卡內「已知限制」那列文字要嘛完整在畫面內、要嘛完全在畫面外
      const limitsText = await options.evaluate(() => {
        const toggle = document.getElementById('options-known-limits-toggle');
        if (!toggle) throw new Error('找不到已知限制列');
        const range = document.createRange();
        range.selectNodeContents(toggle);
        const rect = range.getBoundingClientRect();
        return { top: rect.top, bottom: rect.bottom };
      });
      const limitsFullyIn = limitsText.top >= 0 && limitsText.bottom <= REAL.height;
      const limitsFullyOut = limitsText.top >= REAL.height;
      expect(
        limitsFullyIn || limitsFullyOut,
        `已知限制列文字 top=${limitsText.top} bottom=${limitsText.bottom}`,
      ).toBe(true);
      await compose(composer, await shootReal(options), '04-settings-redaction', lang, out('04-settings-redaction'));

      await options.evaluate(() => window.scrollTo(0, 0));
      await compose(composer, await shootReal(options), '05-dashcam-domains', lang, out('05-dashcam-domains'));
      await options.close();
    } finally {
      await context.close();
      await composer.close();
      await server.close();
      removeUserDataDir(userDataDir);
    }
  });
}

// ─── 440×280 小型宣傳圖（只出 en） ──────────────────────────────────────

test('小型宣傳圖 440×280（en）', async () => {
  mkdirSync(outRoot, { recursive: true });
  const browser = await chromium.launch({ channel: 'chromium', headless: true });
  try {
    const page = await browser.newPage({ viewport: { width: 440, height: 280 }, deviceScaleFactor: 1 });
    await page.setContent(`<!doctype html>
<html lang="en">
<head><meta charset="utf-8" /><style>
  html, body { margin: 0; width: 440px; height: 280px; overflow: hidden; }
  .canvas { width: 440px; height: 280px; background: #2563EB; display: flex; align-items: center; gap: 28px;
    padding: 0 36px; box-sizing: border-box;
    font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, Oxygen, Ubuntu, Cantarell, 'Helvetica Neue', Arial, sans-serif; }
  .card { width: 112px; height: 112px; border-radius: 24px; background: #FFFFFF; flex: none; overflow: hidden; }
  .card img { display: block; width: 112px; height: 112px; }
  .text { width: 228px; }
  .name { font-size: 36px; line-height: 42px; font-weight: 700; letter-spacing: -0.02em; color: #FFFFFF; }
  .tagline { margin-top: 8px; font-size: 16px; line-height: 22px; font-weight: 600; letter-spacing: -0.01em;
    color: #EFF6FF; white-space: nowrap; }
  .rule { margin-top: 12px; width: 32px; height: 2px; border-radius: 1px; background: #93C5FD; }
  .features { margin-top: 10px; font-size: 13px; line-height: 18px; font-weight: 500; color: #EFF6FF; white-space: nowrap; }
</style></head>
<body>
  <div class="canvas">
    <div class="card" data-testid="card"><img alt="" src="${iconDataUrl}" /></div>
    <div class="text">
      <div class="name" data-testid="name">BugPack</div>
      <div class="tagline" data-testid="tagline">Web Bug Timeline for AI</div>
      <div class="rule"></div>
      <div class="features" data-testid="features">Local-only · Auto-redacted</div>
    </div>
  </div>
</body></html>`);
    await page.evaluate(async () => {
      await document.fonts.ready;
      await Promise.all(Array.from(document.images).map((img) => img.decode()));
    });
    // 版面座標照 R028 第 3 節（白卡 x36 y84、名稱 x176 y83、標語 y133、副標 y179，皆不超過右安全邊）
    const boxes = await page.evaluate(() => {
      const get = (id: string) => {
        const r = document.querySelector(`[data-testid="${id}"]`)!.getBoundingClientRect();
        return { x: Math.round(r.x), y: Math.round(r.y), right: Math.round(r.right), h: Math.round(r.height) };
      };
      const textWidth = (id: string) => {
        const el = document.querySelector(`[data-testid="${id}"]`)!;
        const range = document.createRange();
        range.selectNodeContents(el);
        return Math.ceil(range.getBoundingClientRect().width);
      };
      return {
        card: get('card'),
        name: get('name'),
        tagline: get('tagline'),
        features: get('features'),
        taglineWidth: textWidth('tagline'),
        featuresWidth: textWidth('features'),
      };
    });
    expect(boxes.card).toMatchObject({ x: 36, y: 84 });
    expect(boxes.name).toMatchObject({ x: 176, y: 83 });
    expect(boxes.tagline).toMatchObject({ x: 176, y: 133, h: 22 });
    expect(boxes.features).toMatchObject({ x: 176, y: 179, h: 18 });
    expect(176 + boxes.taglineWidth).toBeLessThanOrEqual(404);
    expect(176 + boxes.featuresWidth).toBeLessThanOrEqual(404);
    await page.screenshot({ path: resolve(outRoot, 'promo-440x280.png'), animations: 'disabled' });
  } finally {
    await browser.close();
  }
});
