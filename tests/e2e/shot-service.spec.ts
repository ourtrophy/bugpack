// 拍照服務（T084）：真的從 ISOLATED 送 requestShot，經 SW 拍照、檢查、必要時重編後回來
// 量到的數字用 [T084] 開頭印出，結果記在 docs/tasks/T084-shot-capture-service.md「實作紀錄」
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import type { BrowserContext, Page, Worker } from '@playwright/test';
import { LIMITS } from '../../src/types/index.ts';
import type { RequestShotResponse } from '../../src/types/messages.ts';
import {
  createUserDataDir,
  expect,
  launchWithExtension,
  makeAllUrlsExtension,
  removeUserDataDir,
  tabIdOf,
  test,
} from './fixtures.ts';

/** Chrome 每秒最多 2 次 captureVisibleTab；連續拍照的間隔 */
const SHOT_INTERVAL_MS = 600;
const MAX_CHARS = LIMITS.shotMaxChars;
const TIMEOUT_MS = LIMITS.shotTimeoutMs;

/** 與 T074 #5 同一種密集頁：文字鋪滿，外加 1/4 畫面的仿照片雜訊；4K 時原圖會超過長度上限 */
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

interface TimedShot {
  response: RequestShotResponse;
  /** ISOLATED 從送出到收到回覆 */
  totalMs: number;
}

/** 在分頁的 ISOLATED world 送 requestShot（和產品的 content script 同一個 sender） */
async function requestShot(sw: Worker, tabId: number): Promise<TimedShot> {
  const result = await sw.evaluate(async (id) => {
    const [injection] = await chrome.scripting.executeScript({
      target: { tabId: id },
      func: async () => {
        const start = performance.now();
        const response: unknown = await chrome.runtime.sendMessage({ type: 'requestShot' });
        return { response, totalMs: performance.now() - start };
      },
    });
    return injection?.result;
  }, tabId);
  return result as TimedShot;
}

/** 回傳圖片尺寸；確認真的是解得開的 JPEG */
function imageSize(sw: Worker, dataUrl: string): Promise<{ width: number; height: number }> {
  return sw.evaluate(async (url) => {
    const bytes = Uint8Array.from(atob(url.split(',')[1] ?? ''), (c) => c.charCodeAt(0));
    const { width, height } = await createImageBitmap(new Blob([bytes], { type: 'image/jpeg' }));
    return { width, height };
  }, dataUrl);
}

async function openFront(sw: Worker, page: Page, url: string): Promise<number> {
  await page.goto(url);
  await page.bringToFront();
  return tabIdOf(sw, page);
}

function requireImage({ response }: TimedShot): string {
  if (response.status !== 'ok') throw new Error('拍照失敗（預期成功）');
  // 先比對布林值：直接對整張圖斷言，失敗時會印出圖片內容
  expect(response.dataUrl.startsWith('data:image/jpeg;base64,')).toBe(true);
  return response.dataUrl;
}

const median = (values: number[]): number =>
  [...values].sort((a, b) => a - b)[Math.floor(values.length / 2)] ?? NaN;

/** 改載入加了 <all_urls> 的副本，拍得到圖 */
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

test('一般 dist-e2e（沒有 activeTab）：requestShot 得到 failed', async ({ sw, page, server }) => {
  const tabId = await openFront(sw, page, server.localUrl());
  expect((await requestShot(sw, tabId)).response).toEqual({ status: 'failed' });
});

allUrlsTest('<all_urls> 副本：得到整個可見範圍的 JPEG', async ({ sw, page, server }) => {
  const tabId = await openFront(sw, page, server.localUrl());
  const dataUrl = requireImage(await requestShot(sw, tabId));
  expect(await imageSize(sw, dataUrl)).toEqual(page.viewportSize());
});

allUrlsTest('<all_urls> 副本：分頁不在前景時得到 failed', async ({ sw, page, context, server }) => {
  const tabId = await openFront(sw, page, server.localUrl());
  const other = await context.newPage();
  await other.bringToFront();
  await expect
    .poll(() => sw.evaluate(async (id) => (await chrome.tabs.get(id)).active, tabId))
    .toBe(false);
  expect((await requestShot(sw, tabId)).response).toEqual({ status: 'failed' });
});

allUrlsTest('3840×2160 密集頁：重編成長邊 2560，整段在 700ms 內', async ({ sw, page }) => {
  const server = createServer((_req, res) => {
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' }).end(DENSE_HTML);
  });
  await new Promise<void>((done) => server.listen(0, done));
  try {
    await page.setViewportSize({ width: 3840, height: 2160 });
    const { port } = server.address() as AddressInfo;
    const tabId = await openFront(sw, page, `http://localhost:${port}/`);

    // 包住 captureVisibleTab 記下原圖長度與拍照耗時，才分得出重編花了多久
    await sw.evaluate(() => {
      const raw = chrome.tabs.captureVisibleTab.bind(chrome.tabs) as (
        ...args: unknown[]
      ) => Promise<string>;
      const captures: { ms: number; chars: number }[] = [];
      Object.assign(self, { __captures: captures });
      Object.assign(chrome.tabs, {
        captureVisibleTab: async (...args: unknown[]) => {
          const start = performance.now();
          const dataUrl = await raw(...args);
          captures.push({ ms: performance.now() - start, chars: dataUrl.length });
          return dataUrl;
        },
      });
    });

    const totals: number[] = [];
    let chars = 0;
    for (let i = 0; i < 5; i += 1) {
      await page.waitForTimeout(SHOT_INTERVAL_MS);
      const shot = await requestShot(sw, tabId);
      const dataUrl = requireImage(shot);
      expect(dataUrl.length).toBeLessThanOrEqual(MAX_CHARS);
      expect(await imageSize(sw, dataUrl)).toEqual({ width: 2560, height: 1440 });
      totals.push(shot.totalMs);
      chars = dataUrl.length;
    }
    const captures = await sw.evaluate(
      () => (self as unknown as { __captures: { ms: number; chars: number }[] }).__captures,
    );
    expect(captures).toHaveLength(5);
    // 前提：原圖真的過大，不然量到的不是重編
    for (const capture of captures) expect(capture.chars).toBeGreaterThan(MAX_CHARS);

    const rest = totals.map((total, i) => total - (captures[i]?.ms ?? NaN));
    const show = (values: number[]) =>
      `${values.map(Math.round).join('/')}ms，中位數 ${Math.round(median(values))}ms`;
    console.log(`[T084] 拍照 ${show(captures.map((c) => c.ms))}`);
    console.log(`[T084] 重編＋回傳 ${show(rest)}`);
    console.log(`[T084] 整段 ${show(totals)}；${captures[0]?.chars} → ${chars} 字元`);
    expect(median(totals)).toBeLessThanOrEqual(TIMEOUT_MS);
  } finally {
    server.closeAllConnections();
    await new Promise<void>((done) => server.close(() => done()));
  }
});
