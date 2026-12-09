// Popup E2E（T012）：真的擴充功能（dist-e2e/）＋本機測試伺服器
// 工具列的 Popup 點不到，改以分頁開 src/popup/index.html?tabId=<id>（?tabId= 只在 e2e 版生效）
// 截圖存 .claude/shots/t012/，可用 BP_SHOTS_DIR 覆寫
import { mkdirSync } from 'node:fs';
import { resolve } from 'node:path';
import type { BrowserContext, Page, Worker } from '@playwright/test';
import {
  createUserDataDir,
  expect,
  getBadge,
  getServiceWorker,
  launchWithExtension,
  removeUserDataDir,
  tabIdOf,
  test,
  waitForInstall,
} from './fixtures.ts';
import { startTestServer } from './server.ts';
import type { PendingPack, RecState } from '../../src/services/storage.ts';
import type { DashcamDomain } from '../../src/types/index.ts';

const repoRoot = resolve(import.meta.dirname, '../..');
const shotsDir = process.env.BP_SHOTS_DIR ?? resolve(repoRoot, '.claude/shots/t012');

const MANUAL_SUBTITLE = /Manual recording · /;
const DASHCAM_SUBTITLE = /Dashcam · /;
const LONG_HOST = 'staging-payment-v2.internal.mycompany.example.com:8443';

interface PopupHook {
  getRec(tabId: number): Promise<RecState | undefined>;
  getPending(tabId: number): Promise<PendingPack | undefined>;
  whenIdle(): Promise<void>;
}
type HookScope = { __bugpackTest: PopupHook };

function getRec(sw: Worker, tabId: number): Promise<RecState | null> {
  return sw.evaluate(
    async (id) => (await (self as unknown as HookScope).__bugpackTest.getRec(id)) ?? null,
    tabId,
  );
}

function getPendingOf(sw: Worker, tabId: number): Promise<PendingPack | null> {
  return sw.evaluate(
    async (id) => (await (self as unknown as HookScope).__bugpackTest.getPending(id)) ?? null,
    tabId,
  );
}

function getDomains(sw: Worker): Promise<DashcamDomain[]> {
  return sw.evaluate(async () => {
    const stored = (await chrome.storage.local.get('settings')).settings as
      { dashcamDomains?: DashcamDomain[] } | undefined;
    return stored?.dashcamDomains ?? [];
  });
}

/** 直接寫 settings.dashcamDomains，等 SW 對帳完成 */
async function setDomains(sw: Worker, domains: DashcamDomain[]): Promise<void> {
  await sw.evaluate(async (next) => {
    const stored = (await chrome.storage.local.get('settings')).settings ?? {};
    await chrome.storage.local.set({ settings: { ...stored, dashcamDomains: next } });
  }, domains);
  await sw.evaluate(() => (self as unknown as HookScope).__bugpackTest.whenIdle());
}

const BUILTIN: DashcamDomain[] = [
  { pattern: '*://localhost/*', enabled: true, builtin: true },
  { pattern: '*://127.0.0.1/*', enabled: true, builtin: true },
  { pattern: '*://[::1]/*', enabled: true, builtin: true },
];

/** 在 Popup 頁面載入前改寫 chrome.* 的回傳值（截圖用：造出真實環境不好重現的狀態） */
interface PopupFakes {
  /** 假裝分頁的網址是這個 */
  url?: string;
  /** 假裝 ping 得到這個回覆 */
  pong?: { type: 'pong'; lateInjection: boolean; dashcam: boolean; bufferedSec?: number };
  /** 假裝所有網域都有權限 */
  grantAll?: boolean;
  /** 假裝兩個快捷鍵都沒綁 */
  noShortcuts?: boolean;
}

/** 以分頁開 Popup，等它畫出狀態（不是 loading） */
async function openPopup(
  context: BrowserContext,
  sw: Worker,
  tabId: number,
  fakes: PopupFakes = {},
): Promise<Page> {
  const popup = await context.newPage();
  await popup.setViewportSize({ width: 320, height: 600 });
  await popup.addInitScript((f) => {
    if (f.url !== undefined) {
      const url = f.url;
      chrome.tabs.get = (async (id: number) => ({ id, url })) as unknown as typeof chrome.tabs.get;
    }
    if (f.pong !== undefined) {
      const pong = f.pong;
      chrome.tabs.sendMessage = (async () => pong) as unknown as typeof chrome.tabs.sendMessage;
    }
    if (f.grantAll) {
      chrome.permissions.contains = (async () =>
        true) as unknown as typeof chrome.permissions.contains;
    }
    if (f.noShortcuts) {
      const original = chrome.commands.getAll.bind(chrome.commands);
      chrome.commands.getAll = (async () =>
        (await original()).map((command) => ({
          ...command,
          shortcut: '',
        }))) as typeof chrome.commands.getAll;
    }
  }, fakes);
  const id = new URL(sw.url()).host;
  await popup.goto(`chrome-extension://${id}/src/popup/index.html?tabId=${tabId}`);
  await expect(popup.getByTestId('popup-root')).toHaveAttribute('data-state', /^[A-G]$|^error$/);
  return popup;
}

function stateOf(popup: Page): Promise<string | null> {
  return popup.getByTestId('popup-root').getAttribute('data-state');
}

/** 按 Popup 裡會關閉 Popup 的按鈕，等它關掉 */
async function clickAndClose(popup: Page, testId: string): Promise<void> {
  await Promise.all([popup.waitForEvent('close'), popup.getByTestId(testId).click()]);
}

/** 版面檢查：寬度鎖 320、沒有水平捲軸、所有有文字的元素字級 ≥ 13px、最多一顆實心藍主按鈕 */
async function expectLayout(popup: Page): Promise<void> {
  const metrics = await popup.evaluate(() => {
    const root = document.querySelector('[data-testid="popup-root"]') as HTMLElement;
    const small: string[] = [];
    for (const element of root.querySelectorAll<HTMLElement>('*')) {
      const ownText = [...element.childNodes].some(
        (node) => node.nodeType === Node.TEXT_NODE && (node.textContent ?? '').trim() !== '',
      );
      if (!ownText) continue;
      const size = Number.parseFloat(getComputedStyle(element).fontSize);
      if (size < 13) small.push(`${element.tagName}:${size}:${element.textContent}`);
    }
    return {
      scrollWidth: document.documentElement.scrollWidth,
      rootWidth: root.getBoundingClientRect().width,
      rootHeight: root.getBoundingClientRect().height,
      overflowY: root.scrollHeight > root.clientHeight,
      small,
      primaryButtons: root.querySelectorAll('[data-testid="popup-primary"]').length,
      colorScheme: getComputedStyle(document.documentElement).colorScheme,
      background: getComputedStyle(document.body).backgroundColor,
    };
  });
  expect(metrics.scrollWidth).toBe(320);
  expect(metrics.rootWidth).toBe(320);
  expect(metrics.rootHeight).toBeGreaterThanOrEqual(168);
  expect(metrics.rootHeight).toBeLessThanOrEqual(520);
  expect(metrics.overflowY).toBe(false);
  expect(metrics.small).toEqual([]);
  expect(metrics.primaryButtons).toBeLessThanOrEqual(1);
  expect(metrics.colorScheme).toBe('light');
  expect(metrics.background).toBe('rgb(255, 255, 255)');
}

/** 元素沒有被裁切（內容寬度沒超過自己），而且整個落在 Popup 的左右內距裡 */
async function expectFullyVisible(popup: Page, testId: string): Promise<void> {
  const box = await popup.getByTestId(testId).evaluate((element) => {
    const rect = element.getBoundingClientRect();
    return {
      left: rect.left,
      right: rect.right,
      clipped: element.scrollWidth > element.clientWidth,
    };
  });
  expect(box.clipped).toBe(false);
  expect(box.left).toBeGreaterThanOrEqual(16);
  expect(box.right).toBeLessThanOrEqual(304);
}

async function shot(popup: Page, name: string): Promise<void> {
  mkdirSync(shotsDir, { recursive: true });
  await popup
    .getByTestId('popup-root')
    .screenshot({ path: resolve(shotsDir, name), animations: 'disabled' });
}

/** 開一個測試頁並回傳它的分頁 id */
async function openTestPage(
  context: BrowserContext,
  sw: Worker,
  url: string,
): Promise<{ page: Page; tabId: number }> {
  const page = await context.newPage();
  await page.goto(url);
  await expect(page.locator('h1')).toHaveText('BugPack E2E page');
  return { page, tabId: await tabIdOf(sw, page) };
}

/** 開始手動錄製（經 Popup）、整頁跳轉，等跳轉打包出現 */
async function recordThenNavigate(
  context: BrowserContext,
  sw: Worker,
  page: Page,
  tabId: number,
): Promise<void> {
  const popup = await openPopup(context, sw, tabId);
  await clickAndClose(popup, 'popup-primary');
  await expect.poll(() => getRec(sw, tabId)).not.toBeNull();
  await page.click('#boom');
  await page.waitForTimeout(1_200);
  await page.evaluate(() => {
    location.href = '/other';
  });
  await page.waitForURL('**/other');
  await expect.poll(() => getPendingOf(sw, tabId), { timeout: 10_000 }).not.toBeNull();
  await expect.poll(() => getRec(sw, tabId)).toBeNull();
}

test.describe('Popup 狀態與主按鈕', () => {
  test('localhost 已記錄 → 狀態 A；按主按鈕後該分頁出現抽屜（Dashcam）', async ({
    context,
    sw,
    server,
  }) => {
    const { page, tabId } = await openTestPage(context, sw, server.localUrl('/app'));
    await expect.poll(() => getBadge(sw, page)).toBe('•');

    const popup = await openPopup(context, sw, tabId);
    expect(await stateOf(popup)).toBe('A');
    await expect(popup.getByTestId('popup-status-title')).toHaveText('Dashcam recording');
    await expect(popup.getByTestId('popup-host')).toHaveText(`localhost:${server.port}`);
    await expect(popup.getByTestId('popup-buffered')).toHaveText(/^\d+s buffered$/);
    // 實際綁定的按鍵（預設組合在測試機上可指派，見 shortcuts.spec.ts）
    // T028 #7：剛載入、已保留未滿 60 秒 → popupCaptureBuffered
    await expect(popup.getByTestId('popup-primary')).toContainText('Capture buffered activity');
    await expect(popup.getByTestId('popup-primary').getByTestId('popup-kbd')).toHaveText(
      'Ctrl+Shift+Y',
    );
    await expect(popup).toHaveTitle('BugPack');
    expect(await popup.evaluate(() => document.documentElement.lang)).toBe('en');
    await expectLayout(popup);

    await expect(page.locator('bugpack-root')).toHaveCount(0);
    await clickAndClose(popup, 'popup-primary');
    await expect(page.locator('bugpack-root')).toContainText(DASHCAM_SUBTITLE);
  });

  test('狀態 A 的秒數來自分頁的 Dashcam buffer，開著時每秒往上加', async ({
    context,
    sw,
    server,
  }) => {
    const { tabId } = await openTestPage(context, sw, server.localUrl('/app'));
    await new Promise((done) => setTimeout(done, 2_100));
    const popup = await openPopup(context, sw, tabId);
    const read = async () =>
      Number((await popup.getByTestId('popup-buffered').textContent())?.match(/\d+/)?.[0]);
    const first = await read();
    expect(first).toBeGreaterThanOrEqual(2);
    expect(first).toBeLessThan(30);
    await expect.poll(read, { timeout: 5_000 }).toBeGreaterThan(first);
    await popup.close();
  });

  test('非白名單 app.test → 狀態 C；開始手動錄製 → rec 存在；再開 → 狀態 D；停止並打包 → 抽屜', async ({
    context,
    sw,
    server,
  }) => {
    const { page, tabId } = await openTestPage(context, sw, server.testUrl('/shop/cart'));

    const popupC = await openPopup(context, sw, tabId);
    expect(await stateOf(popupC)).toBe('C');
    await expect(popupC.getByTestId('popup-status-title')).toHaveText(
      'Dashcam is off on this site',
    );
    await expect(popupC.getByTestId('popup-primary')).toContainText('Start manual recording');
    await expect(popupC.getByTestId('popup-footer-link')).toHaveText('Enable Dashcam on app.test');
    await expectLayout(popupC);
    await clickAndClose(popupC, 'popup-primary');

    await expect.poll(() => getRec(sw, tabId)).not.toBeNull();
    await expect.poll(() => getBadge(sw, page)).toBe('REC');
    await expect(page.locator('bugpack-root')).toHaveCount(0);
    await page.click('#boom');

    const popupD = await openPopup(context, sw, tabId);
    expect(await stateOf(popupD)).toBe('D');
    await expect(popupD.getByTestId('popup-status-title')).toContainText('Recording');
    await expect(popupD.getByTestId('popup-clock')).toHaveText(/^\d\d:\d\d$/);
    await expect(popupD.getByTestId('popup-event-count')).toHaveText(/^\d+ events?$/);
    await expect(popupD.getByTestId('popup-host')).toHaveText(`app.test:${server.port}`);
    await expect(popupD.getByTestId('popup-primary')).toContainText('Stop & pack');
    // 計時會走、事件數會跟上每秒同步
    const clock = await popupD.getByTestId('popup-clock').textContent();
    await expect(popupD.getByTestId('popup-clock')).not.toHaveText(clock ?? '', {
      timeout: 5_000,
    });
    await expect(popupD.getByTestId('popup-event-count')).not.toHaveText('0 events', {
      timeout: 5_000,
    });
    await expectLayout(popupD);

    await clickAndClose(popupD, 'popup-primary');
    await expect(page.locator('bugpack-root')).toContainText(MANUAL_SUBTITLE);
    await expect.poll(() => getRec(sw, tabId)).toBeNull();
    await expect.poll(() => getBadge(sw, page)).toBe('');
  });

  test('狀態 C 的連結 → 開設定頁並預填這個網域（http 連協定一起帶）', async ({
    context,
    sw,
    server,
  }) => {
    const { tabId } = await openTestPage(context, sw, server.testUrl('/shop'));
    const popup = await openPopup(context, sw, tabId);
    const [options] = await Promise.all([
      context.waitForEvent('page'),
      popup.getByTestId('popup-footer-link').click(),
    ]);
    await options.waitForLoadState();
    const url = new URL(options.url());
    expect(url.pathname).toBe('/src/options/index.html');
    expect(url.searchParams.get('domain')).toBe('http://app.test');
    expect(url.hash).toBe('#domains');
    await expect(options.getByTestId('options-domain-input')).toHaveValue('http://app.test');
    await options.close();
  });

  test('狀態 D：放棄這次錄製要就地確認；確定放棄 → rec 清除、不開抽屜、徽章清空', async ({
    context,
    sw,
    server,
  }) => {
    const { page, tabId } = await openTestPage(context, sw, server.testUrl('/shop'));
    await clickAndClose(await openPopup(context, sw, tabId), 'popup-primary');
    await expect.poll(() => getRec(sw, tabId)).not.toBeNull();

    const popup = await openPopup(context, sw, tabId);
    expect(await stateOf(popup)).toBe('D');
    await popup.getByTestId('popup-footer-link').click();
    // 沒有立刻放棄：還在錄，焦點在「繼續錄」
    await expect(popup.getByTestId('popup-discard-confirm-row')).toBeVisible();
    await expect(popup.getByTestId('popup-discard-cancel')).toBeFocused();
    expect(await getRec(sw, tabId)).not.toBeNull();
    await expectLayout(popup);

    // 繼續錄 → 收起，還在錄
    await popup.getByTestId('popup-discard-cancel').click();
    await expect(popup.getByTestId('popup-discard-confirm-row')).toHaveCount(0);
    await expect(popup.getByTestId('popup-footer-link')).toBeFocused();
    expect(await getRec(sw, tabId)).not.toBeNull();

    await popup.getByTestId('popup-footer-link').click();
    await clickAndClose(popup, 'popup-discard-confirm');
    await expect.poll(() => getRec(sw, tabId)).toBeNull();
    await expect.poll(() => getBadge(sw, page)).toBe('');
    await expect(page.locator('bugpack-root')).toHaveCount(0);
    await expect(page.locator('bugpack-recbar')).toHaveCount(0);
    expect(await getPendingOf(sw, tabId)).toBeNull();
  });

  test('錄製中整頁跳轉 → 狀態 G；「開啟打包結果」→ preview 分頁；再跳轉一次 →「丟掉」→ pending 清除', async ({
    context,
    sw,
    server,
  }) => {
    const { page, tabId } = await openTestPage(context, sw, server.testUrl('/shop/cart'));
    await recordThenNavigate(context, sw, page, tabId);
    const pack = (await getPendingOf(sw, tabId))!;

    const popupG = await openPopup(context, sw, tabId);
    expect(await stateOf(popupG)).toBe('G');
    await expect(popupG.getByTestId('popup-status-title')).toHaveText(
      'Recording ended automatically',
    );
    await expect(popupG.getByTestId('popup-duration')).toHaveText(/^(\d+m )?\d+s$/);
    // T028 #8：G 主按鈕帶手動錄製快捷鍵
    await expect(popupG.getByTestId('popup-primary')).toHaveText('Open packCtrl+Shift+E');
    await expectLayout(popupG);

    const [preview] = await Promise.all([
      context.waitForEvent('page'),
      popupG.getByTestId('popup-primary').click(),
    ]);
    await preview.waitForLoadState();
    expect(preview.url()).toBe(
      `chrome-extension://${new URL(sw.url()).host}/src/preview/index.html?pack=${pack.packId}`,
    );
    // T029：橫幅文案改為「錄製已結束…」（原期望 'Page navigated or reloaded'）
    await expect(preview.getByTestId('preview-banner')).toContainText(
      'Recording stopped because the page navigated or reloaded.',
    );
    await expect(preview.getByTestId('bp-state')).toContainText(MANUAL_SUBTITLE);
    // 已取回：徽章恢復，再開 Popup 不再是 G（可以開始下一次錄製）
    await expect.poll(() => getBadge(sw, page)).toBe('');
    expect((await getPendingOf(sw, tabId))?.retrieved).toBe(true);
    await preview.close();
    const after = await openPopup(context, sw, tabId);
    expect(await stateOf(after)).toBe('C');
    await after.close();

    // 第二輪：再錄、再跳轉 → 新的打包覆蓋舊的 → G →「丟掉這次打包」
    await recordThenNavigate(context, sw, page, tabId);
    const second = (await getPendingOf(sw, tabId))!;
    expect(second.packId).not.toBe(pack.packId);
    expect(second.retrieved).toBeUndefined();
    await expect.poll(() => getBadge(sw, page)).toBe('1');

    const popupG2 = await openPopup(context, sw, tabId);
    expect(await stateOf(popupG2)).toBe('G');
    await expect(popupG2.getByTestId('popup-footer-link')).toHaveText('Discard this pack');
    const pagesBefore = context.pages().length;
    await clickAndClose(popupG2, 'popup-footer-link');
    await expect.poll(() => getPendingOf(sw, tabId)).toBeNull();
    await expect.poll(() => getBadge(sw, page)).toBe('');
    // 丟掉不會開預覽分頁（只少了 Popup 自己那一頁）
    expect(context.pages().length).toBe(pagesBefore - 1);
  });

  test('設定中停用 localhost → 狀態 E；「重新啟用」→ enabled 為 true，Popup 不關、原地轉 B', async ({
    context,
    sw,
    server,
  }) => {
    await setDomains(
      sw,
      BUILTIN.map((domain) =>
        domain.pattern === '*://localhost/*' ? { ...domain, enabled: false } : domain,
      ),
    );
    await expect
      .poll(() =>
        sw.evaluate(async () =>
          (await chrome.scripting.getRegisteredContentScripts()).flatMap(
            (script) => script.matches ?? [],
          ),
        ),
      )
      .not.toContain('*://localhost/*');
    const { tabId } = await openTestPage(context, sw, server.localUrl('/app'));

    const popup = await openPopup(context, sw, tabId);
    expect(await stateOf(popup)).toBe('E');
    await expect(popup.getByTestId('popup-status-title')).toHaveText('Dashcam is disabled here');
    await expect(popup.getByTestId('popup-primary')).toContainText('Start manual recording');
    await expect(popup.getByTestId('popup-footer-link')).toHaveText('Re-enable Dashcam');
    await expectLayout(popup);

    await popup.getByTestId('popup-footer-link').click();
    await expect
      .poll(async () => (await getDomains(sw)).find((d) => d.pattern === '*://localhost/*'))
      .toEqual({ pattern: '*://localhost/*', enabled: true, builtin: true });
    // 其他網域沒被動到
    expect(await getDomains(sw)).toEqual(BUILTIN);
    // Popup 還開著，轉成 B（這個分頁是停用期間開的，還沒注入）
    await expect(popup.getByTestId('popup-root')).toHaveAttribute('data-state', 'B');
    await expect(popup.getByTestId('popup-primary')).toHaveText('Reload and start recording');
    expect(popup.isClosed()).toBe(false);
    await popup.close();
  });

  test('補注入前（腳本取消註冊後新開的 localhost 分頁）→ 狀態 B；「重新整理並開始記錄」會重新載入分頁', async ({
    context,
    sw,
    server,
  }) => {
    await sw.evaluate(() => chrome.scripting.unregisterContentScripts());
    const { page, tabId } = await openTestPage(context, sw, server.localUrl('/app'));

    const popup = await openPopup(context, sw, tabId);
    expect(await stateOf(popup)).toBe('B');
    await expect(popup.getByTestId('popup-status-title')).toHaveText('Not recording this tab yet');
    await expect(popup.getByTestId('popup-primary')).toHaveText('Reload and start recording');
    await expect(popup.getByTestId('popup-primary').getByTestId('popup-kbd')).toHaveCount(0);
    await expect(popup.getByTestId('popup-secondary')).toContainText('Use manual recording');
    await expectLayout(popup);

    // 做個記號：重新載入後就不見了
    await page.evaluate(() => {
      (window as unknown as { __mark?: boolean }).__mark = true;
    });
    await clickAndClose(popup, 'popup-primary');
    // 重新載入途中 evaluate 會因為執行環境被換掉而丟錯：當作「還沒好」繼續等
    await expect
      .poll(() =>
        page
          .evaluate(() => (window as unknown as { __mark?: boolean }).__mark === true)
          .catch(() => true),
      )
      .toBe(false);
    await expect(page.locator('h1')).toHaveText('BugPack E2E page');
  });

  test('狀態 B → 重新整理後開始記錄，再開 Popup 是狀態 A', async ({ context, sw, server }) => {
    // 先開分頁再讓腳本「晚到」：取消註冊 → 開頁（沒注入）→ 重新對帳註冊回來 → Popup 的重新整理才注入
    await sw.evaluate(() => chrome.scripting.unregisterContentScripts());
    const { page, tabId } = await openTestPage(context, sw, server.localUrl('/app'));
    await setDomains(sw, [
      ...BUILTIN,
      { pattern: 'https://example.com/*', enabled: false, builtin: false },
    ]);
    await expect
      .poll(() =>
        sw.evaluate(async () => (await chrome.scripting.getRegisteredContentScripts()).length),
      )
      .toBe(2);

    const popup = await openPopup(context, sw, tabId);
    expect(await stateOf(popup)).toBe('B');
    await clickAndClose(popup, 'popup-primary');
    await expect.poll(() => getBadge(sw, page), { timeout: 10_000 }).toBe('•');

    const again = await openPopup(context, sw, tabId);
    expect(await stateOf(again)).toBe('A');
    await again.close();
  });

  test('設定讀取失敗 → 顯示一行錯誤，不白屏', async ({ context, sw, server }) => {
    const { tabId } = await openTestPage(context, sw, server.localUrl('/app'));
    const popup = await context.newPage();
    await popup.setViewportSize({ width: 320, height: 600 });
    await popup.addInitScript(() => {
      chrome.storage.local.get = (async () => {
        throw new Error('storage is broken');
      }) as unknown as typeof chrome.storage.local.get;
    });
    await popup.goto(
      `chrome-extension://${new URL(sw.url()).host}/src/popup/index.html?tabId=${tabId}`,
    );
    await expect(popup.getByTestId('popup-root')).toHaveAttribute('data-state', 'error');
    await expect(popup.getByTestId('popup-error')).toHaveText(
      "Couldn't read BugPack's status. Close this popup and open it again.",
    );
    await expect(popup.getByTestId('popup-settings')).toBeVisible();
    await expect(popup.getByTestId('popup-primary')).toHaveCount(0);
    await popup.close();
  });
});

test.describe('Popup 截圖與版面（.claude/shots/t012/）', () => {
  test('A～G（en）＋D 確認態、F file://、超長 host、沒綁快捷鍵', async ({
    context,
    sw,
    server,
  }) => {
    // A：localhost 記錄中
    const local = await openTestPage(context, sw, server.localUrl('/app'));
    await expect.poll(() => getBadge(sw, local.page)).toBe('•');
    const a = await openPopup(context, sw, local.tabId);
    expect(await stateOf(a)).toBe('A');
    await expectLayout(a);
    await shot(a, 'A-en.png');
    await a.close();

    // A：沒綁快捷鍵 → 沒有 kbd、文字置中
    const aNoKeys = await openPopup(context, sw, local.tabId, { noShortcuts: true });
    await expect(aNoKeys.getByTestId('popup-kbd')).toHaveCount(0);
    await expectLayout(aNoKeys);
    await shot(aNoKeys, 'A-no-shortcuts-en.png');
    await aNoKeys.close();

    // A：超長 host、滿 60 秒 —— host 截斷，秒數完整
    await setDomains(sw, [
      ...BUILTIN,
      {
        pattern: 'https://staging-payment-v2.internal.mycompany.example.com/*',
        enabled: true,
        builtin: false,
      },
    ]);
    const longUrl = `https://${LONG_HOST}/checkout`;
    const longPong = { type: 'pong', lateInjection: false, dashcam: true } as const;
    const aLong = await openPopup(context, sw, local.tabId, {
      url: longUrl,
      grantAll: true,
      pong: { ...longPong, bufferedSec: 42 },
    });
    expect(await stateOf(aLong)).toBe('A');
    await expect(aLong.getByTestId('popup-host')).toHaveAttribute('title', LONG_HOST);
    await expect(aLong.getByTestId('popup-buffered')).toHaveText(/^4\ds buffered$/);
    await expectFullyVisible(aLong, 'popup-buffered');
    // host 真的被截斷了（內容比自己寬），不是把秒數擠出去
    expect(
      await aLong
        .getByTestId('popup-host')
        .evaluate((element) => element.scrollWidth > element.clientWidth),
    ).toBe(true);
    await expectLayout(aLong);
    await shot(aLong, 'A-long-host-en.png');
    await aLong.close();

    const aFull = await openPopup(context, sw, local.tabId, {
      url: longUrl,
      grantAll: true,
      pong: { ...longPong, bufferedSec: 60 },
    });
    await expect(aFull.getByTestId('popup-buffered')).toHaveText('Last 60s');
    await expectFullyVisible(aFull, 'popup-buffered');
    await aFull.close();
    await setDomains(sw, BUILTIN);

    // C：超長 host —— 「Enable Dashcam on … 」前後的字都在
    const cLong = await openPopup(context, sw, local.tabId, {
      url: `https://another-${LONG_HOST}/checkout`,
    });
    expect(await stateOf(cLong)).toBe('C');
    const linkText = await cLong.getByTestId('popup-footer-link').innerText();
    expect(linkText.startsWith('Enable Dashcam on ')).toBe(true);
    expect(
      await cLong
        .getByTestId('popup-link-host')
        .evaluate((element) => element.scrollWidth > element.clientWidth),
    ).toBe(true);
    await expectLayout(cLong);
    await shot(cLong, 'C-long-host-en.png');
    await cLong.close();

    // F：chrome:// 與 file://
    const f = await openPopup(context, sw, local.tabId, { url: 'chrome://extensions/' });
    expect(await stateOf(f)).toBe('F');
    await expect(f.getByTestId('popup-primary')).toHaveCount(0);
    await expectLayout(f);
    await shot(f, 'F-en.png');
    await f.close();

    const fFile = await openPopup(context, sw, local.tabId, {
      url: 'file:///C:/work/site/index.html',
    });
    expect(await stateOf(fFile)).toBe('F');
    await expect(fFile.getByTestId('popup-file-help')).toContainText('Allow access to file URLs');
    await expectLayout(fFile);
    await shot(fFile, 'F-file-en.png');
    await fFile.close();

    // F：Chrome 線上應用程式商店
    const fStore = await openPopup(context, sw, local.tabId, {
      url: 'https://chromewebstore.google.com/',
    });
    expect(await stateOf(fStore)).toBe('F');
    await fStore.close();

    // C：一般網站
    const other = await openTestPage(context, sw, server.testUrl('/shop/cart'));
    const c = await openPopup(context, sw, other.tabId);
    expect(await stateOf(c)).toBe('C');
    await expectLayout(c);
    await shot(c, 'C-en.png');

    // D：錄製中；確認態
    await clickAndClose(c, 'popup-primary');
    await expect.poll(() => getRec(sw, other.tabId)).not.toBeNull();
    await other.page.click('#boom');
    await other.page.waitForTimeout(1_200);
    const d = await openPopup(context, sw, other.tabId);
    expect(await stateOf(d)).toBe('D');
    await expectLayout(d);
    await shot(d, 'D-en.png');
    await d.getByTestId('popup-footer-link').click();
    await expect(d.getByTestId('popup-discard-cancel')).toBeFocused();
    await expectLayout(d);
    await shot(d, 'D-confirm-en.png');
    await d.close();

    // G：整頁跳轉後
    await other.page.evaluate(() => {
      location.href = '/other';
    });
    await other.page.waitForURL('**/other');
    await expect.poll(() => getPendingOf(sw, other.tabId), { timeout: 10_000 }).not.toBeNull();
    const g = await openPopup(context, sw, other.tabId);
    expect(await stateOf(g)).toBe('G');
    await expectLayout(g);
    await shot(g, 'G-en.png');
    await g.close();

    // B：取消註冊後新開的 localhost 分頁
    await sw.evaluate(() => chrome.scripting.unregisterContentScripts());
    const late = await openTestPage(context, sw, server.localUrl('/late'));
    const b = await openPopup(context, sw, late.tabId);
    expect(await stateOf(b)).toBe('B');
    await expectLayout(b);
    await shot(b, 'B-en.png');
    await b.close();

    // E：停用 localhost
    await setDomains(
      sw,
      BUILTIN.map((domain) =>
        domain.pattern === '*://localhost/*' ? { ...domain, enabled: false } : domain,
      ),
    );
    const e = await openPopup(context, sw, late.tabId);
    expect(await stateOf(e)).toBe('E');
    await expectLayout(e);
    await shot(e, 'E-en.png');
    await e.close();
  });

  test('狀態 A（zh_TW）', async () => {
    const userDataDir = createUserDataDir();
    const context = await launchWithExtension(userDataDir, 'zh-TW');
    const server = await startTestServer();
    try {
      const sw = await getServiceWorker(context);
      await waitForInstall(sw);
      const { page, tabId } = await openTestPage(context, sw, server.localUrl('/app'));
      await expect.poll(() => getBadge(sw, page)).toBe('•');

      const popup = await openPopup(context, sw, tabId);
      expect(await stateOf(popup)).toBe('A');
      await expect(popup.getByTestId('popup-status-title')).toHaveText('Dashcam 記錄中');
      await expect(popup.getByTestId('popup-buffered')).toHaveText(/^已保留 \d+ 秒$/);
      // T028 #7：未滿 60 秒 → popupCaptureBuffered
      await expect(popup.getByTestId('popup-primary')).toContainText('擷取目前已保留的內容');
      await expect(popup.getByTestId('popup-secondary')).toContainText('開始手動錄製');
      await expect(popup.getByTestId('popup-settings')).toHaveText('設定');
      expect(await popup.evaluate(() => document.documentElement.lang)).toBe('zh-TW');
      await expectLayout(popup);
      await shot(popup, 'A-zh_TW.png');
      await popup.close();
    } finally {
      await context.close();
      await server.close();
      removeUserDataDir(userDataDir);
    }
  });
});

// ── T028：重新開啟上一次的打包結果、主按鈕文案、長 host（截圖存 .claude/shots/t028/） ──

const t028ShotsDir = process.env.BP_SHOTS_DIR ?? resolve(repoRoot, '.claude/shots/t028');

async function shot028(popup: Page, name: string): Promise<void> {
  mkdirSync(t028ShotsDir, { recursive: true });
  await popup
    .getByTestId('popup-root')
    .screenshot({ path: resolve(t028ShotsDir, name), animations: 'disabled' });
}

test.describe('T028：Popup 小修', () => {
  test('跳轉打包 → 開預覽（取回）→ 關掉預覽 → Popup 出現「重新開啟」→ 按下開同一個 pack', async ({
    context,
    sw,
    server,
  }) => {
    const { page, tabId } = await openTestPage(context, sw, server.testUrl('/shop/cart'));
    await recordThenNavigate(context, sw, page, tabId);
    const pack = (await getPendingOf(sw, tabId))!;
    const previewUrl = `chrome-extension://${new URL(sw.url()).host}/src/preview/index.html?pack=${pack.packId}`;

    // G：還沒取回 → 沒有「重新開啟」
    const popupG = await openPopup(context, sw, tabId);
    expect(await stateOf(popupG)).toBe('G');
    await expect(popupG.getByTestId('popup-reopen-pack')).toHaveCount(0);
    await expectLayout(popupG);
    await shot028(popupG, 'G-en.png');
    const [preview] = await Promise.all([
      context.waitForEvent('page'),
      popupG.getByTestId('popup-primary').click(),
    ]);
    await preview.waitForLoadState();
    expect(preview.url()).toBe(previewUrl);
    await expect.poll(async () => (await getPendingOf(sw, tabId))?.retrieved).toBe(true);
    // 誤關預覽分頁
    await preview.close();

    const popup = await openPopup(context, sw, tabId);
    expect(await stateOf(popup)).toBe('C');
    await expect(popup.getByTestId('popup-reopen-pack')).toHaveText('Reopen last packed result');
    await expectLayout(popup);
    await shot028(popup, 'C-reopen-en.png');
    const [reopened] = await Promise.all([
      context.waitForEvent('page'),
      popup.getByTestId('popup-reopen-pack').click(),
    ]);
    await reopened.waitForLoadState();
    expect(reopened.url()).toBe(previewUrl);
    // T029：橫幅文案改為「錄製已結束…」（原期望 'Page navigated or reloaded'）
    await expect(reopened.getByTestId('preview-banner')).toContainText(
      'Recording stopped because the page navigated or reloaded.',
    );
    await reopened.close();

    // 含「重新開啟」連結的狀態 A（網址／ping 用假值造出 A，打包是真的）
    const aReopen = await openPopup(context, sw, tabId, {
      url: `http://localhost:${server.port}/app`,
      grantAll: true,
      pong: { type: 'pong', lateInjection: false, dashcam: true, bufferedSec: 12 },
    });
    expect(await stateOf(aReopen)).toBe('A');
    await expect(aReopen.getByTestId('popup-primary')).toContainText('Capture buffered activity');
    await expect(aReopen.getByTestId('popup-reopen-pack')).toBeVisible();
    await expectLayout(aReopen);
    await shot028(aReopen, 'A-reopen-en.png');
    await aReopen.close();
  });

  test('截圖：A 未滿 60 秒、C 超長 host 放寬到整行', async ({ context, sw, server }) => {
    const local = await openTestPage(context, sw, server.localUrl('/app'));
    await expect.poll(() => getBadge(sw, local.page)).toBe('•');
    const a = await openPopup(context, sw, local.tabId, {
      pong: { type: 'pong', lateInjection: false, dashcam: true, bufferedSec: 30 },
    });
    expect(await stateOf(a)).toBe('A');
    await expect(a.getByTestId('popup-primary')).toHaveText(
      'Capture buffered activityCtrl+Shift+Y',
    );
    await expect(a.getByTestId('popup-primary')).toBeEnabled();
    await expectLayout(a);
    await shot028(a, 'A-buffered-en.png');
    await a.close();

    const cLong = await openPopup(context, sw, local.tabId, {
      url: `https://another-${LONG_HOST}/checkout`,
    });
    expect(await stateOf(cLong)).toBe('C');
    const host = cLong.getByTestId('popup-link-host');
    await expect(host).toHaveAttribute('title', `another-${LONG_HOST.split(':')[0]}`);
    // 折到第二行時可用到 244px（舊版卡在 148px）
    const width = await host.evaluate((element) => element.getBoundingClientRect().width);
    expect(width).toBeGreaterThan(200);
    expect(width).toBeLessThanOrEqual(244);
    await expectLayout(cLong);
    await shot028(cLong, 'C-long-host-en.png');
    await cLong.close();
  });
});
