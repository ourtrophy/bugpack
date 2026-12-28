// 截圖相關瀏覽器行為實測（T074）：確認 architecture 第 21 節仰賴的 Chromium 行為。
// 這裡沒有產品程式，全部用 sw.evaluate ＋ chrome.scripting.executeScript（ISOLATED）直接測瀏覽器。
// 量到的數字用 [T074] 開頭印出，結果彙整在 docs/tasks/T074-shot-browser-probes.md「實作紀錄」
import { readFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { resolve } from 'node:path';
import type { BrowserContext, Page, Worker } from '@playwright/test';
import {
  createUserDataDir,
  expect,
  launchWithExtension,
  makeAllUrlsExtension,
  removeUserDataDir,
  tabIdOf,
  test as base,
} from './fixtures.ts';

/** Chrome 每秒最多 2 次 captureVisibleTab；連續拍照的間隔 */
const SHOT_INTERVAL_MS = 600;
/** 等前一秒的次數完全歸零；被權限拒絕的呼叫也算次數，#3 前後都會呼叫所以要等久一點 */
const QUOTA_RESET_MS = 1100;
const PERMISSION_ERROR = /'<all_urls>' or 'activeTab' permission is required/;

// ── 測試頁（需要特別標頭，所以不用共用的 server.ts） ─────────────────────

const PLAIN_HTML = `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>probe</title></head>
<body style="margin:0;background:#fff"><button id="copy" type="button">copy</button></body></html>`;

/** 量檔案大小用的密集頁：表格文字鋪滿，外加約 1/4 畫面的仿照片雜訊（固定亂數種子） */
const DENSE_HTML = `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>dense</title></head>
<body style="margin:0;font:13px/20px sans-serif;overflow:hidden;background:#f8fafc">
<div id="rows" style="columns:320px"></div>
<canvas id="photo" style="position:fixed;right:0;bottom:0;width:50vw;height:50vh"></canvas>
<script>
  var seed = 1;
  function rand() { seed = (seed * 16807) % 2147483647; return seed / 2147483647; }
  var html = document.createDocumentFragment();
  for (var i = 0; i < 1600; i += 1) {
    var row = document.createElement('div');
    row.textContent = '#' + i + ' GET /api/items/' + Math.floor(rand() * 1e6) + ' 200 OK';
    row.style.color = 'hsl(' + Math.floor(rand() * 360) + ' 60% 35%)';
    html.appendChild(row);
  }
  document.getElementById('rows').appendChild(html);
  var canvas = document.getElementById('photo');
  canvas.width = innerWidth / 2; canvas.height = innerHeight / 2;
  var ctx = canvas.getContext('2d');
  var data = ctx.createImageData(canvas.width, canvas.height);
  for (var p = 0; p < data.data.length; p += 4) {
    var x = (p / 4) % canvas.width, y = Math.floor(p / 4 / canvas.width), n = rand() * 24;
    data.data[p] = 120 + 90 * Math.sin(x / 37) + n;
    data.data[p + 1] = 120 + 90 * Math.sin(y / 53) + n;
    data.data[p + 2] = 120 + 90 * Math.cos((x + y) / 71) + n;
    data.data[p + 3] = 255;
  }
  ctx.putImageData(data, 0, 0);
</script></body></html>`;

const STRICT_CSP =
  "default-src 'none'; img-src 'none'; script-src 'none'; require-trusted-types-for 'script'";

interface ProbeServer {
  local(path: string): string;
  appTest(path: string): string;
  close(): Promise<void>;
}

async function startProbeServer(): Promise<ProbeServer> {
  const server: Server = createServer((req, res) => {
    if (req.url === '/favicon.ico') {
      res.writeHead(204).end();
      return;
    }
    const headers: Record<string, string> = { 'Content-Type': 'text/html; charset=utf-8' };
    if (req.url === '/csp') headers['Content-Security-Policy'] = STRICT_CSP;
    if (req.url === '/no-clipboard') headers['Permissions-Policy'] = 'clipboard-write=()';
    res.writeHead(200, headers).end(req.url === '/dense' ? DENSE_HTML : PLAIN_HTML);
  });
  await new Promise<void>((done) => server.listen(0, done));
  const { port } = server.address() as AddressInfo;
  return {
    local: (path) => `http://localhost:${port}${path}`,
    appTest: (path) => `http://app.test:${port}${path}`,
    close: () =>
      new Promise<void>((done) => {
        server.closeAllConnections();
        server.close(() => done());
      }),
  };
}

// ── SW 端工具 ────────────────────────────────────────────────────────────

type ShotResult =
  { ok: true; dataUrl: string; ms: number } | { ok: false; error: string; ms: number };

interface ShotAnalysis {
  width: number;
  height: number;
  /** 偏洋紅的像素數：判定很寬，只要殘留約兩成不透明度就算 */
  magenta: number;
}

interface ProbeHook {
  shoot(tabId: number): Promise<ShotResult>;
  analyze(dataUrl: string): Promise<ShotAnalysis>;
}

type ProbeScope = { __probe: ProbeHook };

/** 在 SW 掛上拍照與解圖工具（解圖照設計用 atob → Blob → createImageBitmap） */
async function installProbe(sw: Worker): Promise<void> {
  await sw.evaluate(() => {
    const shoot = async (tabId: number): Promise<ShotResult> => {
      const tab = await chrome.tabs.get(tabId);
      if (!tab.active) throw new Error('待拍的分頁不在前景，測試前提不成立');
      const start = performance.now();
      try {
        const dataUrl = await chrome.tabs.captureVisibleTab(tab.windowId, {
          format: 'jpeg',
          quality: 90,
        });
        return { ok: true, dataUrl, ms: performance.now() - start };
      } catch (error) {
        return { ok: false, error: String(error), ms: performance.now() - start };
      }
    };
    const analyze = async (dataUrl: string): Promise<ShotAnalysis> => {
      const bytes = Uint8Array.from(atob(dataUrl.split(',')[1] ?? ''), (c) => c.charCodeAt(0));
      const bitmap = await createImageBitmap(new Blob([bytes], { type: 'image/jpeg' }));
      const { width, height } = bitmap;
      const ctx = new OffscreenCanvas(width, height).getContext('2d');
      if (!ctx) throw new Error('拿不到 2d context');
      ctx.drawImage(bitmap, 0, 0);
      const { data } = ctx.getImageData(0, 0, width, height);
      let magenta = 0;
      for (let i = 0; i < data.length; i += 4) {
        const [r = 0, g = 0, b = 0] = [data[i], data[i + 1], data[i + 2]];
        if (Math.min(r, b) - g > 50) magenta += 1;
      }
      return { width, height, magenta };
    };
    (self as unknown as ProbeScope).__probe = { shoot, analyze };
  });
}

function shoot(sw: Worker, tabId: number): Promise<ShotResult> {
  return sw.evaluate((id) => (self as unknown as ProbeScope).__probe.shoot(id), tabId);
}

/** 拍照並要求成功，回傳 dataURL 與圖片分析 */
async function shootOk(
  sw: Worker,
  tabId: number,
): Promise<ShotAnalysis & { dataUrl: string; ms: number }> {
  const shot = await shoot(sw, tabId);
  if (!shot.ok) throw new Error(`拍照失敗：${shot.error}`);
  expect(shot.dataUrl).toMatch(/^data:image\/jpeg;base64,/);
  const analysis = await sw.evaluate(
    (url) => (self as unknown as ProbeScope).__probe.analyze(url),
    shot.dataUrl,
  );
  return { ...analysis, dataUrl: shot.dataUrl, ms: shot.ms };
}

async function expectDenied(sw: Worker, tabId: number): Promise<void> {
  const shot = await shoot(sw, tabId);
  expect(shot.ok ? '拍照成功（預期被拒絕）' : shot.error).toMatch(PERMISSION_ERROR);
}

/** 開頁並切到前景，回傳 tabId */
async function openFront(sw: Worker, page: Page, url: string): Promise<number> {
  await page.goto(url);
  await page.bringToFront();
  return tabIdOf(sw, page);
}

function report(item: number, message: string): void {
  console.log(`[T074] #${item} ${message}`);
}

// ── fixtures ─────────────────────────────────────────────────────────────

/** 一般 dist-e2e（只有單一網域主機權限） */
const test = base.extend<{ probe: ProbeServer }>({
  sw: async ({ sw }, use) => {
    await installProbe(sw);
    await use(sw);
  },
  probe: async ({}, use) => {
    const probe = await startProbeServer();
    await use(probe);
    await probe.close();
  },
});

/** 改載入加了 <all_urls> 的副本 */
const allUrlsTest = test.extend({
  context: async ({}, use) => {
    const extension = makeAllUrlsExtension();
    const userDataDir = createUserDataDir();
    let context: BrowserContext | undefined;
    try {
      context = await launchWithExtension(userDataDir, 'en', extension.path);
      await use(context);
    } finally {
      await context?.close();
      removeUserDataDir(userDataDir);
      extension.remove();
    }
  },
});

// ── 1～3：權限 ───────────────────────────────────────────────────────────

test('#1 只有單一網域主機權限、沒有 activeTab：拍照被拒絕', async ({ sw, page, probe }) => {
  const tabId = await openFront(sw, page, probe.local('/'));
  const shot = await shoot(sw, tabId);
  report(1, `${page.context().browser()?.version()}：${shot.ok ? '成功' : shot.error}`);
  expect(shot.ok).toBe(false);
  await expectDenied(sw, tabId);
});

allUrlsTest('#2 <all_urls> 副本：拿到 JPEG dataURL', async ({ sw, page, probe }) => {
  for (const url of [probe.local('/'), probe.appTest('/')]) {
    const shot = await shootOk(sw, await openFront(sw, page, url));
    report(2, `${new URL(url).hostname} ${shot.width}×${shot.height}，${shot.dataUrl.length} 字元`);
    expect({ width: shot.width, height: shot.height }).toEqual(page.viewportSize());
  }
});

test('#3 真的授予 activeTab：同頁、pushState、同來源重新載入可拍，跨來源被拒', async ({
  sw,
  page,
  probe,
}) => {
  const tabId = await openFront(sw, page, probe.local('/'));
  await expectDenied(sw, tabId); // 對照：授權前拍不到

  // Extensions.triggerAction 等同點工具列圖示；只能從瀏覽器層級的 session 對 tab target 呼叫
  try {
    const browser = page.context().browser();
    if (!browser) throw new Error('拿不到 Browser 物件');
    const session = await browser.newBrowserCDPSession();
    const { targetInfos } = await session.send('Target.getTargets', { filter: [{ type: 'tab' }] });
    const target = targetInfos.find((info) => info.url === page.url());
    if (!target) throw new Error('找不到 tab target');
    await session.send('Extensions.triggerAction', {
      id: new URL(sw.url()).host,
      targetId: target.targetId,
    });
  } catch (error) {
    const reason = `CDP 無法觸發擴充功能動作，改由人工確認：${String(error)}`;
    report(3, `skip：${reason}`);
    test.skip(true, reason);
  }

  await page.waitForTimeout(QUOTA_RESET_MS);
  await shootOk(sw, tabId);
  report(3, '同頁：可拍');

  await page.evaluate(() => history.pushState({}, '', '/pushed/route'));
  expect(page.url()).toBe(probe.local('/pushed/route'));
  await page.waitForTimeout(QUOTA_RESET_MS);
  await shootOk(sw, tabId);
  report(3, 'pushState 後：可拍');

  await page.reload();
  await page.waitForTimeout(QUOTA_RESET_MS);
  await shootOk(sw, tabId);
  report(3, '同來源重新載入後：可拍');

  await page.goto(probe.appTest('/'));
  await page.waitForTimeout(QUOTA_RESET_MS);
  await expectDenied(sw, tabId);
  report(3, '跨來源換頁後：被拒絕');
});

// ── 4～5：藏 UI 與效能 ───────────────────────────────────────────────────

/** 直接取產品的 :host 規則（all: initial !important 等），避免測試宿主和產品走樣 */
function readProductHostRule(): string {
  const css = readFileSync(resolve(import.meta.dirname, '../../src/content/ui/styles.css'), 'utf8');
  const rule = /^:host \{[^}]*\}/m.exec(css)?.[0];
  if (!rule?.includes('all: initial !important'))
    throw new Error('styles.css 找不到 :host 重設規則');
  return rule;
}

allUrlsTest(
  '#4 shadow 內的 :host([data-bp-shot-hidden]) 藏 UI、等 2 個 rAF 拍照 20 次：沒有特殊色，焦點不變',
  async ({ sw, page, probe }) => {
    test.setTimeout(90_000);
    const tabId = await openFront(sw, page, probe.local('/'));

    // 宿主結構同產品：open shadow root、adoptedStyleSheets、宿主 0×0、面板以 fixed 定位、焦點在面板內
    await sw.evaluate(
      async ({ id, css }) => {
        await chrome.scripting.executeScript({
          target: { tabId: id },
          args: [css],
          func: (cssText: string) => {
            const host = document.createElement('div');
            host.id = 'probe-host';
            const root = host.attachShadow({ mode: 'open' });
            const sheet = new CSSStyleSheet();
            sheet.replaceSync(cssText);
            root.adoptedStyleSheets = [sheet];
            const panel = document.createElement('div');
            panel.style.cssText =
              'position:fixed;top:0;right:0;width:400px;height:100vh;background:#f0f';
            const input = document.createElement('input');
            panel.append(input);
            root.append(panel);
            document.documentElement.append(host);
            input.focus();
          },
        });
      },
      {
        id: tabId,
        css: `${readProductHostRule()}\n:host([data-bp-shot-hidden]) { opacity: 0 !important; }`,
      },
    );
    const hostState = () =>
      page.evaluate(() => {
        const host = document.getElementById('probe-host');
        const input = host?.shadowRoot?.querySelector('input');
        return {
          opacity: host ? getComputedStyle(host).opacity : '',
          focused:
            !!input && document.activeElement === host && host?.shadowRoot?.activeElement === input,
        };
      });
    const visible = { opacity: '1', focused: true };
    expect(await hostState()).toEqual(visible);

    // 對照一：沒藏之前拍得到特殊色，證明像素計數有效
    const panelArea = 400 * (page.viewportSize()?.height ?? 0);
    expect((await shootOk(sw, tabId)).magenta).toBeGreaterThan(panelArea * 0.9);

    // 對照二：宿主 inline 的 opacity: 0 !important 被 shadow 內的 all: initial !important 蓋過，藏不住
    await page.evaluate(async () => {
      document.getElementById('probe-host')?.style.setProperty('opacity', '0', 'important');
      const frame = () => new Promise((done) => requestAnimationFrame(done));
      await frame();
      await frame();
    });
    const inlineState = await hostState();
    await page.waitForTimeout(SHOT_INTERVAL_MS);
    const inline = await shootOk(sw, tabId);
    report(4, `inline opacity：computed ${inlineState.opacity}，特殊色 ${inline.magenta}`);
    expect(inlineState.opacity).toBe('1');
    expect(inline.magenta).toBeGreaterThan(panelArea * 0.9);
    await page.evaluate(() =>
      document.getElementById('probe-host')?.style.removeProperty('opacity'),
    );

    // 正式測法：切宿主屬性
    const counts: number[] = [];
    for (let i = 0; i < 20; i += 1) {
      await page.waitForTimeout(SHOT_INTERVAL_MS);
      const shot = await sw.evaluate(async (id) => {
        await chrome.scripting.executeScript({
          target: { tabId: id },
          func: async () => {
            document.getElementById('probe-host')?.setAttribute('data-bp-shot-hidden', '');
            const frame = () => new Promise((done) => requestAnimationFrame(done));
            await frame();
            await frame();
          },
        });
        // rAF 完立刻拍，中間不回到測試端，避免多出來的往返時間掩蓋殘影
        const result = await (self as unknown as ProbeScope).__probe.shoot(id);
        await chrome.scripting.executeScript({
          target: { tabId: id },
          func: () => {
            document.getElementById('probe-host')?.removeAttribute('data-bp-shot-hidden');
          },
        });
        return result;
      }, tabId);
      if (!shot.ok) throw new Error(`第 ${i + 1} 次拍照失敗：${shot.error}`);
      const { magenta } = await sw.evaluate(
        (url) => (self as unknown as ProbeScope).__probe.analyze(url),
        shot.dataUrl,
      );
      counts.push(magenta);
      expect(await hostState(), `第 ${i + 1} 次還原後`).toEqual(visible);
    }
    report(4, `切屬性 20 次特殊色像素數：${counts.join(',')}`);
    expect(counts).toEqual(Array.from({ length: 20 }, () => 0));

    // 對照三：還原後特殊色回來了
    await page.waitForTimeout(SHOT_INTERVAL_MS);
    expect((await shootOk(sw, tabId)).magenta).toBeGreaterThan(panelArea * 0.9);
  },
);

for (const [width, height] of [
  [1280, 800],
  [3840, 2160],
] as const) {
  allUrlsTest(`#5 拍照耗時與 JPEG 90 大小：${width}×${height}`, async ({ sw, page, probe }) => {
    await page.setViewportSize({ width, height });
    const tabId = await openFront(sw, page, probe.local('/dense'));
    const times: number[] = [];
    const chars: number[] = [];
    const bytes: number[] = [];
    for (let i = 0; i < 5; i += 1) {
      await page.waitForTimeout(SHOT_INTERVAL_MS);
      const shot = await shootOk(sw, tabId);
      expect([shot.width, shot.height]).toEqual([width, height]);
      times.push(Math.round(shot.ms));
      chars.push(shot.dataUrl.length);
      bytes.push(Buffer.from(shot.dataUrl.split(',')[1] ?? '', 'base64').length);
    }
    const median = [...times].sort((a, b) => a - b)[2];
    report(
      5,
      `${width}×${height} 耗時 ${times.join('/')}ms，中位數 ${median}ms；` +
        `${Math.max(...bytes)} bytes，dataURL ${Math.max(...chars)} 字元`,
    );
    expect(median).toBeLessThanOrEqual(400);
  });
}

// ── 6：嚴格 CSP 下的 canvas 與 MAIN world 隔離 ───────────────────────────

allUrlsTest(
  '#6 嚴格 CSP：closed shadow root 內的 canvas 畫得出來，MAIN world 找不到',
  async ({ sw, page, probe }) => {
    const tabId = await openFront(sw, page, probe.local('/csp'));

    await sw.evaluate(async (id) => {
      // 先做一張 200×200 的洋紅 JPEG 當「截圖」
      const canvas = new OffscreenCanvas(200, 200);
      const ctx = canvas.getContext('2d');
      if (!ctx) throw new Error('拿不到 2d context');
      ctx.fillStyle = '#f0f';
      ctx.fillRect(0, 0, 200, 200);
      const blob = await canvas.convertToBlob({ type: 'image/jpeg', quality: 0.9 });
      const binary = String.fromCharCode(...new Uint8Array(await blob.arrayBuffer()));
      const [injection] = await chrome.scripting.executeScript({
        target: { tabId: id },
        args: [btoa(binary)],
        func: async (base64: string) => {
          try {
            const raw = Uint8Array.from(atob(base64), (c) => c.charCodeAt(0));
            const bitmap = await createImageBitmap(new Blob([raw], { type: 'image/jpeg' }));
            const drawer = document.createElement('div');
            drawer.id = 'probe-drawer';
            drawer.style.cssText = 'position:fixed;top:100px;left:100px';
            const shotHost = document.createElement('div');
            shotHost.dataset.probe = 'shot-host';
            const target = document.createElement('canvas');
            target.width = bitmap.width;
            target.height = bitmap.height;
            target.style.display = 'block';
            target.getContext('2d')?.drawImage(bitmap, 0, 0);
            shotHost.attachShadow({ mode: 'closed' }).append(target);
            drawer.attachShadow({ mode: 'open' }).append(shotHost);
            document.documentElement.append(drawer);
            return 'ok';
          } catch (error) {
            return String(error);
          }
        },
      });
      if (injection?.result !== 'ok') throw new Error(`ISOLATED 畫圖失敗：${injection?.result}`);
    }, tabId);

    // 等畫面真的更新後再拍
    await page.evaluate(
      () => new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done))),
    );
    const { magenta } = await shootOk(sw, tabId);
    report(6, `畫面上的 canvas 像素 ${magenta}／40000`);
    // 邊緣受 JPEG 色度抽樣影響，容許約 2%
    expect(magenta).toBeGreaterThan(39_000);
    expect(magenta).toBeLessThan(41_000);

    // page.evaluate 在 MAIN world 執行，等同網頁自己的腳本
    const main = await page.evaluate(async () => {
      const walk = (root: ParentNode): Element[] =>
        [...root.querySelectorAll('*')].flatMap((element) => [
          element,
          ...(element.shadowRoot ? walk(element.shadowRoot) : []),
        ]);
      const countImages = () => walk(document).filter((el) => el.matches('canvas, img')).length;
      const shotHost = walk(document).find((el) => el.matches('[data-probe="shot-host"]'));
      const found = countImages();

      // 對照一：同樣結構但用 open，走訪就找得到，證明走訪函式有效
      const control = document.createElement('div');
      const inner = document.createElement('div');
      inner.attachShadow({ mode: 'open' }).append(document.createElement('canvas'));
      control.attachShadow({ mode: 'open' }).append(inner);
      document.documentElement.append(control);
      const foundWithOpen = countImages();
      control.remove();

      // 對照二：data: 圖片真的被這頁的 CSP 擋下
      const violated = new Promise<string>((done) => {
        document.addEventListener('securitypolicyviolation', (event) =>
          done(event.effectiveDirective),
        );
        setTimeout(() => done('沒有違規事件'), 3000);
      });
      const img = document.createElement('img');
      img.src = 'data:image/gif;base64,R0lGODlhAQABAAAAACH5BAEKAAEALAAAAAABAAEAAAICTAEAOw==';
      document.body.append(img);
      return {
        reachedHost: shotHost !== undefined,
        hostRootHidden: shotHost?.shadowRoot === null,
        found,
        foundWithOpen,
        blockedBy: await violated,
      };
    });
    report(6, `MAIN world 走訪：${JSON.stringify(main)}`);
    expect(main).toEqual({
      reachedHost: true,
      hostRootHidden: true,
      found: 0,
      foundWithOpen: 1,
      blockedBy: 'img-src',
    });
  },
);

// ── 7～8：剪貼簿寫圖 ─────────────────────────────────────────────────────

/**
 * 在 #copy 按鈕掛上寫圖的監聽器，結果寫到 data-result。會被序列化，不可引用外部變數。
 * - 傳 tabId：在 SW 執行，把監聽器注入該分頁的 ISOLATED world
 * - 傳 null：直接在目前頁面掛（擴充功能自己的頁面）
 */
async function installCopyListener(tabId: number | null): Promise<void> {
  const attach = () => {
    document.getElementById('copy')?.addEventListener('click', (event) => {
      const button = event.currentTarget as HTMLElement;
      const finish = (result: string) => button.setAttribute('data-result', result);
      // http:// 站沒有 navigator.clipboard，型別上看不出來
      if (!(navigator.clipboard as Clipboard | undefined)) {
        finish('no-clipboard');
        return;
      }
      const makePng = async () => {
        const canvas = new OffscreenCanvas(40, 30);
        canvas.getContext('2d')?.fillRect(0, 0, 40, 30);
        return canvas.convertToBlob({ type: 'image/png' });
      };
      navigator.clipboard.write([new ClipboardItem({ 'image/png': makePng() })]).then(
        () => finish('ok'),
        (error: unknown) => finish(String(error)),
      );
    });
  };
  if (tabId === null) {
    attach();
    return;
  }
  await chrome.scripting.executeScript({ target: { tabId }, func: attach });
}

/** 真實點擊 #copy（產生 user activation）後等結果 */
async function clickCopy(page: Page): Promise<string> {
  const button = page.locator('#copy');
  await button.click();
  await expect(button).toHaveAttribute('data-result', /.+/);
  return (await button.getAttribute('data-result')) ?? '';
}

async function copyFromIsolated(sw: Worker, page: Page, url: string): Promise<string> {
  await sw.evaluate(installCopyListener, await openFront(sw, page, url));
  return clickCopy(page);
}

/** 讀回剪貼簿的 PNG 尺寸（寫入測完才授權讀取，避免授權影響寫入結果） */
async function readBackPngSize(page: Page): Promise<number[]> {
  await page.context().grantPermissions(['clipboard-read'], { origin: new URL(page.url()).origin });
  return page.evaluate(async () => {
    const [item] = await navigator.clipboard.read();
    if (!item) return [];
    const bitmap = await createImageBitmap(await item.getType('image/png'));
    return [bitmap.width, bitmap.height];
  });
}

test('#7 真實點擊後寫入 image/png：localhost 與預覽頁成功，http://app.test 沒有剪貼簿 API', async ({
  sw,
  page,
  probe,
}) => {
  const local = await copyFromIsolated(sw, page, probe.local('/'));
  report(7, `http://localhost（ISOLATED）：${local}`);
  expect(local).toBe('ok');
  expect(await readBackPngSize(page)).toEqual([40, 30]);

  const insecure = await copyFromIsolated(sw, page, probe.appTest('/'));
  report(7, `http://app.test（ISOLATED）：${insecure}`);
  expect(insecure).toBe('no-clipboard');

  await page.goto(new URL('/src/preview/index.html', sw.url()).href);
  await page.bringToFront();
  await page.evaluate(() => {
    const button = document.createElement('button');
    button.id = 'copy';
    button.textContent = 'copy';
    document.body.prepend(button);
  });
  await page.evaluate(installCopyListener, null);
  const preview = await clickCopy(page);
  report(7, `擴充功能預覽頁：${preview}`);
  expect(preview).toBe('ok');
});

test('#8 Permissions-Policy: clipboard-write=()：寫圖被拒絕且可捕捉', async ({
  sw,
  page,
  probe,
}) => {
  const result = await copyFromIsolated(sw, page, probe.local('/no-clipboard'));
  report(8, result);
  expect(result).toMatch(/^NotAllowedError/);
});

// ── 9：拍照頻率上限 ──────────────────────────────────────────────────────

allUrlsTest('#9 1 秒內連拍 3 次：第 3 次被拒絕且可捕捉', async ({ sw, page, probe }) => {
  const tabId = await openFront(sw, page, probe.local('/'));
  const { results, elapsed } = await sw.evaluate(async (id) => {
    const { shoot } = (self as unknown as ProbeScope).__probe;
    const start = performance.now();
    const shots = [await shoot(id), await shoot(id), await shoot(id)];
    return {
      results: shots.map((shot) => (shot.ok ? 'ok' : shot.error)),
      elapsed: performance.now() - start,
    };
  }, tabId);
  report(9, `${Math.round(elapsed)}ms 內：${results.join('｜')}`);
  expect(elapsed, '前提：三次都在 1 秒內').toBeLessThan(1000);
  expect(results.slice(0, 2)).toEqual(['ok', 'ok']);
  expect(results[2]).toContain('MAX_CAPTURE_VISIBLE_TAB_CALLS_PER_SECOND');
});
