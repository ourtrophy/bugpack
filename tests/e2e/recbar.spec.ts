// 錄製條 E2E（T017）：真的擴充功能（dist-e2e/）＋本機測試伺服器
// 瀏覽器級快捷鍵 Ctrl+Shift+E 按不到，改經 SW 鉤子 toggleManual（同一個處理函式）
// 截圖存 .claude/shots/t017/（可用 BP_SHOTS_DIR 覆寫）
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import type { Locator, Page, Worker } from '@playwright/test';
import {
  capture,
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
import type { RecState, UiState } from '../../src/services/storage.ts';

const repoRoot = resolve(import.meta.dirname, '../..');
const shotsDir = process.env.BP_SHOTS_DIR ?? resolve(repoRoot, '.claude/shots/t017');

interface ManualHook {
  toggleManual(tabId: number): Promise<void>;
  getRec(tabId: number): Promise<RecState | undefined>;
}
type HookScope = { __bugpackTest: ManualHook };
type KeyScope = { __t017Keys: string[] };

async function toggleManual(sw: Worker, tabId: number): Promise<void> {
  await sw.evaluate((id) => (self as unknown as HookScope).__bugpackTest.toggleManual(id), tabId);
}

function getRec(sw: Worker, tabId: number): Promise<RecState | null> {
  return sw.evaluate(
    async (id) => (await (self as unknown as HookScope).__bugpackTest.getRec(id)) ?? null,
    tabId,
  );
}

function getUi(sw: Worker): Promise<Partial<UiState>> {
  return sw.evaluate(async () => ((await chrome.storage.local.get('ui')).ui ?? {}) as object);
}

function setUi(sw: Worker, ui: Partial<UiState>): Promise<void> {
  return sw.evaluate((value) => chrome.storage.local.set({ ui: value }), ui);
}

/** 首次提示已看過 2 次：其他案例不受提示干擾 */
const TIP_SEEN: Partial<UiState> = { recTipShownCount: 2, recTipDismissed: false };

const bar = (page: Page): Locator => page.getByTestId('bp-recbar');

/** 開始錄製並等錄製條出現 */
async function startRecording(sw: Worker, page: Page, tabId: number): Promise<void> {
  await toggleManual(sw, tabId);
  await expect(bar(page)).toBeVisible();
}

async function trigger(page: Page, buttonId: string, doneName: string): Promise<void> {
  await page.click(`#${buttonId}`);
  await expect(page.locator('body')).toHaveAttribute('data-done', doneName);
}

async function readCount(page: Page): Promise<number> {
  const text = (await page.getByTestId('bp-recbar-count').textContent()) ?? '';
  return Number.parseInt(text, 10);
}

async function openFullText(page: Page): Promise<string> {
  await page.getByTestId('bp-fulltext').click();
  await expect(page.getByTestId('bp-pre')).toBeVisible();
  return page.getByTestId('bp-pre').evaluate((pre) => pre.textContent ?? '');
}

/** 在宿主頁註冊 window capture 的 keydown 監聽（晚於擴充功能的 keyGuard 註冊） */
async function spyHostKeys(page: Page): Promise<void> {
  await page.evaluate(() => {
    const scope = window as unknown as KeyScope;
    scope.__t017Keys = [];
    window.addEventListener('keydown', (event) => scope.__t017Keys.push(event.key), true);
  });
}

function hostKeys(page: Page): Promise<string[]> {
  return page.evaluate(() => (window as unknown as KeyScope).__t017Keys);
}

/** 用滑鼠拖錄製條：從計時文字（非按鈕區）按下，分段移動到目標點後放開 */
async function dragBarTo(page: Page, x: number, y: number): Promise<void> {
  const box = await page.getByTestId('bp-recbar-timer').boundingBox();
  if (!box) throw new Error('找不到錄製條計時');
  await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
  await page.mouse.down();
  await page.mouse.move(x, y, { steps: 12 });
  await page.mouse.up();
}

test.describe('錄製條（app.test，非白名單網域）', () => {
  test.beforeEach(async ({ sw }) => {
    await setUi(sw, TIP_SEEN);
  });

  test('開始後出現錄製條：計時每秒更新、事件數隨宿主頁點擊增加；宿主與抽屜分開', async ({
    page,
    sw,
    server,
  }) => {
    await page.goto(server.testUrl());
    const tabId = await tabIdOf(sw, page);
    await startRecording(sw, page, tabId);

    await expect(page.locator('bugpack-recbar')).toHaveCount(1);
    await expect(page.locator('bugpack-root')).toHaveCount(0);
    await expect(page.getByTestId('bp-recbar-timer')).toHaveText(/^\d\d:\d\d$/);

    // 解析 mm:ss 為秒數；poll 直到 ≥ 2 秒（格式不符回 -1，不會誤過）
    const timerSeconds = async (): Promise<number> => {
      const text = (await page.getByTestId('bp-recbar-timer').textContent()) ?? '';
      const match = /^(\d\d):(\d\d)$/.exec(text);
      return match ? Number(match[1]) * 60 + Number(match[2]) : -1;
    };
    await expect.poll(timerSeconds, { timeout: 5_000 }).toBeGreaterThanOrEqual(2);

    await page.click('#push');
    await page.click('#gql');
    await expect(page.locator('body')).toHaveAttribute('data-done', 'gql');
    await page.click('#auth');
    await expect(page.locator('body')).toHaveAttribute('data-done', 'auth');
    await expect.poll(() => readCount(page), { timeout: 5_000 }).toBeGreaterThanOrEqual(3);
  });

  test('停止並打包：錄製條消失、抽屜出現，全文不含錄製條自己的點擊；rec: 已刪', async ({
    page,
    sw,
    server,
  }) => {
    await page.goto(server.testUrl());
    const tabId = await tabIdOf(sw, page);
    await startRecording(sw, page, tabId);

    await trigger(page, 'boom', 'boom1');
    // 錄製條上的非按鈕區點擊、× 後繼續錄，都不該記入時間軸
    await page.getByTestId('bp-recbar-timer').click();
    await page.getByTestId('bp-recbar-discard').click();
    await page.getByTestId('bp-recbar-confirm-continue').click();
    await expect(page.getByTestId('bp-recbar-stop')).toBeVisible();
    // 等最後的事件同步過（網路事件要等背景讀完 body）
    await expect
      .poll(async () => (await getRec(sw, tabId))?.events.length ?? 0, { timeout: 10_000 })
      .toBeGreaterThan(0);

    await page.getByTestId('bp-recbar-stop').click();
    await expect(page.locator('bugpack-recbar')).toHaveCount(0);
    await expect(page.locator('bugpack-root')).toHaveCount(1);

    const text = await openFullText(page);
    expect(text).toContain('**Mode**: manual');
    expect(text).toContain('E2E console boom #1');
    const clickLines = text.split('\n').filter((line) => line.includes('**Click**'));
    expect(clickLines).toHaveLength(1);
    expect(clickLines[0]).toContain('Trigger error');
    for (const own of ['Stop & pack', 'Continue']) {
      expect(text).not.toContain(own);
    }

    await expect.poll(() => getRec(sw, tabId)).toBeNull();
    await expect.poll(() => getBadge(sw, page)).toBe('');
  });

  test('× → 確認列 → 繼續錄仍在錄；再 × → 放棄：錄製條消失、沒有抽屜、rec: 已刪', async ({
    page,
    sw,
    server,
  }) => {
    await page.goto(server.testUrl());
    const tabId = await tabIdOf(sw, page);
    await startRecording(sw, page, tabId);

    const width = (await bar(page).boundingBox())!.width;
    await page.getByTestId('bp-recbar-discard').click();
    await expect(page.getByTestId('bp-recbar-confirm')).toBeVisible();
    await expect(page.getByTestId('bp-recbar-confirm-continue')).toBeFocused();
    // 確認列就地替換：寬高不變
    expect((await bar(page).boundingBox())!.width).toBe(width);

    await page.getByTestId('bp-recbar-confirm-continue').click();
    await expect(page.getByTestId('bp-recbar-confirm')).toHaveCount(0);
    await expect(page.getByTestId('bp-recbar-discard')).toBeFocused();
    expect(await getRec(sw, tabId)).not.toBeNull();
    expect(await getBadge(sw, page)).toBe('REC');

    await page.getByTestId('bp-recbar-discard').click();
    await page.getByTestId('bp-recbar-confirm-discard').click();
    await expect(page.locator('bugpack-recbar')).toHaveCount(0);
    await expect.poll(() => getRec(sw, tabId)).toBeNull();
    await expect.poll(() => getBadge(sw, page)).toBe('');
    await expect(page.locator('bugpack-root')).toHaveCount(0);
  });

  test('在錄製條上按 Esc 不會停止錄製；錄製條聚焦時宿主頁收得到一般按鍵，抽屜聚焦時收不到', async ({
    page,
    sw,
    server,
  }) => {
    await page.goto(server.testUrl());
    const tabId = await tabIdOf(sw, page);
    await startRecording(sw, page, tabId);
    await spyHostKeys(page);

    await page.getByTestId('bp-recbar-stop').focus();
    await page.keyboard.press('Escape');
    await page.keyboard.press('a');
    // 錄製條沒有攔鍵盤：宿主頁的 window capture 監聽都收得到
    expect(await hostKeys(page)).toEqual(['Escape', 'a']);
    // Esc 沒有停止錄製
    await page.waitForTimeout(300);
    await expect(bar(page)).toBeVisible();
    await expect(page.getByTestId('bp-recbar-confirm')).toHaveCount(0);
    expect(await getRec(sw, tabId)).not.toBeNull();
    expect(await getBadge(sw, page)).toBe('REC');

    // 停止並打包 → 抽屜：抽屜聚焦時一般按鍵被 keyGuard 攔下（既有行為不變）
    await page.getByTestId('bp-recbar-stop').click();
    await expect(page.locator('bugpack-root')).toHaveCount(1);
    await page.getByTestId('bp-note').focus();
    await page.keyboard.press('b');
    expect(await hostKeys(page)).toEqual(['Escape', 'a']);
    await expect(page.getByTestId('bp-note')).toHaveValue('b');
  });

  test('拖到左上角後停止，再次開始錄製時錄製條在左上角', async ({ page, sw, server }) => {
    await page.goto(server.testUrl());
    const tabId = await tabIdOf(sw, page);
    await startRecording(sw, page, tabId);
    await expect(bar(page)).toHaveAttribute('data-corner', 'br');
    const clicksBefore = await readCount(page);

    await dragBarTo(page, 120, 60);
    await expect(bar(page)).toHaveAttribute('data-corner', 'tl');
    await expect
      .poll(async () => {
        const box = await bar(page).boundingBox();
        return box ? [Math.round(box.x), Math.round(box.y)] : null;
      })
      .toEqual([16, 16]);
    await expect.poll(async () => (await getUi(sw)).recBarCorner).toBe('tl');
    // 拖曳不算事件
    await page.waitForTimeout(1_100);
    expect(await readCount(page)).toBe(clicksBefore);

    await toggleManual(sw, tabId);
    await expect(page.locator('bugpack-recbar')).toHaveCount(0);
    await page.getByTestId('bp-close').click();

    await startRecording(sw, page, tabId);
    await expect(bar(page)).toHaveAttribute('data-corner', 'tl');
    const box = (await bar(page).boundingBox())!;
    expect(Math.round(box.x)).toBe(16);
    expect(Math.round(box.y)).toBe(16);
  });

  test('首次提示：第 1、2 次錄製顯示，第 3 次不顯示；點掉＝不再顯示', async ({
    page,
    sw,
    server,
  }) => {
    await setUi(sw, { recTipShownCount: 0, recTipDismissed: false });
    await page.goto(server.testUrl());
    const tabId = await tabIdOf(sw, page);

    for (const [round, shown] of [
      [1, true],
      [2, true],
      [3, false],
    ] as const) {
      await startRecording(sw, page, tabId);
      if (shown) {
        await expect(page.getByTestId('bp-recbar-tip')).toBeVisible();
        await expect.poll(async () => (await getUi(sw)).recTipShownCount).toBe(round);
      } else {
        await page.waitForTimeout(300);
        await expect(page.getByTestId('bp-recbar-tip')).toHaveCount(0);
      }
      await page.getByTestId('bp-recbar-discard').click();
      await page.getByTestId('bp-recbar-confirm-discard').click();
      await expect(page.locator('bugpack-recbar')).toHaveCount(0);
      await expect.poll(() => getRec(sw, tabId)).toBeNull();
    }

    // 點掉：即使次數還沒滿也不再顯示
    await setUi(sw, { recTipShownCount: 0, recTipDismissed: false });
    await startRecording(sw, page, tabId);
    await page.getByTestId('bp-recbar-tip').click();
    await expect(page.getByTestId('bp-recbar-tip')).toHaveCount(0);
    await expect.poll(async () => (await getUi(sw)).recTipDismissed).toBe(true);
  });

  test('達到 300 筆：顯示上限提示、不中斷錄製', async ({ page, sw, server }) => {
    await page.goto(server.testUrl());
    const tabId = await tabIdOf(sw, page);
    await startRecording(sw, page, tabId);
    await expect(page.getByTestId('bp-recbar-cap')).toHaveCount(0);

    // 動作分類配額 150：點超過就會開始丟最舊的（dropped.quota > 0）
    await page.evaluate(() => {
      const target = document.querySelector('h1')!;
      for (let i = 0; i < 160; i += 1) target.click();
    });
    await expect(page.getByTestId('bp-recbar-cap')).toBeVisible({ timeout: 5_000 });
    // T028 #13：文案不再寫固定數字
    await expect(page.getByTestId('bp-recbar-cap')).toHaveText(
      'Too many events — older ones are being dropped. Stop soon.',
    );
    // 仍在錄製
    expect(await getBadge(sw, page)).toBe('REC');
    await expect(page.getByTestId('bp-recbar-stop')).toBeEnabled();
  });

  test('宿主頁 html { font-size: 62.5% }：錄製條所有文字 ≥ 13px，主列 46px、寬 360px', async ({
    page,
    sw,
    server,
  }) => {
    await setUi(sw, { recTipShownCount: 0, recTipDismissed: false });
    await page.goto(server.testUrl());
    await page.evaluate(() => {
      document.documentElement.style.fontSize = '62.5%';
    });
    const tabId = await tabIdOf(sw, page);
    await startRecording(sw, page, tabId);
    await expect(page.getByTestId('bp-recbar-tip')).toBeVisible();

    const measure = () =>
      page.locator('bugpack-recbar').evaluate((host) => {
        const root = host.shadowRoot!;
        const sizes: { text: string; size: number }[] = [];
        const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
        for (let node = walker.nextNode(); node; node = walker.nextNode()) {
          const text = node.textContent?.trim() ?? '';
          if (!text || !node.parentElement) continue;
          sizes.push({
            text,
            size: Number.parseFloat(getComputedStyle(node.parentElement).fontSize),
          });
        }
        const stop = root.querySelector('[data-testid="bp-recbar-stop"]');
        const row = stop?.parentElement?.getBoundingClientRect();
        const outer = root.querySelector('[data-testid="bp-recbar"]')!.getBoundingClientRect();
        return { sizes, rowHeight: row?.height ?? 0, width: outer.width };
      });

    const normal = await measure();
    expect(await page.evaluate(() => getComputedStyle(document.documentElement).fontSize)).toBe(
      '10px',
    );
    expect(normal.sizes.length).toBeGreaterThanOrEqual(5);
    for (const { text, size } of normal.sizes) {
      expect(size, text).toBeGreaterThanOrEqual(13);
    }
    // 主列 44 + 上下邊框 1px（外框 border）＝ 46；這裡量主列本身
    expect(normal.rowHeight).toBe(44);
    expect(normal.width).toBe(360);
    const outerHeight = (await bar(page).boundingBox())!.height;
    // 一般＋提示條：外框含主列、提示條與邊框
    expect(outerHeight).toBeGreaterThan(46);

    // 確認列也量一次
    await page.getByTestId('bp-recbar-discard').click();
    const confirm = await measure();
    for (const { text, size } of confirm.sizes) {
      expect(size, text).toBeGreaterThanOrEqual(13);
    }
    expect((await bar(page).boundingBox())!.height).toBe(46);
  });
});

test.describe('錄製條與抽屜同時存在（localhost，Dashcam 網域）', () => {
  test('錄製中先 Dashcam 擷取：<bugpack-root> 與 <bugpack-recbar> 是兩個元素；關掉抽屜後錄製條仍在', async ({
    page,
    sw,
    server,
  }) => {
    await setUi(sw, TIP_SEEN);
    await page.goto(server.localUrl());
    await expect.poll(() => getBadge(sw, page)).toBe('•');
    const tabId = await tabIdOf(sw, page);
    await startRecording(sw, page, tabId);

    await capture(sw, page);
    await expect(page.locator('bugpack-root')).toHaveCount(1);
    await expect(page.locator('bugpack-recbar')).toHaveCount(1);
    const distinct = await page.evaluate(() => {
      const drawer = document.querySelector('bugpack-root');
      const recbar = document.querySelector('bugpack-recbar');
      return !!drawer && !!recbar && drawer !== recbar && drawer.shadowRoot !== recbar.shadowRoot;
    });
    expect(distinct).toBe(true);

    await page.getByTestId('bp-close').click();
    await expect(page.locator('bugpack-root')).toHaveCount(0);
    await expect(page.locator('bugpack-recbar')).toHaveCount(1);
    await expect(bar(page)).toBeVisible();
    expect(await getRec(sw, tabId)).not.toBeNull();
  });
});

// ---------- 截圖 ----------

/** 拍錄製條周圍（含陰影）；關掉動畫，等計時跳過一次 */
async function shootBar(page: Page, name: string): Promise<void> {
  const box = (await bar(page).boundingBox())!;
  const viewport = page.viewportSize()!;
  const pad = 32;
  const x = Math.max(0, box.x - pad);
  const y = Math.max(0, box.y - pad);
  await page.screenshot({
    path: resolve(shotsDir, `${name}.png`),
    animations: 'disabled',
    clip: {
      x,
      y,
      width: Math.min(viewport.width - x, box.width + pad * 2),
      height: Math.min(viewport.height - y, box.height + pad * 2),
    },
  });
}

test.describe('錄製條截圖', () => {
  test.beforeAll(() => {
    mkdirSync(shotsDir, { recursive: true });
  });

  test('en：一般（62.5% 宿主頁）、首次提示、放棄確認、300 筆、左上角、360px 窄視窗', async ({
    page,
    sw,
    server,
  }) => {
    await setUi(sw, { recTipShownCount: 0, recTipDismissed: false });
    await page.goto(server.testUrl());
    await page.evaluate(() => {
      document.documentElement.style.fontSize = '62.5%';
    });
    const tabId = await tabIdOf(sw, page);
    await startRecording(sw, page, tabId);
    await expect(page.getByTestId('bp-recbar-tip')).toBeVisible();
    await shootBar(page, 'tip-en');

    await page.getByTestId('bp-recbar-tip').click();
    await page.click('#push');
    await page.waitForTimeout(1_100);
    await shootBar(page, 'normal-en');

    await page.getByTestId('bp-recbar-discard').click();
    await shootBar(page, 'confirm-en');
    await page.getByTestId('bp-recbar-confirm-continue').click();

    await page.evaluate(() => {
      const target = document.querySelector('h1')!;
      for (let i = 0; i < 160; i += 1) target.click();
    });
    await expect(page.getByTestId('bp-recbar-cap')).toBeVisible({ timeout: 5_000 });
    await shootBar(page, 'cap-en');

    await dragBarTo(page, 120, 60);
    await expect(bar(page)).toHaveAttribute('data-corner', 'tl');
    await page.waitForTimeout(300);
    await shootBar(page, 'corner-tl-cap-en');

    // 360px 窄視窗：外框 344、左右各 8
    await page.setViewportSize({ width: 360, height: 640 });
    await expect
      .poll(async () => {
        const box = await bar(page).boundingBox();
        return box ? [Math.round(box.x), Math.round(box.width)] : null;
      })
      .toEqual([8, 344]);
    const overflow = await bar(page).evaluate((el) => el.scrollWidth - el.clientWidth);
    expect(overflow).toBe(0);
    await page.screenshot({ path: resolve(shotsDir, 'narrow-360-en.png'), animations: 'disabled' });
  });

  test('zh_TW：一般、首次提示、放棄確認', async ({ server }) => {
    const userDataDir = createUserDataDir();
    const context = await launchWithExtension(userDataDir, 'zh-TW');
    try {
      const sw = await getServiceWorker(context);
      await waitForInstall(sw);
      await setUi(sw, { recTipShownCount: 0, recTipDismissed: false });
      const page = await context.newPage();
      await page.goto(server.testUrl());
      await page.evaluate(() => {
        document.documentElement.style.fontSize = '62.5%';
      });
      const tabId = await tabIdOf(sw, page);
      await startRecording(sw, page, tabId);
      await expect(page.getByTestId('bp-recbar-stop')).toHaveText('停止並打包');
      await expect(page.getByTestId('bp-recbar-tip')).toBeVisible();
      await shootBar(page, 'tip-zh_TW');

      await page.getByTestId('bp-recbar-tip').click();
      await page.click('#push');
      await page.waitForTimeout(1_100);
      await expect(page.getByTestId('bp-recbar-count')).toHaveText(/個事件$/);
      await shootBar(page, 'normal-zh_TW');

      await page.getByTestId('bp-recbar-discard').click();
      await expect(page.getByTestId('bp-recbar-confirm')).toContainText('放棄這次錄製？');
      await shootBar(page, 'confirm-zh_TW');
    } finally {
      await context.close();
      removeUserDataDir(userDataDir);
    }
  });
});

// ---------- T028 截圖（.claude/shots/t028/）：300 筆提示、首次提示（en）、被取代資訊條 ----------

const t028ShotsDir = process.env.BP_SHOTS_DIR ?? resolve(repoRoot, '.claude/shots/t028');

/** animations：被取代資訊條要用 'allow'——'disabled' 會把有限動畫快轉到結尾（opacity 0），拍不到 */
async function shootBar028(
  page: Page,
  name: string,
  animations: 'disabled' | 'allow' = 'disabled',
): Promise<void> {
  mkdirSync(t028ShotsDir, { recursive: true });
  const box = (await bar(page).boundingBox())!;
  const viewport = page.viewportSize()!;
  const pad = 32;
  const x = Math.max(0, box.x - pad);
  const y = Math.max(0, box.y - pad);
  await page.screenshot({
    path: resolve(t028ShotsDir, `${name}.png`),
    animations,
    clip: {
      x,
      y,
      width: Math.min(viewport.width - x, box.width + pad * 2),
      height: Math.min(viewport.height - y, box.height + pad * 2),
    },
  });
}

/**
 * 讓 ISOLATED world 讀 chrome.storage.local 變慢（CDP 進擴充功能的 isolated 執行環境改寫），
 * 用來穩定重現「停止並打包讀設定期間又來一次 Dashcam 擷取 → 這次打包被取代」
 */
async function slowIsolatedStorage(page: Page, delayMs: number): Promise<void> {
  const cdp = await page.context().newCDPSession(page);
  const contexts: Array<{ id: number; origin: string; auxData?: { type?: string } }> = [];
  cdp.on('Runtime.executionContextCreated', (event) => contexts.push(event.context));
  await cdp.send('Runtime.enable');
  const isolated = contexts.filter(
    (context) =>
      context.auxData?.type === 'isolated' && context.origin.startsWith('chrome-extension://'),
  );
  expect(isolated.length).toBeGreaterThan(0);
  for (const context of isolated) {
    await cdp.send('Runtime.evaluate', {
      contextId: context.id,
      expression: `(() => {
        const area = chrome.storage.local;
        const original = area.get.bind(area);
        area.get = (...args) => new Promise((resolve) => setTimeout(resolve, ${delayMs})).then(() => original(...args));
      })()`,
    });
  }
  await cdp.detach();
}

test.describe('T028：錄製條小修截圖', () => {
  test('en：首次提示「Got it」、300 筆提示（事件數灰色）', async ({ page, sw, server }) => {
    await setUi(sw, { recTipShownCount: 0, recTipDismissed: false });
    await page.goto(server.testUrl());
    const tabId = await tabIdOf(sw, page);
    await startRecording(sw, page, tabId);
    await expect(page.getByTestId('bp-recbar-tip')).toContainText(
      'Only actions from now on are recorded — reproduce the bug again.',
    );
    await expect(page.getByTestId('bp-recbar-tip-dismiss')).toHaveText('Got it');
    await expect(page.getByTestId('bp-recbar-tip').locator('svg')).toHaveCount(0);
    await shootBar028(page, 'tip-en');

    await page.getByTestId('bp-recbar-tip-dismiss').click();
    await expect(page.getByTestId('bp-recbar-tip')).toHaveCount(0);
    await page.evaluate(() => {
      const target = document.querySelector('h1')!;
      for (let i = 0; i < 160; i += 1) target.click();
    });
    await expect(page.getByTestId('bp-recbar-cap')).toBeVisible({ timeout: 5_000 });
    const countColor = await page
      .getByTestId('bp-recbar-count')
      .evaluate((element) => getComputedStyle(element).color);
    expect(countColor).toBe('rgb(71, 85, 105)'); // slate-600
    await shootBar028(page, 'cap-en');
  });

  test('en：停止並打包被較新的 Dashcam 擷取取代 → 中性資訊條，錄製繼續', async ({
    page,
    sw,
    server,
  }) => {
    await setUi(sw, TIP_SEEN);
    await page.goto(server.localUrl());
    await expect.poll(() => getBadge(sw, page)).toBe('•');
    const tabId = await tabIdOf(sw, page);
    await startRecording(sw, page, tabId);
    // 移到左上角，避免被右側抽屜蓋住
    await dragBarTo(page, 120, 60);
    await expect(bar(page)).toHaveAttribute('data-corner', 'tl');
    await page.waitForTimeout(300);

    await slowIsolatedStorage(page, 800);
    await page.getByTestId('bp-recbar-stop').click();
    await capture(sw, page);
    const strip = page.getByTestId('recbar-superseded');
    await expect(strip).toBeVisible({ timeout: 5_000 });
    await expect(strip).toHaveText(
      'Still recording. Press Stop & pack again to pack this recording.',
    );
    await expect(strip).toHaveAttribute('role', 'status');
    expect(await getRec(sw, tabId)).not.toBeNull();
    await expect(page.getByTestId('bp-recbar-stop')).toBeEnabled();
    await shootBar028(page, 'superseded-tl-en', 'allow');
  });
});


// ---------- T031：錄製條讓位抽屜（R010 #5；T029 量到重疊，本卡改成斷言；美術 R016） ----------

const shotsDir031 = process.env.BP_SHOTS_DIR_T031 ?? resolve(repoRoot, '.claude/shots/t031');

interface Box {
  x: number;
  y: number;
  width: number;
  height: number;
}

/** 兩個矩形的交集寬高（沒有交集為 0） */
function overlapOf(a: Box, b: Box): { overlapX: number; overlapY: number; area: number } {
  const overlapX = Math.max(0, Math.min(a.x + a.width, b.x + b.width) - Math.max(a.x, b.x));
  const overlapY = Math.max(0, Math.min(a.y + a.height, b.y + b.height) - Math.max(a.y, b.y));
  return { overlapX, overlapY, area: overlapX * overlapY };
}

/** 某點最上層的 bugpack 宿主（兩個宿主 z-index 相同，後掛載的在上） */
async function topmostHostAt(page: Page, box: Box): Promise<string | null> {
  const stack = await page.evaluate(
    ([x, y]) =>
      document
        .elementsFromPoint(x, y)
        .map((element) => element.tagName.toLowerCase())
        .filter((tag) => tag.startsWith('bugpack-')),
    [box.x + box.width / 2, box.y + box.height / 2] as const,
  );
  return stack[0] ?? null;
}

/** 量錄製條、抽屜、複製鈕、關閉鈕的位置與交集（寫進截圖旁的 JSON） */
async function measureAvoid(page: Page, sw: Worker) {
  const box = async (locator: Locator): Promise<Box> => {
    const value = (await locator.boundingBox()) as Box | null;
    if (!value) throw new Error('量不到元素位置');
    return value;
  };
  const rec = await box(bar(page));
  const drawer = await box(page.getByTestId('bp-state'));
  const copy = await box(page.getByTestId('bp-copy'));
  const close = await box(page.getByTestId('bp-close'));
  const mountOrder = await page.evaluate(() =>
    [...document.documentElement.children]
      .map((element) => element.tagName.toLowerCase())
      .filter((tag) => tag.startsWith('bugpack-')),
  );
  return {
    viewport: page.viewportSize()!,
    drawer,
    rec,
    copy,
    close,
    gapToDrawer: drawer.x - (rec.x + rec.width),
    overlapCopy: overlapOf(rec, copy),
    overlapClose: overlapOf(rec, close),
    topmostAtCopy: await topmostHostAt(page, copy),
    topmostAtClose: await topmostHostAt(page, close),
    dataCorner: await bar(page).getAttribute('data-corner'),
    persistedCorner: (await getUi(sw)).recBarCorner ?? null,
    mountOrder,
  };
}

type AvoidResult = Awaited<ReturnType<typeof measureAvoid>>;

test.describe('T031：錄製條讓位抽屜（不蓋住複製鈕與關閉鈕）', () => {
  test.beforeAll(() => {
    mkdirSync(shotsDir031, { recursive: true });
  });

  /** Dashcam 網域、先有一筆事件（抽屜是 ready 態、複製鈕啟用）；角落以 setUi 預設 */
  async function openLocal(
    page: Page,
    sw: Worker,
    server: { localUrl(): string },
    corner: 'br' | 'tr',
    viewport = { width: 1280, height: 720 },
  ) {
    await setUi(sw, { ...TIP_SEEN, recBarCorner: corner });
    await page.setViewportSize(viewport);
    await page.goto(server.localUrl());
    await expect.poll(() => getBadge(sw, page)).toBe('•');
    await trigger(page, 'boom', 'boom1');
    return tabIdOf(sw, page);
  }

  async function waitDrawerSettled(page: Page): Promise<void> {
    await expect(page.getByTestId('bp-copy')).toBeEnabled();
    await page.waitForFunction(() => {
      const aside = document
        .querySelector('bugpack-root')
        ?.shadowRoot?.querySelector('[data-testid="bp-state"]');
      return !!aside && aside.getAnimations().every((a) => a.playState === 'finished');
    });
  }

  /**
   * 等錄製條讓位／歸位的 180ms 過渡結束（layout effect 內 getBoundingClientRect() 強制排版後設終點，
   * SNAP_MS 之後沒有 .bp-recbar-snap、沒有進行中的動畫）
   */
  async function waitBarSettled(page: Page): Promise<void> {
    await page.waitForTimeout(300);
    await page.waitForFunction(() => {
      const el = document
        .querySelector('bugpack-recbar')
        ?.shadowRoot?.querySelector('[data-testid="bp-recbar"]');
      return (
        !!el &&
        !el.classList.contains('bp-recbar-snap') &&
        el.getAnimations().every((a) => a.playState === 'finished')
      );
    });
  }

  async function saveResult(page: Page, name: string, result: AvoidResult): Promise<void> {
    writeFileSync(resolve(shotsDir031, `${name}.json`), `${JSON.stringify(result, null, 2)}\n`);
    // 不裁切：整張視窗才看得出抽屜陰影、間距與遮擋關係
    await page.screenshot({ path: resolve(shotsDir031, `${name}.png`), animations: 'disabled' });
  }

  /** 讓位後的共同斷言：與複製鈕、關閉鈕都不重疊；複製鈕中心最上層是抽屜；角落與儲存值不變 */
  function expectAvoided(result: AvoidResult, corner: 'br' | 'tr'): void {
    expect(result.overlapCopy.overlapX * result.overlapCopy.overlapY).toBe(0);
    expect(result.overlapClose.overlapX * result.overlapClose.overlapY).toBe(0);
    expect(result.topmostAtCopy).toBe('bugpack-root');
    expect(result.topmostAtClose).toBe('bugpack-root');
    // 錄製條整條在抽屜左側、沒有被推出左邊界
    expect(result.rec.x + result.rec.width).toBeLessThanOrEqual(result.drawer.x);
    expect(result.rec.x).toBeGreaterThanOrEqual(0);
    expect(result.dataCorner).toBe(corner);
    expect(result.persistedCorner).toBe(corner);
  }

  test('1280×720 br，先錄再開抽屜：讓位到抽屜左邊 24px，不蓋複製鈕；抽屜寬 420', async ({
    page,
    sw,
    server,
  }) => {
    const tabId = await openLocal(page, sw, server, 'br');
    await startRecording(sw, page, tabId);
    await expect(bar(page)).toHaveAttribute('data-corner', 'br');
    await capture(sw, page);
    await waitDrawerSettled(page);
    await waitBarSettled(page);

    const result = await measureAvoid(page, sw);
    expect(result.mountOrder).toEqual(['bugpack-recbar', 'bugpack-root']);
    // 守住 RecBar.tsx 的 DRAWER_WIDTH_PX 與 Drawer.tsx 的 w-[420px] 一致
    expect(result.drawer.width).toBe(420);
    expectAvoided(result, 'br');
    expect(Math.round(result.rec.x)).toBe(476);
    expect(Math.round(result.gapToDrawer)).toBe(24);
    // 垂直位置不變（bottom 16）
    expect(Math.round(result.rec.y + result.rec.height)).toBe(720 - 16);
    await saveResult(page, 'br-1280-after-rec-en', result);
    expect(await getRec(sw, tabId)).not.toBeNull();
  });

  test('1280×720 br，先開抽屜再錄：錄製條一出現就在讓位位置，不蓋複製鈕', async ({
    page,
    sw,
    server,
  }) => {
    const tabId = await openLocal(page, sw, server, 'br');
    await capture(sw, page);
    await waitDrawerSettled(page);
    await startRecording(sw, page, tabId);
    await expect(bar(page)).toHaveAttribute('data-corner', 'br');
    // 首次掛載不播動畫：一出現就沒有 .bp-recbar-snap，位置已在抽屜左邊
    const first = (await bar(page).boundingBox())!;
    expect(Math.round(first.x)).toBe(476);
    await waitBarSettled(page);

    const result = await measureAvoid(page, sw);
    expect(result.mountOrder).toEqual(['bugpack-root', 'bugpack-recbar']);
    expectAvoided(result, 'br');
    expect(Math.round(result.rec.x)).toBe(476);
    await saveResult(page, 'br-1280-after-drawer-en', result);
  });

  test('1280×720 tr＋抽屜開著：水平讓位（不往下移），不蓋關閉鈕', async ({
    page,
    sw,
    server,
  }) => {
    const tabId = await openLocal(page, sw, server, 'tr');
    await startRecording(sw, page, tabId);
    await expect(bar(page)).toHaveAttribute('data-corner', 'tr');
    await capture(sw, page);
    await waitDrawerSettled(page);
    await waitBarSettled(page);

    const result = await measureAvoid(page, sw);
    expectAvoided(result, 'tr');
    expect(Math.round(result.rec.x)).toBe(476);
    expect(Math.round(result.rec.y)).toBe(16);
    await saveResult(page, 'tr-1280-en', result);
  });

  test('800×600 br＋抽屜開著：放不下就改貼左側 16px，不蓋複製鈕與關閉鈕', async ({
    page,
    sw,
    server,
  }) => {
    const tabId = await openLocal(page, sw, server, 'br', { width: 800, height: 600 });
    await startRecording(sw, page, tabId);
    await capture(sw, page);
    await waitDrawerSettled(page);
    await waitBarSettled(page);

    const result = await measureAvoid(page, sw);
    expectAvoided(result, 'br');
    expect(Math.round(result.rec.x)).toBe(16);
    expect(Math.round(result.rec.x + result.rec.width)).toBe(376);
    expect(Math.round(result.drawer.x)).toBe(380);
    expect(Math.round(result.gapToDrawer)).toBe(4);
    await saveResult(page, 'br-800-en', result);
  });

  test('關閉抽屜後錄製條回右下角（right 16），data-corner 與 ui.recBarCorner 仍為 br', async ({
    page,
    sw,
    server,
  }) => {
    const tabId = await openLocal(page, sw, server, 'br');
    await startRecording(sw, page, tabId);
    await capture(sw, page);
    await waitDrawerSettled(page);
    await waitBarSettled(page);
    expect(Math.round((await bar(page).boundingBox())!.x)).toBe(476);

    await page.getByTestId('bp-close').click();
    await expect(page.locator('bugpack-root')).toHaveCount(0);
    await waitBarSettled(page);
    const rec = (await bar(page).boundingBox())!;
    expect(Math.abs(rec.x + rec.width - (1280 - 16))).toBeLessThanOrEqual(1);
    expect(Math.abs(rec.y + rec.height - (720 - 16))).toBeLessThanOrEqual(1);
    await expect(bar(page)).toHaveAttribute('data-corner', 'br');
    expect((await getUi(sw)).recBarCorner).toBe('br');
    writeFileSync(
      resolve(shotsDir031, 'br-1280-closed-en.json'),
      `${JSON.stringify(
        {
          viewport: page.viewportSize(),
          rec,
          drawerCount: await page.locator('bugpack-root').count(),
          dataCorner: await bar(page).getAttribute('data-corner'),
          persistedCorner: (await getUi(sw)).recBarCorner ?? null,
        },
        null,
        2,
      )}\n`,
    );
    await page.screenshot({
      path: resolve(shotsDir031, 'br-1280-closed-en.png'),
      animations: 'disabled',
    });
    expect(await getRec(sw, tabId)).not.toBeNull();
  });
});

// ---------- T047 截圖（.claude/shots/t047/）：停止鈕 title、確認列靜態紅點、14px 警示圖示 ----------

const shotsDir047 = process.env.BP_SHOTS_DIR_T047 ?? resolve(repoRoot, '.claude/shots/t047');

/** 錄製條周圍（含陰影）的裁切範圍；取整數，1x 與 2x 圖的像素尺寸才能精確成 2 倍 */
async function barClip047(page: Page): Promise<{ x: number; y: number; width: number; height: number }> {
  const box = (await bar(page).boundingBox())!;
  const viewport = page.viewportSize()!;
  const pad = 32;
  const x = Math.max(0, Math.floor(box.x - pad));
  const y = Math.max(0, Math.floor(box.y - pad));
  return {
    x,
    y,
    width: Math.min(viewport.width - x, Math.ceil(box.width + pad * 2)),
    height: Math.min(viewport.height - y, Math.ceil(box.height + pad * 2)),
  };
}

/** 拍錄製條周圍（含陰影），存到 t047 目錄 */
async function shootBar047(page: Page, name: string): Promise<void> {
  mkdirSync(shotsDir047, { recursive: true });
  await page.screenshot({
    path: resolve(shotsDir047, `${name}.png`),
    animations: 'disabled',
    clip: await barClip047(page),
  });
}

/** PNG 的 IHDR 寬高（位移 16、20，big-endian） */
function pngSize(buffer: Buffer): { width: number; height: number } {
  return { width: buffer.readUInt32BE(16), height: buffer.readUInt32BE(20) };
}

/** SW 端查實際的手動錄製快捷鍵（未設定為空字串） */
function manualShortcutOf(sw: Worker): Promise<string> {
  return sw.evaluate(
    async () =>
      (await chrome.commands.getAll()).find((command) => command.name === 'toggle-manual-rec')
        ?.shortcut ?? '',
  );
}

/** 進確認列後檢查靜態紅點：不閃、與主列紅點同一個 x（切換不跳動） */
async function expectStaticConfirmDot(page: Page): Promise<void> {
  const mainDot = (await page.locator('bugpack-recbar .bp-rec-dot').boundingBox())!;
  await page.getByTestId('bp-recbar-discard').click();
  const dot = page.getByTestId('bp-recbar-confirm-dot');
  await expect(dot).toBeVisible();
  expect(await dot.getAttribute('class')).not.toContain('bp-rec-dot');
  expect(await dot.evaluate((element) => getComputedStyle(element).animationName)).toBe('none');
  const box = (await dot.boundingBox())!;
  expect(Math.abs(box.x - mainDot.x)).toBeLessThanOrEqual(0.5);
  expect(Math.abs(box.y - mainDot.y)).toBeLessThanOrEqual(0.5);
  expect(Math.round(box.width)).toBe(8);
  expect(Math.round(box.height)).toBe(8);
}

/** 確認列單行：高度同主列、沒有橫向溢出、兩顆按鈕都在錄製條內 */
async function expectConfirmSingleRow(page: Page): Promise<void> {
  const barBox = (await bar(page).boundingBox())!;
  const row = (await page.getByTestId('bp-recbar-confirm').boundingBox())!;
  expect(Math.round(row.height)).toBe(44);
  expect(await bar(page).evaluate((el) => el.scrollWidth - el.clientWidth)).toBe(0);
  const question = (await page
    .getByTestId('bp-recbar-confirm-dot')
    .locator('xpath=following-sibling::span')
    .boundingBox())!;
  const discard = (await page.getByTestId('bp-recbar-confirm-discard').boundingBox())!;
  const keep = (await page.getByTestId('bp-recbar-confirm-continue').boundingBox())!;
  expect(discard.x - (question.x + question.width)).toBeGreaterThanOrEqual(6);
  expect(keep.x + keep.width).toBeLessThanOrEqual(barBox.x + barBox.width - 8 + 0.5);
  expect(Math.round(discard.height)).toBe(32);
  expect(Math.round(keep.height)).toBe(32);
}

test.describe('T047：停止鈕 title、確認列靜態紅點、14px 警示圖示', () => {
  test('en：停止鈕 title 帶實際快捷鍵；確認列靜態紅點（寬版、400px）；300 筆提示條 14px 圖示 1x／2x', async ({
    page,
    sw,
    server,
  }) => {
    await setUi(sw, TIP_SEEN);
    await page.setViewportSize({ width: 1280, height: 720 });
    await page.goto(server.testUrl());
    const tabId = await tabIdOf(sw, page);
    await startRecording(sw, page, tabId);

    const shortcut = await manualShortcutOf(sw);
    const stop = page.getByTestId('bp-recbar-stop');
    await expect(stop).toHaveAttribute(
      'title',
      shortcut ? `Stop & pack (${shortcut})` : 'Stop & pack',
    );
    await expect(stop).toHaveText('Stop & pack');
    mkdirSync(shotsDir047, { recursive: true });
    writeFileSync(
      resolve(shotsDir047, 'stop-title-en.json'),
      `${JSON.stringify({ shortcut, title: await stop.getAttribute('title') }, null, 2)}\n`,
    );

    await expectStaticConfirmDot(page);
    await expectConfirmSingleRow(page);
    await page.mouse.move(10, 10);
    await shootBar047(page, 'confirm-en');

    // 400px 窄視窗：錄製條 360 寬，邊距改 8px（右緣 392）後確認列仍單行；等邊距套用完才量，避免量到舊位置
    await page.setViewportSize({ width: 400, height: 640 });
    await expect
      .poll(async () => {
        const box = await bar(page).boundingBox();
        return box ? [Math.round(box.x + box.width), Math.round(box.width)] : null;
      })
      .toEqual([392, 360]);
    await expectConfirmSingleRow(page);
    await shootBar047(page, 'confirm-400-en');
    await page.getByTestId('bp-recbar-confirm-continue').click();
    await expect(page.getByTestId('bp-recbar-confirm')).toHaveCount(0);

    // 300 筆提示條（14px IconAlert）：1x 與 2x
    await page.setViewportSize({ width: 1280, height: 720 });
    await page.evaluate(() => {
      const target = document.querySelector('h1')!;
      for (let i = 0; i < 160; i += 1) target.click();
    });
    const cap = page.getByTestId('bp-recbar-cap');
    await expect(cap).toBeVisible({ timeout: 5_000 });
    const icon = cap.locator('svg');
    await expect(icon).toHaveAttribute('viewBox', '0 0 14 14');
    await expect(icon).toHaveAttribute('stroke-width', '1.3');
    await page.mouse.move(10, 10);
    await shootBar047(page, 'cap-icon14-1x-en');

    const cdp = await page.context().newCDPSession(page);
    try {
      await cdp.send('Emulation.setDeviceMetricsOverride', {
        width: 1280,
        height: 720,
        deviceScaleFactor: 2,
        mobile: false,
      });
      await expect.poll(() => page.evaluate(() => window.devicePixelRatio)).toBe(2);
      // Playwright 的 page.screenshot 在 CDP 覆寫 DSF 後仍輸出 1x：改用 CDP 直接截（clip scale 1 × DSF 2 ＝ 2x 像素）
      const shot = (await cdp.send('Page.captureScreenshot', {
        format: 'png',
        clip: { ...(await barClip047(page)), scale: 1 },
      })) as { data: string };
      const png2x = Buffer.from(shot.data, 'base64');
      writeFileSync(resolve(shotsDir047, 'cap-icon14-2x-en.png'), png2x);
      const size1x = pngSize(readFileSync(resolve(shotsDir047, 'cap-icon14-1x-en.png')));
      expect(pngSize(png2x)).toEqual({ width: size1x.width * 2, height: size1x.height * 2 });
    } finally {
      await cdp.send('Emulation.clearDeviceMetricsOverride');
      await cdp.detach();
    }
  });

  test('zh_TW：停止鈕 title 用全形括號；確認列靜態紅點', async ({ server }) => {
    const userDataDir = createUserDataDir();
    const context = await launchWithExtension(userDataDir, 'zh-TW');
    try {
      const sw = await getServiceWorker(context);
      await waitForInstall(sw);
      await setUi(sw, TIP_SEEN);
      const page = await context.newPage();
      await page.setViewportSize({ width: 1280, height: 720 });
      await page.goto(server.testUrl());
      const tabId = await tabIdOf(sw, page);
      await startRecording(sw, page, tabId);

      const shortcut = await manualShortcutOf(sw);
      const stop = page.getByTestId('bp-recbar-stop');
      await expect(stop).toHaveAttribute(
        'title',
        shortcut ? `停止並打包（${shortcut}）` : '停止並打包',
      );
      await expect(stop).toHaveText('停止並打包');

      await expectStaticConfirmDot(page);
      await expectConfirmSingleRow(page);
      await expect(page.getByTestId('bp-recbar-confirm')).toContainText('放棄這次錄製？');
      await page.mouse.move(10, 10);
      await shootBar047(page, 'confirm-zh_TW');
    } finally {
      await context.close();
      removeUserDataDir(userDataDir);
    }
  });
});
