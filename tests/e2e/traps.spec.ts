// T021 陷阱回歸 E2E（architecture 第 7 節陷阱 10～13 與剪貼簿列）：真的擴充功能（dist-e2e/）＋本卡自己的 trapServer
// 每個陷阱一個 describe；fixtures 的 server 以 test.extend 換成 trapServer（fixtures.ts、server.ts 唯讀）
// 截圖存 .claude/shots/t021/，可用 BP_SHOTS_DIR 覆寫
import { mkdirSync } from 'node:fs';
import { resolve } from 'node:path';
import type { Page, Worker } from '@playwright/test';
import { capture, expect, getBadge, tabIdOf, test as base } from './fixtures.ts';
import {
  BIG_FAIL_BYTES,
  BIG_OK_BYTES,
  CSP_CONSOLE_MESSAGE,
  FORM_PASSWORD,
  SSE_COUNT,
  SSE_MARKER,
  startTrapServer,
} from './trapServer.ts';
import { LIMITS } from '../../src/types/index.ts';
import type { PendingPack, RecState } from '../../src/services/storage.ts';

const repoRoot = resolve(import.meta.dirname, '../..');
const shotsDir = process.env.BP_SHOTS_DIR ?? resolve(repoRoot, '.claude/shots/t021');

const test = base.extend({
  server: async ({}, use) => {
    const server = await startTrapServer();
    await use(server);
    await server.close();
  },
});

// ── 小工具（本檔自寫，不從其他 spec import） ──

function readFullText(page: Page): Promise<string> {
  return page.getByTestId('bp-pre').evaluate((pre) => pre.textContent ?? '');
}

/**
 * 擷取並切到全文，回傳全文。網路事件要等背景把 body 讀完才送出，
 * 所以用「重新擷取」輪詢到全文含 waitFor 為止（同 capture.spec.ts 的做法）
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

/** 等抽屜進場動畫跑完（截圖、量版面前） */
async function waitDrawerSettled(page: Page): Promise<void> {
  await page.waitForFunction(() => {
    const aside = document
      .querySelector('bugpack-root')
      ?.shadowRoot?.querySelector('[data-testid="bp-state"]');
    return !!aside && aside.getAnimations().every((a) => a.playState === 'finished');
  });
}

function shot(page: Page, name: string): Promise<Buffer> {
  mkdirSync(shotsDir, { recursive: true });
  return page.screenshot({ path: resolve(shotsDir, name), animations: 'disabled' });
}

/** 掃抽屜 shadow root 內所有直接含文字的元素，回傳字級（口徑同 drawer-playground.spec.ts） */
function measureDrawerTexts(page: Page) {
  return page.evaluate(() => {
    const root = document.querySelector('bugpack-root')?.shadowRoot;
    if (!root) throw new Error('找不到 bugpack-root');
    const texts: { text: string; fontSize: number }[] = [];
    for (const el of root.querySelectorAll('*')) {
      const ownText = Array.from(el.childNodes)
        .filter((n) => n.nodeType === Node.TEXT_NODE)
        .map((n) => n.textContent ?? '')
        .join('')
        .trim();
      if (!ownText) continue;
      texts.push({
        text: ownText.slice(0, 40),
        fontSize: Number.parseFloat(getComputedStyle(el).fontSize),
      });
    }
    const buttons = Array.from(root.querySelectorAll('button')).map((b) => ({
      text: (b.textContent ?? '').trim().slice(0, 40) || (b.getAttribute('aria-label') ?? ''),
      fontSize: Number.parseFloat(getComputedStyle(b).fontSize),
    }));
    const aside = root.querySelector('[data-testid="bp-state"]') as HTMLElement;
    return {
      texts,
      buttons,
      asideFontSize: Number.parseFloat(getComputedStyle(aside).fontSize),
      hostRootFontSize: Number.parseFloat(getComputedStyle(document.documentElement).fontSize),
    };
  });
}

/** 在擴充功能的 isolated world 執行一段腳本並回傳值（抽屜的複製在那裡執行，JS 全域與主世界分開） */
async function evaluateInIsolatedWorld(page: Page, sw: Worker, script: string): Promise<unknown> {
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
    return result.value;
  } finally {
    await cdp.detach().catch(() => {});
  }
}

/**
 * 只「旁聽」不改行為：包一層 navigator.clipboard.writeText 與 document.execCommand，
 * 把實際結果記到 isolated world 的 __t021Clip（用來寫明剪貼簿走哪條路）
 */
const CLIPBOARD_SPY = `(() => {
  const log = (window.__t021Clip = []);
  const clip = navigator.clipboard;
  if (clip && typeof clip.writeText === 'function') {
    const original = clip.writeText.bind(clip);
    Object.defineProperty(clip, 'writeText', {
      configurable: true,
      value: (text) =>
        original(text).then(
          (value) => { log.push('writeText:ok'); return value; },
          (error) => { log.push('writeText:rejected:' + (error && error.name)); throw error; },
        ),
    });
  } else {
    log.push('writeText:unavailable');
  }
  const originalExec = document.execCommand.bind(document);
  document.execCommand = (...args) => {
    const result = originalExec(...args);
    log.push('execCommand:' + args[0] + ':' + result);
    return result;
  };
  return true;
})()`;

/** 讀 navigation pending（SW 鉤子 getPending，同 manual.spec.ts） */
function getPendingOf(sw: Worker, tabId: number): Promise<PendingPack | null> {
  return sw.evaluate(
    async (id) =>
      (await (
        self as unknown as {
          __bugpackTest: { getPending(id: number): Promise<PendingPack | undefined> };
        }
      ).__bugpackTest.getPending(id)) ?? null,
    tabId,
  );
}

function getRecOf(sw: Worker, tabId: number): Promise<RecState | null> {
  return sw.evaluate(
    async (id) =>
      (await (
        self as unknown as { __bugpackTest: { getRec(id: number): Promise<RecState | undefined> } }
      ).__bugpackTest.getRec(id)) ?? null,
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

/** 等同按 Ctrl+Shift+E */
async function toggleManual(sw: Worker, tabId: number): Promise<void> {
  await sw.evaluate(
    (id) =>
      (
        self as unknown as { __bugpackTest: { toggleManual(id: number): Promise<void> } }
      ).__bugpackTest.toggleManual(id),
    tabId,
  );
}

function previewUrlOf(sw: Worker, packId: string): string {
  return `chrome-extension://${new URL(sw.url()).host}/src/preview/index.html?pack=${packId}`;
}

/** 全文中某個網路事件的區塊：從含 needle 的那一行到下一個頂層清單項目之前 */
function networkBlock(text: string, needle: string): string[] {
  const lines = text.split('\n');
  const start = lines.findIndex((line) => line.includes(needle) && line.includes('**API'));
  if (start < 0) return [];
  const block = [lines[start]!];
  for (const line of lines.slice(start + 1)) {
    if (!/^\s+- /.test(line)) break;
    block.push(line);
  }
  return block;
}

// ── 陷阱 11：嚴格 CSP ──

test.describe('嚴格 CSP（陷阱 11）', () => {
  test('/csp 擷取：抽屜正常、全文含 API FAIL 與 console；抽屜樣式生效；0 筆 CSP 違規', async ({
    page,
    sw,
    server,
  }) => {
    const response = await page.goto(server.localUrl('/csp'));
    expect(response?.headers()['content-security-policy']).toContain("script-src 'self'");
    await expect(page.locator('body')).toHaveAttribute('data-done', 'csp');

    // console 是同步送出、API FAIL 要等背景讀完 body，所以等較慢的 API FAIL 再斷言兩者
    const text = await captureFullText(sw, page, 'API FAIL (500');
    expect(text).toContain(CSP_CONSOLE_MESSAGE);
    expect(text).toContain('/api/fail?from=csp');
    await expect(page.locator('bugpack-root')).toHaveCount(1);

    // 回摘要畫面量面板：adoptedStyleSheets 有套上（不是瀏覽器預設的透明、窄版）
    await page.getByTestId('bp-back').click();
    await waitDrawerSettled(page);
    const panel = await page.getByTestId('bp-state').evaluate((aside) => {
      const style = getComputedStyle(aside);
      return {
        background: style.backgroundColor,
        position: style.position,
        width: aside.getBoundingClientRect().width,
      };
    });
    expect(panel.background).not.toBe('rgba(0, 0, 0, 0)');
    expect(panel.background).not.toBe('transparent');
    expect(panel.position).toBe('fixed');
    expect(panel.width).toBeGreaterThan(300);
    const copyBackground = await page
      .getByTestId('bp-copy')
      .evaluate((b) => getComputedStyle(b).backgroundColor);
    expect(copyBackground).not.toBe('rgba(0, 0, 0, 0)');

    const violations = await page.evaluate(
      () => (window as unknown as { __cspViolations: unknown[] }).__cspViolations,
    );
    expect(violations).toEqual([]);
    await shot(page, 'csp-drawer.png');

    // 正向對照：CSP 確實由瀏覽器執行、違規監聽確實有效（插一段 inline script 會被擋下並記錄）
    await page.evaluate(() => {
      const script = document.createElement('script');
      script.textContent = 'window.__t021InlineRan = true;';
      document.head.appendChild(script);
    });
    await expect
      .poll(() =>
        page.evaluate(
          () => (window as unknown as { __cspViolations: unknown[] }).__cspViolations.length,
        ),
      )
      .toBe(1);
    expect(
      await page.evaluate(() => (window as unknown as { __t021InlineRan?: boolean }).__t021InlineRan),
    ).toBeUndefined();
  });
});

// ── 陷阱 10：Shadow DOM rem（真注入的抽屜） ──

test.describe('62.5% rem（陷阱 10）', () => {
  test('/rem 擷取：真注入抽屜的文字與按鈕字級 ≥ 13px（摘要與全文）', async ({
    page,
    sw,
    server,
  }) => {
    await page.goto(server.localUrl('/rem'));
    await page.click('#boom');
    await expect(page.locator('body')).toHaveAttribute('data-done', 'boom');
    await captureFullText(sw, page, 'API FAIL (500');

    // 全文畫面
    const full = await measureDrawerTexts(page);
    // 前提：宿主頁 62.5% 確實生效
    expect(full.hostRootFontSize).toBeLessThan(16);
    expect(full.texts.length).toBeGreaterThan(5);
    for (const r of [...full.texts, ...full.buttons]) {
      expect(r.fontSize, `全文「${r.text}」字級`).toBeGreaterThanOrEqual(13);
    }

    // 摘要畫面
    await page.getByTestId('bp-back').click();
    await waitDrawerSettled(page);
    const summary = await measureDrawerTexts(page);
    expect(summary.asideFontSize).toBeGreaterThanOrEqual(13);
    expect(summary.texts.length).toBeGreaterThan(10);
    expect(summary.buttons.length).toBeGreaterThan(2);
    for (const r of [...summary.texts, ...summary.buttons]) {
      expect(r.fontSize, `摘要「${r.text}」字級`).toBeGreaterThanOrEqual(13);
    }
    for (const id of ['bp-copy', 'bp-fulltext']) {
      const size = await page
        .getByTestId(id)
        .evaluate((el) => Number.parseFloat(getComputedStyle(el).fontSize));
      expect(size, id).toBeGreaterThanOrEqual(13);
    }
    await shot(page, 'rem-drawer.png');
  });
});

// ── 陷阱 12／13：SSE 不被攔截弄壞、內容不進輸出 ──

test.describe('SSE（陷阱 12、13）', () => {
  test('EventSource 與 fetch 串流都收齊 5 則；之後擷取，全文不含 SSE 內容', async ({
    page,
    sw,
    server,
  }) => {
    await page.goto(server.localUrl('/sse'));
    await expect(page.locator('body')).toHaveAttribute('data-done', 'sse', { timeout: 5_000 });
    await expect(page.locator('#es-count')).toHaveText(String(SSE_COUNT));
    await expect(page.locator('#fetch-count')).toHaveText(String(SSE_COUNT));

    await page.click('#boom');
    await expect(page.locator('body')).toHaveAttribute('data-done', 'boom');
    // 等較慢的 API FAIL（背景讀 body）再斷言同步送出的 console
    const text = await captureFullText(sw, page, 'API FAIL (500');
    expect(text).toContain('T021 sse console boom');
    // 前提（防空轉）：fetch 版 SSE 請求確實有被擷取並進了輸出（失敗前的成功 API 會當 context），
    // 只是 body 因 content-type 被略過；EventSource 不經 fetch／XHR，本來就不會出現
    const sseBlock = networkBlock(text, '/api/sse?via=fetch');
    expect(sseBlock[0]).toContain('API OK');
    expect(sseBlock.map((line) => line.trim())).toContain(
      '- Body not captured: `unsupported content-type: text/event-stream`',
    );
    expect(text).not.toContain(SSE_MARKER);
  });
});

// ── 陷阱 13：大檔 ──

interface BigResult {
  path: string;
  expected: number;
  status?: number;
  length?: number;
  last?: string;
  contentLength?: string | null;
  tail?: string;
  error?: string;
}

test.describe('大檔（陷阱 13）', () => {
  test('三個大檔頁面都完整收到；擷取含 big-fail 的 API FAIL，body 有上限與截斷標記', async ({
    page,
    sw,
    server,
  }) => {
    await page.goto(server.localUrl('/big'));
    await expect(page.locator('body')).toHaveAttribute('data-done', 'big');
    const results = await page.evaluate(
      () => (window as unknown as { __bigResults: BigResult[] }).__bigResults,
    );
    const byPath = Object.fromEntries(results.map((r) => [r.path, r]));
    expect(byPath['/api/big-cl']).toMatchObject({
      status: 200,
      length: BIG_OK_BYTES,
      last: '}',
      tail: 'END',
      contentLength: String(BIG_OK_BYTES),
    });
    expect(byPath['/api/big-chunked']).toMatchObject({
      status: 200,
      length: BIG_OK_BYTES,
      last: '}',
      tail: 'END',
      contentLength: null,
    });
    expect(byPath['/api/big-fail']).toMatchObject({
      status: 500,
      length: BIG_FAIL_BYTES,
      last: '}',
      tail: 'END',
      contentLength: null,
    });

    const text = await captureFullText(sw, page, '/api/big-fail');
    const block = networkBlock(text, '/api/big-fail');
    expect(block[0]).toContain('API FAIL (500');
    const resLine = block.find((line) => line.includes('- Res: ')) ?? '';
    const body = resLine.slice(resLine.indexOf('`') + 1, resLine.lastIndexOf('`'));
    expect(body.startsWith('{"error":"T021 big failure","pad":"xxx')).toBe(true);
    // 管線兩段截斷：networkPatch 先截到 failedBodyChars（5120），pipeline 再依設定 maxBodyChars
    // （新 profile 為預設 maxBodyCharsDefault＝2048）截；body 全是 ASCII、無遮蔽標籤，應剛好等於 2048
    expect(body.length).toBe(LIMITS.maxBodyCharsDefault);
    expect(block.some((line) => line.trim() === '- (body truncated)')).toBe(true);
    // 擷取沒有失敗（抽屜正常顯示全文）；成功的大檔可能被略過，不要求出現
    await expect(page.getByTestId('bp-state')).toHaveAttribute('data-state', 'fulltext');
  });
});

// ── 剪貼簿：Permissions-Policy: clipboard-write=() ──

test.describe('clipboard-write=()（剪貼簿列）', () => {
  test('/clip 按 bp-copy：execCommand 備援成功或進 E3 外開；頁面沒有未捕捉錯誤', async ({
    page,
    sw,
    server,
    context,
  }) => {
    const pageErrors: string[] = [];
    page.on('pageerror', (error) => pageErrors.push(error.message));
    const origin = new URL(server.localUrl()).origin;
    await context.grantPermissions(['clipboard-read', 'clipboard-write'], { origin });

    // 讀剪貼簿用的分頁（沒有 Permissions-Policy）；先放哨兵值，確認之後是真的被覆寫
    const reader = await context.newPage();
    await reader.goto(server.localUrl('/clipboard-reader'));
    await reader.bringToFront();
    await reader.evaluate(() => navigator.clipboard.writeText('T021 sentinel'));

    const response = await page.goto(server.localUrl('/clip'));
    expect(response?.headers()['permissions-policy']).toBe('clipboard-write=()');
    await page.bringToFront();
    // 前提：本頁的 Clipboard API 寫入確實被 Permissions-Policy 擋下
    const directWrite = await page.evaluate(() =>
      navigator.clipboard.writeText('x').then(
        () => 'ok',
        (error: Error) => `rejected:${error.name}`,
      ),
    );
    expect(directWrite).toMatch(/^rejected:/);

    await page.click('#boom');
    await expect(page.locator('body')).toHaveAttribute('data-done', 'boom');
    // 等較慢的 API FAIL（背景讀 body）出現，全文才穩定，之後比對剪貼簿／preview 才不會差一筆
    const text = await captureFullText(sw, page, 'API FAIL (500');
    expect(text).toContain('T021 clip console boom');
    expect(await evaluateInIsolatedWorld(page, sw, CLIPBOARD_SPY)).toBe(true);

    await page.getByTestId('bp-copy').click();
    let outcome = 'pending';
    await expect
      .poll(async () => {
        if ((await page.getByTestId('bp-state').getAttribute('data-state')) === 'e3') {
          outcome = 'e3';
        } else if ((await page.getByTestId('bp-copy').textContent())?.includes('Copied')) {
          outcome = 'copied';
        }
        return outcome;
      })
      .not.toBe('pending');
    const clipLog = (await evaluateInIsolatedWorld(page, sw, 'window.__t021Clip')) as string[];
    // 寫進測試輸出，供實作紀錄確認實際路徑
    console.log(`[T021] clipboard outcome=${outcome} log=${JSON.stringify(clipLog)}`);
    await waitDrawerSettled(page);
    await shot(page, 'clip-result.png');

    if (outcome === 'copied') {
      // execCommand 備援成功：剪貼簿內容等於全文（Windows 換行可能存成 CRLF）
      expect(clipLog).toContain('execCommand:copy:true');
      await reader.bringToFront();
      await expect
        .poll(async () =>
          (await reader.evaluate(() => navigator.clipboard.readText())).replaceAll('\r\n', '\n'),
        )
        .toBe(text);
    } else {
      // E3：Open in new tab 開出的 preview 全文與抽屜相同
      const drawerText = await readFullText(page);
      expect(drawerText).toBe(text);
      const [preview] = await Promise.all([
        context.waitForEvent('page'),
        page.getByTestId('bp-open-tab').click(),
      ]);
      await preview.waitForLoadState();
      await preview.getByTestId('bp-fulltext').click();
      await expect(preview.getByTestId('bp-pre')).toBeVisible();
      expect(await readFullText(preview)).toBe(drawerText);
    }
    expect(pageErrors).toEqual([]);
    await reader.close();
  });
});

// ── 表單 POST 跳轉（陷阱 2 的表單版） ──

test.describe('表單跳轉', () => {
  test('app.test /form 手動錄製 → 填密碼 → POST 送出 → navigation pending、徽章 1；pack 與 preview 不含密碼', async ({
    page,
    sw,
    server,
    context,
  }) => {
    await page.goto(server.testUrl('/form'));
    await expect(page.locator('h1')).toHaveText('T021 form page');
    const tabId = await tabIdOf(sw, page);
    await toggleManual(sw, tabId);
    expect(await getBadge(sw, page)).toBe('REC');

    await page.locator('#nickname').pressSequentially('ada-lovelace');
    await page.locator('#field-b').pressSequentially(FORM_PASSWORD);
    // 兩個欄位的 Input 都已同步進 rec（確認密碼欄位的輸入有被記錄，只是被遮蔽）
    await expect
      .poll(
        async () =>
          (await getRecOf(sw, tabId))?.events.filter((event) => event.type === 'input').length ??
          0,
        { timeout: 10_000 },
      )
      .toBeGreaterThanOrEqual(2);

    const beforeUrl = page.url();
    await page.click('#submit');
    await page.waitForURL('**/form-done');
    await expect(page.locator('h1')).toHaveText('T021 form done');

    await expect.poll(() => getPendingOf(sw, tabId), { timeout: 10_000 }).not.toBeNull();
    const pack = (await getPendingOf(sw, tabId))!;
    expect(pack.kind).toBe('navigation');
    expect(pack.meta.url).toBe(beforeUrl);
    await expect.poll(() => getBadgeOf(sw, tabId)).toBe('1');
    expect(JSON.stringify(pack)).not.toContain(FORM_PASSWORD);

    const preview = await context.newPage();
    await preview.goto(previewUrlOf(sw, pack.packId));
    await preview.getByTestId('bp-fulltext').click();
    await expect(preview.getByTestId('bp-pre')).toBeVisible();
    const previewText = await readFullText(preview);
    // 正向對照：一般欄位的輸入有進輸出
    expect(previewText).toContain('ada-lovelace');
    expect(previewText).toContain('**Input**');
    expect(previewText).not.toContain(FORM_PASSWORD);
    await preview.close();
  });
});
