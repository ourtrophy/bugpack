// 手動錄製 E2E（T010）：真的擴充功能（dist-e2e/）＋本機測試伺服器
// 瀏覽器級快捷鍵 Ctrl+Shift+E 按不到，改經 SW 鉤子 toggleManual（同一個處理函式）
import type { Page, Worker } from '@playwright/test';
import { capture, expect, getBadge, tabIdOf, test } from './fixtures.ts';
import type { RecState } from '../../src/services/storage.ts';
// T011 追加
import type { BrowserContext } from '@playwright/test';
import type { PendingPack } from '../../src/services/storage.ts';

const LATE_INJECTION_NOTE = 'Capture started after the page had loaded';
/** 抽屜副標：模式 · 秒數 · 網域 */
const MANUAL_SUBTITLE = /Manual recording · /;

interface ManualHook {
  toggleManual(tabId: number): Promise<void>;
  getRec(tabId: number): Promise<RecState | undefined>;
}
type HookScope = { __bugpackTest: ManualHook; __tabStatusFrom?: number[] };

/** 等同按 Ctrl+Shift+E */
async function toggleManual(sw: Worker, tabId: number): Promise<void> {
  await sw.evaluate((id) => (self as unknown as HookScope).__bugpackTest.toggleManual(id), tabId);
}

/** 讀 storage.session 的 rec:<tabId>；沒有回 null */
function getRec(sw: Worker, tabId: number): Promise<RecState | null> {
  return sw.evaluate(
    async (id) => (await (self as unknown as HookScope).__bugpackTest.getRec(id)) ?? null,
    tabId,
  );
}

/** 在 SW 記下之後每一則 tabStatus 來自哪個分頁（用來確認手動注入的實例沒有回報） */
async function spyTabStatus(sw: Worker): Promise<void> {
  await sw.evaluate(() => {
    const scope = self as unknown as HookScope;
    const seen: number[] = [];
    scope.__tabStatusFrom = seen;
    chrome.runtime.onMessage.addListener((message: { type?: string }, sender) => {
      if (message?.type === 'tabStatus' && sender.tab?.id !== undefined) seen.push(sender.tab.id);
    });
  });
}

function tabStatusFrom(sw: Worker): Promise<number[]> {
  return sw.evaluate(() => (self as unknown as HookScope).__tabStatusFrom ?? []);
}

/** 點測試頁的按鈕，等它的處理函式跑完（body[data-done]） */
async function trigger(page: Page, buttonId: string, doneName: string): Promise<void> {
  await page.click(`#${buttonId}`);
  await expect(page.locator('body')).toHaveAttribute('data-done', doneName);
}

async function openFullText(page: Page): Promise<string> {
  await page.getByTestId('bp-fulltext').click();
  await expect(page.getByTestId('bp-pre')).toBeVisible();
  return readFullText(page);
}

function readFullText(page: Page): Promise<string> {
  return page.getByTestId('bp-pre').evaluate((pre) => pre.textContent ?? '');
}

/** 等 SW 存的錄製內容含 500 的網路事件（網路事件要等背景把 body 讀完才送出，再經每秒同步） */
async function waitForSyncedFailure(sw: Worker, tabId: number): Promise<void> {
  await expect
    .poll(
      async () =>
        (await getRec(sw, tabId))?.events.some(
          (event) => event.type === 'network' && event.status === 500,
        ) ?? false,
      { timeout: 10_000 },
    )
    .toBe(true);
}

test.describe('非白名單網域（app.test）：手動錄製', () => {
  test('開始 → REC、每秒同步進 storage.session → 停止開抽屜（Manual），只含開始之後的事件', async ({
    page,
    sw,
    server,
  }) => {
    await page.goto(server.testUrl('/shop/cart'));
    await expect(page.locator('h1')).toHaveText('BugPack E2E page');
    const tabId = await tabIdOf(sw, page);
    await spyTabStatus(sw);

    // 開始錄製之前的錯誤：不該出現在輸出
    await trigger(page, 'boom', 'boom1');

    await toggleManual(sw, tabId);
    expect(await getBadge(sw, page)).toBe('REC');
    await expect(page.locator('bugpack-root')).toHaveCount(0);

    await trigger(page, 'boom', 'boom2');
    // 每秒同步：等超過一個週期後，SW 的 storage.session 已經有事件
    await page.waitForTimeout(1_200);
    const synced = await getRec(sw, tabId);
    expect(synced).not.toBeNull();
    expect(synced!.events.length).toBeGreaterThan(0);
    expect(synced!.events.some((event) => event.type === 'click')).toBe(true);
    // meta 來自頁面（第一次 recSync 覆寫 SW 先填的值）
    expect(synced!.meta.url).toBe(server.testUrl('/shop/cart'));
    expect(synced!.meta.viewport).toMatch(/^\d+x\d+$/);
    expect(synced!.meta.userAgent).toContain('Mozilla/');
    expect(synced!.meta.lateInjection).toBe(true);
    await waitForSyncedFailure(sw, tabId);

    await toggleManual(sw, tabId);
    await expect(page.locator('bugpack-root')).toHaveCount(1);
    await expect(page.locator('bugpack-root')).toContainText(MANUAL_SUBTITLE);

    const text = await openFullText(page);
    const clickAt = text.indexOf('**Click**');
    expect(clickAt).toBeGreaterThan(-1);
    expect(text.slice(clickAt, text.indexOf('\n', clickAt))).toContain('Trigger error');
    expect(text).toContain('API FAIL (500');
    expect(text).toContain('/api/fail?n=2');
    expect(text).toContain('E2E console boom #2');
    expect(text).toContain('**Mode**: manual');
    // URL 為錄製頁網址
    expect(text).toContain(`**URL**: \`${server.testUrl('/shop/cart')}\``);
    // 臨時注入＝晚注入，輸出要註明
    expect(text).toContain(LATE_INJECTION_NOTE);
    // 開始之前的錯誤不在全文內；按鈕只點了一次
    expect(text).not.toContain('E2E console boom #1');
    expect(text).not.toContain('/api/fail?n=1');
    expect(text.split('\n').filter((line) => line.includes('**Click**'))).toHaveLength(1);

    // 停止後：狀態已刪、徽章不再是 REC（非 Dashcam 分頁清空，不是綠點）
    expect(await getRec(sw, tabId)).toBeNull();
    expect(await getBadge(sw, page)).toBe('');
    // 手動注入的實例從頭到尾沒有回報 tabStatus
    expect(await tabStatusFrom(sw)).not.toContain(tabId);
  });

  test('錄製中按 Dashcam 擷取：沒有抽屜、沒有綠點（manual 實例不提供 Dashcam）', async ({
    page,
    sw,
    server,
  }) => {
    await page.goto(server.testUrl());
    await expect(page.locator('h1')).toHaveText('BugPack E2E page');
    const tabId = await tabIdOf(sw, page);
    await spyTabStatus(sw);

    await toggleManual(sw, tabId);
    expect(await getBadge(sw, page)).toBe('REC');
    await trigger(page, 'boom', 'boom1');
    await waitForSyncedFailure(sw, tabId);

    await capture(sw, page);
    expect(await getBadge(sw, page)).toBe('!');
    await expect(page.locator('bugpack-root')).toHaveCount(0);
    expect(await tabStatusFrom(sw)).not.toContain(tabId);

    // 錄製沒有因此中斷：停止後照樣開出 Manual 抽屜
    expect(await getRec(sw, tabId)).not.toBeNull();
    await toggleManual(sw, tabId);
    await expect(page.locator('bugpack-root')).toContainText(MANUAL_SUBTITLE);
    expect(await openFullText(page)).toContain('E2E console boom #1');
    expect(await getBadge(sw, page)).not.toBe('•');
    expect(await tabStatusFrom(sw)).not.toContain(tabId);
  });
});

test.describe('Dashcam 網域（localhost）：手動錄製', () => {
  test('開始並停止錄製後，Dashcam 擷取仍看得到錄製前的事件（沒有重注入、buffer 沒被清掉）', async ({
    page,
    sw,
    server,
  }) => {
    await page.goto(server.localUrl());
    await expect.poll(() => getBadge(sw, page)).toBe('•');
    const tabId = await tabIdOf(sw, page);

    await trigger(page, 'boom', 'boom1');

    await toggleManual(sw, tabId);
    expect(await getBadge(sw, page)).toBe('REC');
    await trigger(page, 'boom', 'boom2');
    await waitForSyncedFailure(sw, tabId);
    // 已注入的 Dashcam 實例不是晚注入
    expect((await getRec(sw, tabId))!.meta.lateInjection).toBe(false);

    await toggleManual(sw, tabId);
    await expect(page.locator('bugpack-root')).toContainText(MANUAL_SUBTITLE);
    const manualText = await openFullText(page);
    expect(manualText).toContain('E2E console boom #2');
    expect(manualText).not.toContain('E2E console boom #1');
    expect(manualText).not.toContain(LATE_INJECTION_NOTE);
    // 停止後徽章回綠點
    expect(await getRec(sw, tabId)).toBeNull();
    expect(await getBadge(sw, page)).toBe('•');

    // 再按 Dashcam 擷取：錄製前、錄製中的事件都還在
    // （抽屜還開在全文畫面，再擷取一次會換成最新的 Dashcam 內容）
    await capture(sw, page);
    await expect(async () => {
      const text = await readFullText(page);
      expect(text).toContain('**Mode**: dashcam');
      expect(text).toContain('E2E console boom #1');
    }).toPass({ timeout: 10_000 });
    const dashcamText = await readFullText(page);
    expect(dashcamText).toContain('/api/fail?n=1');
    expect(dashcamText).toContain('E2E console boom #2');
    expect(dashcamText).not.toContain(LATE_INJECTION_NOTE);
  });
});

// ── T011：整頁跳轉自動結束、待取回打包、預覽分頁 ──

interface PendingHook {
  getPending(tabId: number): Promise<PendingPack | undefined>;
}
type PendingScope = { __bugpackTest: PendingHook };

/** SW 鉤子：分頁最新一筆未過期的 navigation pending；沒有回 null */
function getPendingOf(sw: Worker, tabId: number): Promise<PendingPack | null> {
  return sw.evaluate(
    async (id) => (await (self as unknown as PendingScope).__bugpackTest.getPending(id)) ?? null,
    tabId,
  );
}

function getBadgeOf(sw: Worker, tabId: number): Promise<string> {
  return sw.evaluate(
    (id) =>
      (
        self as unknown as { __bugpackTest: { getBadge(id: number): Promise<string> } }
      ).__bugpackTest.getBadge(id),
    tabId,
  );
}

/**
 * 等同按 Popup 的按鈕（SW 鉤子 popupCommand，直接呼叫 handlePopupCommand）。
 * T029：取代原本的 clickAction 鉤子（T012 起圖示改開 Popup，正式版已沒有「點圖示直接動作」這條路徑）
 */
async function popupCommand(
  sw: Worker,
  command: 'toggleManual' | 'openPending',
  tabId: number,
): Promise<void> {
  await sw.evaluate(
    ([name, id]) =>
      (
        self as unknown as {
          __bugpackTest: { popupCommand(command: string, id: number): Promise<void> };
        }
      ).__bugpackTest.popupCommand(name, id),
    [command, tabId] as const,
  );
}

function previewUrlOf(sw: Worker, packId: string): string {
  return `chrome-extension://${new URL(sw.url()).host}/src/preview/index.html?pack=${packId}`;
}

/** 用 CDP 關掉擴充功能的 service worker（模擬 Chrome 閒置回收，architecture 第 7 節陷阱 7） */
async function stopServiceWorker(context: BrowserContext, page: Page, sw: Worker): Promise<void> {
  const cdp = await context.newCDPSession(page);
  try {
    const { targetInfos } = await cdp.send('Target.getTargets');
    const target = targetInfos.find(
      (info) => info.type === 'service_worker' && info.url === sw.url(),
    );
    if (!target) throw new Error('找不到擴充功能的 service worker target');
    await cdp.send('Target.closeTarget', { targetId: target.targetId });
  } finally {
    await cdp.detach().catch(() => {});
  }
}

test.describe('整頁跳轉（T011）', () => {
  test('錄製中整頁跳轉 → 待取回打包、徽章 1 → 預覽分頁可看、可複製、重新整理仍在、二段確認丟掉', async ({
    page,
    sw,
    server,
    context,
  }) => {
    await page.goto(server.testUrl('/shop/cart'));
    await expect(page.locator('h1')).toHaveText('BugPack E2E page');
    const tabId = await tabIdOf(sw, page);

    await toggleManual(sw, tabId);
    expect(await getBadge(sw, page)).toBe('REC');
    await trigger(page, 'boom', 'boom1');
    await waitForSyncedFailure(sw, tabId);

    const beforeUrl = page.url();
    await page.evaluate(() => {
      location.href = '/other';
    });
    await page.waitForURL('**/other');

    // pagehide 最後一批 → 250ms 後轉 pending、刪 rec、徽章「1」
    await expect.poll(() => getPendingOf(sw, tabId), { timeout: 10_000 }).not.toBeNull();
    const pack = (await getPendingOf(sw, tabId))!;
    expect(pack.kind).toBe('navigation');
    expect(pack.meta.url).toBe(beforeUrl);
    expect(await getRec(sw, tabId)).toBeNull();
    await expect.poll(() => getBadgeOf(sw, tabId)).toBe('1');
    // 跳轉後不續錄、不在新頁面注入抽屜
    await expect(page.locator('bugpack-root')).toHaveCount(0);

    // 預覽分頁
    const previewUrl = previewUrlOf(sw, pack.packId);
    // chrome-extension: 是不透明來源、app.test 不是安全來源，都不能 grantPermissions；
    // 剪貼簿是整個瀏覽器共用的，改授權給 localhost，複製後從 localhost 的分頁讀
    await context.grantPermissions(['clipboard-read', 'clipboard-write'], {
      origin: new URL(server.localUrl()).origin,
    });
    const reader = await context.newPage();
    await reader.goto(server.localUrl('/clipboard-reader'));
    const preview = await context.newPage();
    await preview.goto(previewUrl);
    await expect(preview.getByTestId('preview-banner')).toContainText(
      'Recording stopped because the page navigated or reloaded.',
    );
    await expect(preview.getByTestId('bp-state')).toContainText(MANUAL_SUBTITLE);

    // 版面：<aside> 不是 fixed、寬度 ≤ 720px；1280×720 下沒有外層捲軸
    const layout = await preview.getByTestId('bp-state').evaluate((aside) => ({
      position: getComputedStyle(aside).position,
      width: aside.getBoundingClientRect().width,
      scrollHeight: document.documentElement.scrollHeight,
      innerHeight: window.innerHeight,
    }));
    expect(layout.position).not.toBe('fixed');
    expect(layout.width).toBeLessThanOrEqual(720);
    expect(layout.width).toBeGreaterThan(600);
    expect(layout.scrollHeight).toBeLessThanOrEqual(layout.innerHeight);

    const text = await openFullText(preview);
    const clickAt = text.indexOf('**Click**');
    expect(clickAt).toBeGreaterThan(-1);
    expect(text.slice(clickAt, text.indexOf('\n', clickAt))).toContain('Trigger error');
    expect(text).toContain('API FAIL (500');
    expect(text).toContain('**Mode**: manual');
    // URL 行為跳轉前的網址
    expect(text).toContain(`**URL**: \`${beforeUrl}\``);
    expect(text).not.toContain('/other');

    // 複製：剪貼簿等於全文（Windows 剪貼簿可能把換行存成 CRLF）
    await preview.bringToFront();
    await preview.getByTestId('bp-copy').click();
    await expect(preview.getByTestId('bp-copy')).toContainText('Copied');
    await reader.bringToFront();
    await expect
      .poll(async () =>
        (await reader.evaluate(() => navigator.clipboard.readText())).replaceAll('\r\n', '\n'),
      )
      .toBe(text);
    await reader.close();
    await preview.bringToFront();

    // 重新整理仍可看（preview 讀取後不刪）
    await preview.reload();
    await expect(preview.getByTestId('bp-state')).toContainText(MANUAL_SUBTITLE);
    expect(await getPendingOf(sw, tabId)).not.toBeNull();

    // 丟掉：第一下只進確認態；按取消後打包仍在
    await preview.getByTestId('preview-discard').click();
    await expect(preview.getByTestId('preview-banner')).toHaveAttribute('data-confirming', 'true');
    // 焦點落在「取消」（第 1 輪退件）：連按 Enter 不會誤刪
    await expect(preview.getByTestId('preview-discard-cancel')).toBeFocused();
    await preview.getByTestId('preview-discard-cancel').click();
    await expect(preview.getByTestId('preview-discard')).toBeFocused();
    expect(await getPendingOf(sw, tabId)).not.toBeNull();
    expect(await getBadgeOf(sw, tabId)).toBe('1');

    // Esc 只取消確認，不關分頁
    await preview.getByTestId('preview-discard').click();
    await expect(preview.getByTestId('preview-discard-confirm')).toBeVisible();
    await preview.keyboard.press('Escape');
    await expect(preview.getByTestId('preview-discard')).toBeVisible();
    expect(preview.isClosed()).toBe(false);

    // 丟掉 → 確定丟掉：空狀態、打包刪除、徽章清除
    await preview.getByTestId('preview-discard').click();
    await preview.getByTestId('preview-discard-confirm').click();
    await expect(preview.getByTestId('preview-empty')).toBeVisible();
    // T029：使用者剛丟掉 → 「已丟掉」標題（原本和過期共用 'This pack has expired or was discarded'／'BugPack · Pack expired'）
    await expect(preview.getByTestId('preview-empty')).toContainText('Pack discarded');
    await expect(preview.getByTestId('preview-empty')).toHaveAttribute('data-reason', 'discarded');
    await expect(preview.getByTestId('preview-empty-next')).toHaveText(
      'To try again, go back to the page and reproduce the bug.',
    );
    expect(await getPendingOf(sw, tabId)).toBeNull();
    await expect.poll(() => getBadgeOf(sw, tabId)).toBe('');
    await expect(preview).toHaveTitle('BugPack · Pack discarded');

    // 跳轉後 rec 不再卡住：同一分頁再按快捷鍵可以重新開始
    await toggleManual(sw, tabId);
    expect(await getBadgeOf(sw, tabId)).toBe('REC');
    expect(await getRec(sw, tabId)).not.toBeNull();
  });

  test('錄製中 history.pushState（SPA 換頁）→ 不產生 pending、仍在錄製', async ({
    page,
    sw,
    server,
  }) => {
    await page.goto(server.testUrl('/spa'));
    await expect(page.locator('h1')).toHaveText('BugPack E2E page');
    const tabId = await tabIdOf(sw, page);

    await toggleManual(sw, tabId);
    await trigger(page, 'boom', 'boom1');
    await waitForSyncedFailure(sw, tabId);
    await trigger(page, 'push', 'push');
    expect(page.url()).toContain('/pushed/route');
    // 等過 250ms 的合併時間與一次同步週期
    await page.waitForTimeout(1_500);

    expect(await getPendingOf(sw, tabId)).toBeNull();
    expect(await getRec(sw, tabId)).not.toBeNull();
    expect(await getBadgeOf(sw, tabId)).toBe('REC');

    // 照常停止開抽屜
    await toggleManual(sw, tabId);
    await expect(page.locator('bugpack-root')).toContainText(MANUAL_SUBTITLE);
    expect(await openFullText(page)).toContain('E2E console boom #1');
  });

  test('跳轉產生 pending → 圖示點擊：錄製中先停錄（不開舊預覽），沒在錄才開預覽分頁、徽章恢復', async ({
    page,
    sw,
    server,
    context,
  }) => {
    await page.goto(server.testUrl('/shop/cart'));
    await expect(page.locator('h1')).toHaveText('BugPack E2E page');
    const tabId = await tabIdOf(sw, page);

    await toggleManual(sw, tabId);
    await trigger(page, 'boom', 'boom1');
    await waitForSyncedFailure(sw, tabId);
    await page.evaluate(() => {
      location.href = '/other';
    });
    await page.waitForURL('**/other');
    await expect.poll(() => getPendingOf(sw, tabId), { timeout: 10_000 }).not.toBeNull();
    const pack = (await getPendingOf(sw, tabId))!;
    await expect.poll(() => getBadgeOf(sw, tabId)).toBe('1');

    const opened: Page[] = [];
    context.on('page', (newPage) => opened.push(newPage));

    // 有未取回的舊打包又開始新錄製：圖示先停錄（REC ＞ 未取回 1），抽屜開在本頁、不開預覽
    await toggleManual(sw, tabId);
    expect(await getBadgeOf(sw, tabId)).toBe('REC');
    await popupCommand(sw, 'toggleManual', tabId);
    await expect(page.locator('bugpack-root')).toContainText(MANUAL_SUBTITLE);
    expect(await getRec(sw, tabId)).toBeNull();
    // 停錄後還有未取回的打包 → 徽章回「1」
    await expect.poll(() => getBadgeOf(sw, tabId)).toBe('1');
    expect(opened).toHaveLength(0);

    // 沒在錄：圖示開預覽分頁（就是這筆打包），徽章恢復
    const [preview] = await Promise.all([
      context.waitForEvent('page'),
      popupCommand(sw, 'openPending', tabId),
    ]);
    await preview.waitForLoadState();
    expect(preview.url()).toBe(previewUrlOf(sw, pack.packId));
    await expect(preview.getByTestId('preview-banner')).toContainText(
      'Recording stopped because the page navigated or reloaded.',
    );
    await expect(preview.getByTestId('bp-state')).toContainText(MANUAL_SUBTITLE);
    await expect.poll(() => getBadgeOf(sw, tabId)).toBe('');
    // 已取回：打包保留（重新整理仍可看），但不再參與徽章
    expect((await getPendingOf(sw, tabId))?.retrieved).toBe(true);
    await preview.close();
  });

  test('預覽分頁：打包不存在 → 過期空狀態', async ({ sw, context }) => {
    const preview = await context.newPage();
    await preview.goto(previewUrlOf(sw, 'no-such-pack'));
    await expect(preview.getByTestId('preview-empty')).toBeVisible();
    await expect(preview.getByTestId('bp-state')).toHaveCount(0);
    await expect(preview).toHaveTitle('BugPack · Pack expired');
  });
});

test.describe('SW 被回收後繼續錄（架構第 7 節陷阱 7，T011 補）', () => {
  test('錄製中 service worker 被關掉：狀態在 storage.session，喚醒後繼續同步，停止時前後的事件都在', async ({
    page,
    sw,
    server,
    context,
  }) => {
    await page.goto(server.testUrl('/sw'));
    await expect(page.locator('h1')).toHaveText('BugPack E2E page');
    const tabId = await tabIdOf(sw, page);

    await toggleManual(sw, tabId);
    await trigger(page, 'boom', 'boom1');
    await waitForSyncedFailure(sw, tabId);
    const startedAt = (await getRec(sw, tabId))!.startedAt;
    // 記號放在 SW 的全域：重新啟動的是新的全域環境，記號會不見（證明真的被回收過）
    await sw.evaluate(() => {
      (self as unknown as { __t011Marker?: string }).__t011Marker = 'before-stop';
    });

    await stopServiceWorker(context, page, sw);
    // 頁面的每秒同步（runtime 訊息）會喚醒新的 SW；
    // Playwright 不會發新的 serviceworker 事件，但同一個 Worker 物件會接到重新啟動後的實例
    await trigger(page, 'boom', 'boom2');

    await expect
      .poll(
        async () =>
          (await getRec(sw, tabId))?.events.filter(
            (event) => event.type === 'network' && event.status === 500,
          ).length ?? 0,
        { timeout: 15_000 },
      )
      .toBe(2);
    expect(
      await sw.evaluate(() => (self as unknown as { __t011Marker?: string }).__t011Marker ?? null),
    ).toBeNull();
    expect((await getRec(sw, tabId))!.startedAt).toBe(startedAt);
    expect(await getBadgeOf(sw, tabId)).toBe('REC');

    await toggleManual(sw, tabId);
    await expect(page.locator('bugpack-root')).toContainText(MANUAL_SUBTITLE);
    const text = await openFullText(page);
    expect(text).toContain('E2E console boom #1');
    expect(text).toContain('E2E console boom #2');
    expect(await getRec(sw, tabId)).toBeNull();
  });
});
