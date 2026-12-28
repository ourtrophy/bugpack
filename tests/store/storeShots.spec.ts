// T068 商店截圖（npm run store:shots）：真實擴充功能（dist-e2e/）＋虛構示範頁，en／zh_TW 各 5 張＋en 宣傳圖
// 做法（R028 美術指示）：
// - 真實畫面以 viewport 1280×720、DPR 1 拍成 PNG buffer（不縮放）
// - 另開一個「不載擴充功能」的瀏覽器當合成頁：上方 80px 品牌藍標題列、下方 1:1 貼上實拍圖，輸出 1280×800
// - 標題列不注入示範頁或設定頁 DOM
// 輸出：docs/store/screenshots/{en,zh_TW}/NN-<name>.png、docs/store/screenshots/promo-440x280.png
// 每個語系開跑前先清空該語系資料夾
// - T083（R032）：改用 <all_urls> 副本啟動，抽屜才有真的縮圖；先拍 03（還沒複製），再複製文字後拍 02
import { mkdirSync, readFileSync, rmSync } from 'node:fs';
import { resolve } from 'node:path';
import {
  chromium,
  expect,
  test,
  type Browser,
  type BrowserContext,
  type Page,
  type Worker,
} from '@playwright/test';
import {
  capture,
  createUserDataDir,
  getServiceWorker,
  launchWithExtension,
  makeAllUrlsExtension,
  removeUserDataDir,
  tabIdOf,
  waitForInstall,
} from '../e2e/fixtures.ts';
import { DEMO_EMAIL, DEMO_NAME, DEMO_PROMO, startDemoServer, type DemoServer } from './demoServer.ts';

const repoRoot = resolve(import.meta.dirname, '../..');
const outRoot = resolve(repoRoot, 'docs/store/screenshots');
const iconSvg = readFileSync(resolve(repoRoot, 'assets/icon/icon.svg'));
/** 05 右上角的版本徽章要和產品版本一致（忘記重編 dist-e2e 就會不同） */
const { version } = JSON.parse(readFileSync(resolve(repoRoot, 'package.json'), 'utf8')) as {
  version: string;
};
const iconDataUrl = `data:image/svg+xml;base64,${iconSvg.toString('base64')}`;

/** 實拍尺寸（標題列下方）與輸出尺寸 */
const REAL = { width: 1280, height: 720 };
const OUT = { width: 1280, height: 800 };

type Lang = 'en' | 'zh_TW';

/** 標題列短句（R028 第 1 節表格，02／04 依 R032 更新；不含第三方品牌與 AI 工具名） */
const TITLES: Record<string, Record<Lang, string>> = {
  '01-recording': {
    en: 'Record a bug on any site, then stop & pack',
    zh_TW: '在任何網站手動錄製，重現後一鍵停止並打包',
  },
  '02-drawer-timeline': {
    en: 'Errors, failed APIs & screenshot — copy text, then image',
    zh_TW: '錯誤、失敗 API 與畫面截圖，先複製文字再複製截圖',
  },
  '03-markdown-for-ai': {
    en: 'Review the Markdown timeline & redactions before copying',
    zh_TW: '複製給 AI 前，先檢視完整 Markdown 時間軸與遮蔽內容',
  },
  '04-settings-redaction': {
    en: 'Auto-redact text secrets locally & add your own blocklist',
    zh_TW: '本機自動遮蔽文字機密，並可自訂黑名單',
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

/** 04：遮蔽卡距畫面上緣的範圍；實際值讓「遮蔽＋輸出」兩張卡在畫面內上下置中（R032 第 3 節 D） */
const REDACTION_TOP = { min: 4, max: 18 };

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

/**
 * 02 的版面檢查（R032 第 3 節 B）。720px 高放不下整個摘要，中間區必有捲軸，
 * 所以不查捲軸，改查重點元件完整露出、縮圖就緒、縮圖列不重疊、兩步按鈕完整。
 */
async function expectDrawerLayout(page: Page, lang: Lang): Promise<void> {
  const shot = page.getByTestId('bp-shot');
  await expect(shot).toHaveAttribute('data-status', 'ok');
  await expect(page.getByTestId('bp-summary')).toContainText(lang === 'en' ? '+ image' : '＋圖片');
  const canvas = page.getByTestId('bp-shot-canvas');
  await expect(canvas).toHaveAttribute('data-shot-ready', 'true');
  await expect(canvas).toHaveAttribute('data-shot-width', String(REAL.width));
  await expect(canvas).toHaveAttribute('data-shot-height', String(REAL.height));
  for (const id of ['bp-shot-tip', 'bp-copy-failed', 'bp-shot-copy-failed', 'bp-open-tab-error']) {
    await expect(page.getByTestId(id), id).toHaveCount(0);
  }

  const layout = await page.evaluate(() => {
    const root = document.querySelector('bugpack-root')?.shadowRoot;
    if (!root) throw new Error('找不到抽屜');
    const get = (id: string) => {
      const el = root.querySelector<HTMLElement>(`[data-testid="${id}"]`);
      if (!el) throw new Error(`找不到 ${id}`);
      return el;
    };
    const box = (el: Element) => {
      const { top, bottom, left, right, width, height } = el.getBoundingClientRect();
      return { top, bottom, left, right, width, height };
    };
    // 摘要的可捲容器：從縮圖列往上找第一個 overflow-y 可捲的祖先
    let scroller = get('bp-shot').parentElement;
    while (scroller && !/auto|scroll/.test(getComputedStyle(scroller).overflowY)) {
      scroller = scroller.parentElement;
    }
    if (!scroller) throw new Error('找不到摘要的可捲容器');
    return {
      scrollTop: scroller.scrollTop,
      scroller: box(scroller),
      drawer: box(get('bp-state')),
      parts: ['bp-redaction', 'bp-shot', 'bp-summary', 'bp-note'].map((id) => ({
        id,
        ...box(get(id)),
      })),
      thumb: box(get('bp-shot-thumb')),
      remove: box(get('bp-shot-remove')),
      copy: box(get('bp-copy')),
      again: box(get('bp-copy-text-again')),
    };
  });
  expect(layout.drawer).toMatchObject({ left: 860, width: 420, height: REAL.height });
  expect(layout.scrollTop).toBe(0);
  for (const part of layout.parts) {
    expect(part.height, part.id).toBeGreaterThan(0);
    expect(part.top, `${part.id} 上緣`).toBeGreaterThanOrEqual(layout.scroller.top);
    expect(part.bottom, `${part.id} 下緣`).toBeLessThanOrEqual(layout.scroller.bottom);
  }
  expect(layout.thumb).toMatchObject({ width: 96, height: 60 });
  expect(layout.remove.left - layout.thumb.right).toBeGreaterThanOrEqual(12);
  expect(layout.remove.bottom).toBeLessThanOrEqual(layout.parts[1]!.bottom);
  expect(layout.copy.height).toBe(40);
  expect(layout.again.bottom).toBeLessThanOrEqual(REAL.height);
}

/** 03：全文區露出的內容（R032 第 3 節 C）；回傳「### API Calls」距內距頂端的距離與看得到的遮蔽標籤數 */
function readPreLayout(page: Page): Promise<{ headingOffset: number; visibleMarks: number }> {
  return page.getByTestId('bp-pre').evaluate((pre) => {
    const box = pre.getBoundingClientRect();
    const paddingTop = Number.parseFloat(getComputedStyle(pre).paddingTop) || 0;
    let headingOffset = Number.NaN;
    const walker = document.createTreeWalker(pre, NodeFilter.SHOW_TEXT);
    for (let node = walker.nextNode(); node; node = walker.nextNode()) {
      const index = node.textContent?.indexOf('### API Calls') ?? -1;
      if (index < 0) continue;
      const range = document.createRange();
      range.setStart(node, index);
      range.setEnd(node, index + 1);
      headingOffset = range.getBoundingClientRect().top - box.top - paddingTop;
      break;
    }
    const visibleMarks = [...pre.querySelectorAll('[data-testid="bp-mark"]')].filter((mark) => {
      const rect = mark.getBoundingClientRect();
      return rect.top >= box.top && rect.bottom <= box.bottom;
    }).length;
    return { headingOffset, visibleMarks };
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
  await expect(page.getByTestId('options-attach-screenshot')).toBeVisible();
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
    const extension = makeAllUrlsExtension();
    let context: BrowserContext | undefined;
    try {
      context = await launchWithExtension(
        userDataDir,
        lang === 'en' ? 'en' : 'zh-TW',
        extension.path,
      );
      await context.grantPermissions(['clipboard-read', 'clipboard-write'], {
        origin: new URL(server.checkoutUrl).origin,
      });
      const sw = await getServiceWorker(context);
      await waitForInstall(sw);
      // 首次提示都已看過：錄製條不展開附帶條、縮圖列下方不出現提示
      await setUi(sw, {
        recTipShownCount: 2,
        recTipDismissed: false,
        shotTipShownCount: 2,
        shotTipDismissed: true,
      });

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

      // ── 02／03 共用同一次 Dashcam 擷取 ──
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
      // 示範頁右欄完全被抽屜蓋住（左緣 ≥ 抽屜左緣），抽屜左側不露出被切斷的卡片殘片
      const drawerLeft = (await state.boundingBox())?.x ?? -1;
      const asideLeft = (await page.locator('main.main > aside').boundingBox())?.x ?? -1;
      expect(drawerLeft).toBeGreaterThan(0);
      expect(asideLeft).toBeGreaterThanOrEqual(drawerLeft);

      // ── 03 檢視全文 Markdown（先拍：還沒複製，按鈕停在第一步） ──
      await page.getByTestId('bp-fulltext').click();
      await expect(state).toHaveAttribute('data-state', 'fulltext');
      await expect(page.getByTestId('bp-pre')).toBeVisible();
      const text = await page.getByTestId('bp-pre').evaluate((pre) => pre.textContent ?? '');
      expect(text).toContain('### API Calls');
      expect(text).toContain('**Screenshot**');
      expect(text).toMatch(/\[REDACTED_[A-Z_]+\]/);
      await waitStable(page);
      await scrollPreToApiCalls(page);
      const preLayout = await readPreLayout(page);
      expect(preLayout.headingOffset).toBeGreaterThanOrEqual(8);
      expect(preLayout.headingOffset).toBeLessThanOrEqual(16);
      expect(preLayout.visibleMarks).toBeGreaterThanOrEqual(2);
      const copyButton = page.getByTestId('bp-copy');
      await expect(copyButton).toHaveText(lang === 'en' ? 'Copy for AI' : '複製給 AI');
      await expect(page.getByTestId('bp-copy-failed')).toHaveCount(0);
      await expect(page.getByTestId('bp-copy-text-again')).toHaveCount(0);
      await expect(state.locator('footer')).not.toContainText(/Claude|Cursor|Windsurf/i);
      await blurAll(page);
      await parkMouse(page, 400, 700);
      await compose(composer, await shootReal(page), '03-markdown-for-ai', lang, out('03-markdown-for-ai'));

      // ── 02 抽屜摘要（主打）：複製文字後，按鈕變成「再複製截圖」再拍 ──
      await page.getByTestId('bp-back').click();
      await expect(state).toHaveAttribute('data-state', 'ready');
      await copyButton.click();
      await expect(copyButton).toHaveText(lang === 'en' ? 'Copy screenshot next' : '再複製截圖', {
        timeout: 10_000,
      });
      await blurAll(page);
      await parkMouse(page, 400, 700);
      await expectDrawerLayout(page, lang);
      await compose(composer, await shootReal(page), '02-drawer-timeline', lang, out('02-drawer-timeline'));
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
      await expect(options.getByTestId('options-attach-screenshot')).toHaveAttribute(
        'aria-checked',
        'true',
      );
      await expect(options.getByTestId('options-output-saved')).not.toHaveAttribute(
        'data-visible',
        'true',
      );
      await parkMouse(options, 4, 4);

      const settingsLayout = await options.evaluate(({ min, max }) => {
        const redaction = document.getElementById('redaction');
        const output = document.getElementById('output');
        const aboutTitle = document.getElementById('options-about-title');
        const prev = redaction?.previousElementSibling;
        if (!redaction || !output || !aboutTitle || !prev) throw new Error('找不到設定頁區塊');
        const top = redaction.getBoundingClientRect().top;
        const pairHeight = output.getBoundingClientRect().bottom - top;
        const target = Math.min(max, Math.max(min, Math.floor((innerHeight - pairHeight) / 2)));
        window.scrollTo(0, top + window.scrollY - target);
        return {
          prevBottom: prev.getBoundingClientRect().bottom,
          redactionTop: redaction.getBoundingClientRect().top,
          pairHeight,
          outputBottom: output.getBoundingClientRect().bottom,
          outputContentBottom: output.lastElementChild!.getBoundingClientRect().bottom,
          aboutTitleTop: aboutTitle.getBoundingClientRect().top,
        };
      }, REDACTION_TOP);
      // 上一張卡完全捲出；遮蔽、輸出兩張卡的內容完整在畫面內；關於卡的標題完全在畫面外（不切字）。
      // en 兩張卡實測合計 723px，比畫面高：放得下才要求整張卡完整，放不下時只容許卡片底部留白出畫面
      expect(settingsLayout.prevBottom).toBeLessThanOrEqual(0);
      expect(settingsLayout.redactionTop).toBeGreaterThanOrEqual(REDACTION_TOP.min - 0.5);
      expect(settingsLayout.outputContentBottom).toBeLessThanOrEqual(REAL.height - 12);
      if (settingsLayout.pairHeight + REDACTION_TOP.min <= REAL.height) {
        expect(settingsLayout.outputBottom).toBeLessThanOrEqual(REAL.height);
      }
      expect(settingsLayout.aboutTitleTop).toBeGreaterThanOrEqual(REAL.height);
      await compose(composer, await shootReal(options), '04-settings-redaction', lang, out('04-settings-redaction'));

      await options.evaluate(() => window.scrollTo(0, 0));
      await expect(options.getByTestId('options-version')).toHaveText(`v${version}`);
      await compose(composer, await shootReal(options), '05-dashcam-domains', lang, out('05-dashcam-domains'));
      await options.close();
    } finally {
      await context?.close();
      extension.remove();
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
