// Dashcam 擷取 E2E（T005）：真的擴充功能（dist-e2e/）＋本機測試伺服器
// 流程：localhost 頁觸發錯誤 → 經 SW 鉤子擷取（等同 Ctrl+Shift+Y）→ 抽屜 → 全文 → 複製
import type { Page, Worker } from '@playwright/test';
import {
  capture,
  createUserDataDir,
  expect,
  getBadge,
  getServiceWorker,
  launchWithExtension,
  reinjectOpenTabs,
  removeUserDataDir,
  test,
  waitForInstall,
} from './fixtures.ts';
import { KNOWN_TAG_PATTERN } from '../../src/core/redactionRules.ts';
import {
  LEGACY_ERR_MESSAGE,
  LOGIN_ACCESS_TOKEN,
  LOGIN_EMAIL,
  SECRET_TOKEN,
  startTestServer,
} from './server.ts';

const LATE_INJECTION_NOTE = 'Capture started after the page had loaded';

/** 點測試頁的按鈕，等它的處理函式跑完（body[data-done]） */
async function trigger(page: Page, buttonId: string, doneName: string = buttonId): Promise<void> {
  await page.click(`#${buttonId}`);
  await expect(page.locator('body')).toHaveAttribute('data-done', doneName);
}

function readFullText(page: Page): Promise<string> {
  return page.getByTestId('bp-pre').evaluate((pre) => pre.textContent ?? '');
}

/**
 * 擷取並切到全文，回傳全文。
 * 網路事件要等背景把 body 讀完才送出，所以用「重新擷取」輪詢到全文含 waitFor 為止
 * （抽屜開著時再擷取一次會換成最新事件，等同使用者再按一次快捷鍵）。
 */
async function captureFullText(sw: Worker, page: Page, waitFor: string): Promise<string> {
  await capture(sw, page);
  await page.getByTestId('bp-fulltext').click();
  await expect(page.getByTestId('bp-pre')).toBeVisible();
  await expect(async () => {
    await capture(sw, page);
    expect(await readFullText(page)).toContain(waitFor);
  }).toPass({ timeout: 10_000 });
  return readFullText(page);
}

/** 全文中 Click 事件的行數 */
function countClicks(text: string): number {
  return text.split('\n').filter((line) => line.includes('**Click**')).length;
}

test.describe('localhost（白名單）', () => {
  test('擷取前徽章為綠點', async ({ page, sw, server }) => {
    await page.goto(server.localUrl());
    await expect.poll(() => getBadge(sw, page)).toBe('•');
  });

  test('500 API 與 console.error：全文依序含點擊、API FAIL (500、console 訊息', async ({
    page,
    sw,
    server,
  }) => {
    await page.goto(server.localUrl());
    await trigger(page, 'boom', 'boom1');
    const text = await captureFullText(sw, page, 'API FAIL (500');

    const clickAt = text.indexOf('**Click**');
    const apiAt = text.indexOf('API FAIL (500');
    const consoleAt = text.indexOf('E2E console boom #1');
    expect(text.slice(clickAt, text.indexOf('\n', clickAt))).toContain('Trigger error');
    expect(clickAt).toBeGreaterThan(-1);
    expect(apiAt).toBeGreaterThan(clickAt);
    expect(consoleAt).toBeGreaterThan(apiAt);
    expect(text).toContain('/api/fail?n=1');
    expect(text).toContain('E2E server exploded');
    // 一開始就注入的分頁不是晚注入
    expect(text).not.toContain(LATE_INJECTION_NOTE);
  });

  test('GraphQL 200 錯誤：全文含 API FAIL (200, GraphQL errors)', async ({ page, sw, server }) => {
    await page.goto(server.localUrl());
    await trigger(page, 'gql');
    const text = await captureFullText(sw, page, 'API FAIL (200, GraphQL errors)');
    expect(text).toContain('/api/graphql');
    expect(text).toContain('E2E field me failed');
  });

  test('pushState 導航會記成 Navigation', async ({ page, sw, server }) => {
    await page.goto(server.localUrl());
    await trigger(page, 'push');
    const text = await captureFullText(sw, page, '**Navigation**');
    expect(text).toContain('/pushed/route');
  });

  test('帶機密的請求：有擷取到，Authorization header 不輸出', async ({ page, sw, server }) => {
    await page.goto(server.localUrl());
    await trigger(page, 'auth');
    const text = await captureFullText(sw, page, '/api/secret');
    expect(text).toContain('API FAIL (500');
    expect(text).not.toContain('Authorization');
    expect(text).not.toContain(`Bearer ${SECRET_TOKEN}`);
  });

  // T009 起 pipeline 接上遮蔽引擎（T007）
  test('回應 body 的 "token":"abc.def.ghi" 會被遮蔽', async ({
    page,
    sw,
    server,
  }) => {
    await page.goto(server.localUrl());
    await trigger(page, 'auth');
    const text = await captureFullText(sw, page, '/api/secret');
    const resLine = text.split('\n').find((line) => line.includes('- Res:')) ?? '';
    expect(resLine).toContain('denied');
    expect(resLine).not.toContain(SECRET_TOKEN);
  });

  test('URL query 的 ?token=abc.def.ghi 會被遮蔽', async ({
    page,
    sw,
    server,
  }) => {
    await page.goto(server.localUrl());
    await trigger(page, 'auth');
    const text = await captureFullText(sw, page, '/api/secret');
    // T059：API Calls 表的 URL 不含 query，改找 Timeline 的那一行（含 **API 標籤）
    const apiLine =
      text.split('\n').find((line) => line.includes('/api/secret') && line.includes('**API ')) ??
      '';
    expect(apiLine).toContain('token=');
    expect(apiLine).not.toContain(SECRET_TOKEN);
  });

  test('網頁自己的 message 監聽只收到 ready／hello，沒有任何事件內容', async ({
    page,
    sw,
    server,
  }) => {
    await page.goto(server.localUrl());
    await trigger(page, 'boom', 'boom1');
    // 補注入會讓新的 ISOLATED 再握手一次：保證網頁的監聽至少收到一則 hello（確認監聽有在運作）
    await reinjectOpenTabs(sw);
    await trigger(page, 'boom', 'boom2');
    const text = await captureFullText(sw, page, 'E2E console boom #2');
    expect(text).toContain('API FAIL (500');

    const messages = await page.evaluate(
      () => (window as unknown as { __messages: unknown[] }).__messages,
    );
    expect(messages.length).toBeGreaterThan(0);
    expect(messages).toContainEqual({ ns: '__bugpack__', type: 'hello' });
    for (const message of messages) {
      expect([
        { ns: '__bugpack__', type: 'ready' },
        { ns: '__bugpack__', type: 'hello' },
      ]).toContainEqual(message);
    }
    expect(JSON.stringify(messages)).not.toContain('boom');
  });

  test('晚注入：全文含第二次錯誤與 lateInjection 說明行，不含第一次錯誤', async ({
    page,
    sw,
    server,
  }) => {
    await page.goto(server.localUrl());
    await trigger(page, 'boom', 'boom1');
    await reinjectOpenTabs(sw);
    await trigger(page, 'boom', 'boom2');

    const text = await captureFullText(sw, page, '/api/fail?n=2');
    expect(text).toContain('E2E console boom #2');
    expect(text).toContain(LATE_INJECTION_NOTE);
    expect(text).not.toContain('E2E console boom #1');
    expect(text).not.toContain('/api/fail?n=1');
    // 舊的一份 ISOLATED 已收攤：只有一個抽屜、第二次點擊只記一次
    await expect(page.locator('bugpack-root')).toHaveCount(1);
    expect(countClicks(text)).toBe(1);
  });

  test('按 bp-copy 後剪貼簿內容等於全文', async ({ page, sw, server, context }) => {
    await context.grantPermissions(['clipboard-read', 'clipboard-write'], {
      origin: new URL(server.localUrl()).origin,
    });
    await page.goto(server.localUrl());
    await page.bringToFront();
    await trigger(page, 'boom', 'boom1');
    await captureFullText(sw, page, 'API FAIL (500');
    const text = await readFullText(page);

    await page.getByTestId('bp-copy').click();
    // Windows 的系統剪貼簿會把換行存成 CRLF，比對前只正規化換行，其餘必須逐字相同
    await expect
      .poll(async () =>
        (await page.evaluate(() => navigator.clipboard.readText())).replaceAll('\r\n', '\n'),
      )
      .toBe(text);
    expect(text).toContain('E2E console boom #1');
  });

  test('抽屜內的操作不被記錄；備註不被蓋掉並寫進全文；鍵盤不漏給網頁；Esc 關閉', async ({
    page,
    sw,
    server,
  }) => {
    await page.goto(server.localUrl());
    // 輸入後立刻擷取：合併中的輸入（1 秒內）也要出現（擷取前 flush）
    await trigger(page, 'boom', 'boom1');
    await page.locator('#nickname').click();
    await page.locator('#nickname').pressSequentially('Ada');
    await capture(sw, page);
    await page.getByTestId('bp-fulltext').click();
    const first = await readFullText(page);
    expect(first).toContain('**Input**');
    expect(first).toContain('Ada');
    expect(countClicks(first)).toBe(2);

    // 在抽屜裡點來點去、打備註
    await page.getByTestId('bp-back').click();
    const keysBefore = await page.evaluate(
      () => (window as unknown as { __keys: string[] }).__keys.length,
    );
    const note = page.getByTestId('bp-note');
    await note.click();
    await note.pressSequentially('page goes blank');
    await expect(note).toHaveValue('page goes blank');
    // 宿主頁在 window capture 階段的 keydown 監聽收不到抽屜裡的打字
    const keysAfter = await page.evaluate(
      () => (window as unknown as { __keys: string[] }).__keys.length,
    );
    expect(keysAfter).toBe(keysBefore);

    // 不重新擷取：打完備註直接看全文，備註已寫進去；回來後備註欄的字還在
    await page.getByTestId('bp-fulltext').click();
    expect(await readFullText(page)).toContain('**User Note**: page goes blank');
    await page.getByTestId('bp-back').click();
    await expect(note).toHaveValue('page goes blank');

    // 再擷取一次（抽屜開著）：備註還在、全文含備註、抽屜內的點擊與輸入都沒被記錄
    await capture(sw, page);
    await expect(note).toHaveValue('page goes blank');
    await page.getByTestId('bp-fulltext').click();
    const second = await readFullText(page);
    expect(second).toContain('**User Note**: page goes blank');
    expect(countClicks(second)).toBe(2);
    expect(second).not.toContain('bp-');
    // 所有 Input 都來自宿主頁的 #nickname，備註欄的打字沒有被記成 Input
    const inputLines = second.split('\n').filter((line) => line.includes('**Input**'));
    expect(inputLines.length).toBeGreaterThan(0);
    for (const line of inputLines) expect(line).toContain('input#nickname');
    expect(inputLines.join('\n')).not.toContain('page goes blank');

    // Esc 由 keyGuard 轉交關閉（焦點要在抽屜內；切換全文／返回後焦點會掉回宿主頁，已回報技術長）
    await page.getByTestId('bp-back').click();
    await page.getByTestId('bp-note').click();
    await page.keyboard.press('Escape');
    await expect(page.locator('bugpack-root')).toHaveCount(0);
  });
});

// ── T009：設定、遮蔽導覽、Prompt 記憶、焦點 ──

/** 直接寫 chrome.storage.local 的 settings（其餘欄位由 migrateSettings 補預設） */
async function setStoredSettings(sw: Worker, patch: Record<string, unknown>): Promise<void> {
  await sw.evaluate(async (p) => {
    const stored = (await chrome.storage.local.get('settings')).settings ?? {};
    await chrome.storage.local.set({ settings: { ...stored, ...p } });
  }, patch);
}

function getStoredPreset(sw: Worker): Promise<unknown> {
  return sw.evaluate(async () => {
    const settings = (await chrome.storage.local.get('settings')).settings as
      | { defaultPromptPreset?: unknown }
      | undefined;
    return settings?.defaultPromptPreset;
  });
}

/** 抽屜 shadow root 內目前焦點元素的 data-testid */
function activeTestId(page: Page): Promise<string | null> {
  return page.evaluate(
    () =>
      (document.querySelector('bugpack-root')?.shadowRoot?.activeElement as HTMLElement | null)
        ?.dataset.testid ?? null,
  );
}

function hostKeyCount(page: Page): Promise<number> {
  return page.evaluate(() => (window as unknown as { __keys: string[] }).__keys.length);
}

/** `### API Calls` 表的資料列（不含表頭與分隔列） */
function apiTableRows(text: string): string[] {
  const lines = text.split('\n');
  const start = lines.indexOf('### API Calls');
  if (start === -1) return [];
  const rows: string[] = [];
  for (const line of lines.slice(start + 3)) {
    if (!line.startsWith('|')) break;
    rows.push(line);
  }
  return rows;
}

/** 重新擷取直到全文同時含所有字串（網路事件要等背景讀完 body 才送出） */
async function captureUntilAll(sw: Worker, page: Page, needles: string[]): Promise<string> {
  await capture(sw, page);
  await page.getByTestId('bp-fulltext').click();
  await expect(page.getByTestId('bp-pre')).toBeVisible();
  await expect(async () => {
    await capture(sw, page);
    const text = await readFullText(page);
    for (const needle of needles) expect(text).toContain(needle);
  }).toPass({ timeout: 10_000 });
  return readFullText(page);
}

test.describe('T060：登入 200 業務錯誤（老闆回報情境）', () => {
  test('T060 登入全程 HTTP 200：疑似業務錯誤標示、API Calls 三列、Email 與 access_token 被遮', async ({
    page,
    sw,
    server,
  }) => {
    await page.goto(server.localUrl());
    await trigger(page, 'login');
    const text = await captureUntilAll(sw, page, [
      '**API OK (200, suspected business error)**',
      '/api/login2',
      '/api/profile',
    ]);

    expect(text).toContain('**API OK (200, suspected business error)**');
    expect(text).toContain('- **Suspected business errors**: 1');
    expect(text).toContain('### API Calls');
    const rows = apiTableRows(text);
    for (const path of ['/api/profile', '/api/login', '/api/login2']) {
      expect(
        rows.filter((r) => r.includes(`| \`${path}\` |`)),
        path,
      ).toHaveLength(1);
    }
    // 疑似那一列的 Note 帶 code 1001
    const loginRow = rows.find((r) => r.includes('| `/api/login` |')) ?? '';
    expect(loginRow).toContain('suspected business error, code `1001`');
    // 整段沒有任何 HTTP 失敗
    expect(text).not.toContain('API FAIL');
    // 遮蔽：Email（businessMessage、requestBody）與 access_token 都不外洩
    expect(text).not.toContain(LOGIN_EMAIL);
    expect(text).not.toContain(LOGIN_ACCESS_TOKEN);
    expect(text).toContain('[REDACTED_');
    expect(text).toContain('[REDACTED_EMAIL]');
    expect(text).toContain('"access_token":"[REDACTED_');
  });

  test('T060 頂層 err 欄位（{"err":1,"errmsg":…}）也標成疑似業務錯誤', async ({ page, sw, server }) => {
    await page.goto(server.localUrl());
    await trigger(page, 'legacy-login');
    const text = await captureUntilAll(sw, page, ['**API OK (200, suspected business error)**']);
    expect(text).toContain('- **Suspected business errors**: 1');
    expect(text).toContain(`- Business: message \`${LEGACY_ERR_MESSAGE}\``);
    const row = apiTableRows(text).find((r) => r.includes('| `/api/legacy-login` |')) ?? '';
    expect(row).toContain(`suspected business error, message \`${LEGACY_ERR_MESSAGE}\``);
    expect(text).not.toContain('API FAIL');
  });
});

test.describe('T009：設定與全文導覽', () => {
  test('customBlacklist 與 maxBodyChars 生效：全文不含 ProjectFalcon、含 [REDACTED_CUSTOM]，body ≤ 2048 字', async ({
    page,
    sw,
    server,
  }) => {
    await setStoredSettings(sw, { customBlacklist: ['ProjectFalcon'], maxBodyChars: 2048 });
    await page.goto(server.localUrl());
    await page.evaluate(async () => {
      try {
        await fetch('/api/fail?n=ProjectFalcon', {
          method: 'POST',
          body: 'ProjectFalcon payload ' + 'x'.repeat(5000),
        });
      } catch {
        // 測試頁的 500 不影響
      }
      console.error('ProjectFalcon crashed');
    });
    const text = await captureFullText(sw, page, '(body truncated)');
    expect(text).toContain('E2E server exploded');
    expect(text).not.toContain('ProjectFalcon');
    expect(text).toContain('[REDACTED_CUSTOM]');
    const reqLine = text.split('\n').find((line) => line.includes('- Req: ')) ?? '';
    const body = reqLine.slice(reqLine.indexOf('`') + 1, reqLine.lastIndexOf('`'));
    expect(body.startsWith('[REDACTED_CUSTOM] payload x')).toBe(true);
    expect(body.length).toBeLessThanOrEqual(2048);
    // 確實有截斷（原始 body 超過 2048）
    expect(body.length).toBeGreaterThan(2000);
  });

  test('全文 ≥ 2 處遮蔽：下一處兩次為 2 / N、該處在 <pre> 可視範圍；摘要數字＝N', async ({
    page,
    sw,
    server,
  }) => {
    await page.goto(server.localUrl());
    await trigger(page, 'auth');
    await captureFullText(sw, page, '/api/secret');
    const nav = page.getByTestId('bp-nav');
    const total = Number(await nav.getAttribute('data-total'));
    expect(total).toBeGreaterThanOrEqual(2);
    await expect(page.getByTestId('bp-nav-count')).toHaveText(`– / ${total}`);

    await page.getByTestId('bp-nav-next').click();
    await page.getByTestId('bp-nav-next').click();
    await expect(page.getByTestId('bp-nav-count')).toHaveText(`2 / ${total}`);
    await expect
      .poll(() =>
        page.getByTestId('bp-pre').evaluate((pre) => {
          const active = pre.querySelector('[data-active="true"]');
          if (!active) return false;
          const a = active.getBoundingClientRect();
          const p = pre.getBoundingClientRect();
          return a.top >= p.top && a.bottom <= p.bottom;
        }),
      )
      .toBe(true);
    // 全文中的標籤數＝導覽總數＝Markdown 的 Redacted N items
    const text = await readFullText(page);
    // 口徑同 countRedactionTags：只數已知種類
    expect([...text.matchAll(KNOWN_TAG_PATTERN)].length).toBe(total);
    expect(text).toContain(`Redacted ${total} items`);

    await page.getByTestId('bp-back').click();
    await expect(page.getByTestId('bp-redaction')).toContainText(`Auto-redacted: ${total} redactions`);
  });

  test('改選 backend → 關閉 → 再擷取，預設為 backend', async ({ page, sw, server }) => {
    await page.goto(server.localUrl());
    await trigger(page, 'boom', 'boom1');
    await capture(sw, page);
    await expect(page.getByTestId('bp-preset')).toHaveValue('generic');
    await page.getByTestId('bp-preset').selectOption('backend');
    await expect.poll(() => getStoredPreset(sw)).toBe('backend');
    await page.getByTestId('bp-close').click();
    await expect(page.locator('bugpack-root')).toHaveCount(0);

    await capture(sw, page);
    await expect(page.getByTestId('bp-preset')).toHaveValue('backend');
    await page.getByTestId('bp-fulltext').click();
    expect((await readFullText(page)).startsWith('You are a senior backend engineer.')).toBe(true);
  });

  test('焦點：點 View full text → Back 取得焦點，Esc 直接關閉且宿主頁沒收到；點 Back → 焦點回 View full text', async ({
    page,
    sw,
    server,
  }) => {
    await page.goto(server.localUrl());
    await trigger(page, 'boom', 'boom1');

    await capture(sw, page);
    await page.getByTestId('bp-fulltext').click();
    await expect.poll(() => activeTestId(page)).toBe('bp-back');
    await page.getByTestId('bp-back').click();
    await expect.poll(() => activeTestId(page)).toBe('bp-fulltext');

    await page.getByTestId('bp-fulltext').click();
    await expect.poll(() => activeTestId(page)).toBe('bp-back');
    const keysBefore = await hostKeyCount(page);
    await page.keyboard.press('Escape');
    await expect(page.locator('bugpack-root')).toHaveCount(0);
    // 宿主頁 window capture 階段的 keydown 監聽沒收到這次 Esc
    expect(await hostKeyCount(page)).toBe(keysBefore);
  });
});

test.describe('非白名單網域（app.test）', () => {
  test('擷取後頁面沒有 <bugpack-root>，徽章顯示「!」約 3 秒後清除', async ({
    page,
    sw,
    server,
  }) => {
    await page.goto(server.testUrl());
    await expect(page.locator('h1')).toHaveText('BugPack E2E page');
    expect(await getBadge(sw, page)).toBe('');

    await capture(sw, page);
    const flashedAt = Date.now();
    expect(await getBadge(sw, page)).toBe('!');
    await expect(page.locator('bugpack-root')).toHaveCount(0);

    await expect.poll(() => getBadge(sw, page), { timeout: 8_000 }).toBe('');
    // 不是馬上就清掉
    expect(Date.now() - flashedAt).toBeGreaterThan(2_000);
    await expect(page.locator('bugpack-root')).toHaveCount(0);
  });
});

test.describe('瀏覽器重新啟動（陷阱 6）', () => {
  test('同一 user data dir 重啟後，第一個開啟的 localhost 分頁仍擷取得到事件', async () => {
    const userDataDir = createUserDataDir();
    const server = await startTestServer();
    try {
      // 第一次啟動：安裝並完成動態註冊
      const first = await launchWithExtension(userDataDir);
      const firstSw = await getServiceWorker(first);
      await waitForInstall(firstSw);
      // 真的 Chrome 回報的註冊內容：跨工作階段保留、document_start、只在頂層 frame
      const registered = await firstSw.evaluate(async () =>
        (await chrome.scripting.getRegisteredContentScripts())
          .map((s) => ({
            id: s.id,
            world: s.world,
            runAt: s.runAt,
            allFrames: s.allFrames,
            persistAcrossSessions: s.persistAcrossSessions,
          }))
          .sort((a, b) => a.id.localeCompare(b.id)),
      );
      const common = { runAt: 'document_start', allFrames: false, persistAcrossSessions: true };
      expect(registered).toEqual([
        { id: 'bugpack-isolated', world: 'ISOLATED', ...common },
        { id: 'bugpack-main', world: 'MAIN', ...common },
      ]);
      await first.close();

      // 第二次啟動：不等 SW，直接開分頁觸發錯誤。
      // 限制：Playwright 不能在啟動參數帶網址，分頁開啟時 SW 多半已醒來對帳過，
      // 所以「不靠 SW」這點由上面的 persistAcrossSessions 斷言把關
      const second = await launchWithExtension(userDataDir);
      try {
        const page = await second.newPage();
        await page.goto(server.localUrl());
        await trigger(page, 'boom', 'boom1');

        const sw = await getServiceWorker(second);
        const text = await captureFullText(sw, page, 'API FAIL (500');
        expect(text).toContain('**Click**');
        expect(text).toContain('E2E console boom #1');
      } finally {
        await second.close();
      }
    } finally {
      await server.close();
      removeUserDataDir(userDataDir);
    }
  });
});

// ── T018：複製失敗備援「Open in new tab」與全文底部設定頁連結 ──

/**
 * 讓 navigator.clipboard.writeText 與 document.execCommand 都失敗。
 * 主世界用 page.evaluate；抽屜的複製在 content script 的 isolated world 執行（JS 全域與主世界分開），
 * 所以再用 CDP 在擴充功能的 isolated world 執行同一段覆寫
 */
async function breakClipboard(page: Page, sw: Worker): Promise<void> {
  const script = `(() => {
    Object.defineProperty(navigator.clipboard, 'writeText', {
      configurable: true,
      value: () => Promise.reject(new Error('e2e: writeText blocked')),
    });
    document.execCommand = () => false;
    return true;
  })()`;
  await page.evaluate(script);
  const extensionOrigin = `chrome-extension://${new URL(sw.url()).host}`;
  const cdp = await page.context().newCDPSession(page);
  try {
    const contexts: { id: number; origin: string; auxData?: { type?: string } }[] = [];
    cdp.on('Runtime.executionContextCreated', ({ context }) => contexts.push(context));
    // enable 時會把現有的 execution context 全部補發一次
    await cdp.send('Runtime.enable');
    const isolated = contexts.find(
      (ctx) => ctx.auxData?.type === 'isolated' && ctx.origin === extensionOrigin,
    );
    if (!isolated) throw new Error('找不到擴充功能的 isolated world');
    const { result } = await cdp.send('Runtime.evaluate', {
      expression: script,
      contextId: isolated.id,
      returnByValue: true,
    });
    expect(result.value).toBe(true);
  } finally {
    await cdp.detach().catch(() => {});
  }
}

test.describe('T018：抽屜外開連結', () => {
  test('複製失敗 → E3 的 Open in new tab → preview 分頁全文與抽屜相同（含備註）；徽章不是 1', async ({
    page,
    sw,
    server,
    context,
  }) => {
    await page.goto(server.localUrl());
    await page.bringToFront();
    await trigger(page, 'boom', 'boom1');
    await captureFullText(sw, page, 'API FAIL (500');
    await page.getByTestId('bp-back').click();
    const note = page.getByTestId('bp-note');
    await note.click();
    await note.pressSequentially('fallback note');
    await expect(note).toHaveValue('fallback note');

    await breakClipboard(page, sw);
    await page.getByTestId('bp-copy').click();
    await expect(page.getByTestId('bp-state')).toHaveAttribute('data-state', 'e3');
    const drawerText = await readFullText(page);
    expect(drawerText).toContain('**User Note**: fallback note');
    expect(drawerText).toContain('E2E console boom #1');

    const openTab = page.getByTestId('bp-open-tab');
    await expect(openTab).toBeVisible();
    const [preview] = await Promise.all([context.waitForEvent('page'), openTab.click()]);
    await preview.waitForLoadState();
    expect(preview.url()).toMatch(/\/src\/preview\/index\.html\?pack=/);
    // fallback 不顯示跳轉橫幅；全文與抽屜逐字相同
    await preview.getByTestId('bp-fulltext').click();
    await expect(preview.getByTestId('bp-pre')).toBeVisible();
    const previewText = await preview
      .getByTestId('bp-pre')
      .evaluate((pre) => pre.textContent ?? '');
    expect(previewText).toBe(drawerText);
    await expect(preview.getByTestId('preview-banner')).toHaveCount(0);
    // preview 本身不傳 onOpenInTab
    await expect(preview.getByTestId('bp-open-tab')).toHaveCount(0);

    // 存成 fallback、不設徽章「1」（原分頁與 preview 分頁都不是）
    const kinds = await sw.evaluate(async () => {
      const all = await chrome.storage.session.get(null);
      return Object.entries(all)
        .filter(([key]) => key.startsWith('pending:'))
        .map(([, value]) => (value as { kind: string }).kind);
    });
    expect(kinds).toEqual(['fallback']);
    expect(await getBadge(sw, page)).not.toBe('1');
    expect(await getBadge(sw, preview)).not.toBe('1');
  });

  test('全文模式按 bp-open-options → 新分頁為設定頁 #redaction，焦點在黑名單輸入框', async ({
    page,
    sw,
    server,
    context,
  }) => {
    await page.goto(server.localUrl());
    await trigger(page, 'boom', 'boom1');
    await capture(sw, page);
    // 摘要模式沒有設定頁連結
    await expect(page.getByTestId('bp-open-options')).toHaveCount(0);
    await page.getByTestId('bp-fulltext').click();
    const link = page.getByTestId('bp-open-options');
    await expect(link).toBeVisible();
    const [options] = await Promise.all([context.waitForEvent('page'), link.click()]);
    await options.waitForLoadState();
    const url = new URL(options.url());
    expect(`${url.protocol}//${url.host}`).toBe(`chrome-extension://${new URL(sw.url()).host}`);
    expect(url.pathname).toBe('/src/options/index.html');
    expect(url.hash).toBe('#redaction');
    await expect(options.getByTestId('options-blacklist')).toBeFocused();
  });
});
