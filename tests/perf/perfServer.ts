// T022 效能量測專用伺服器（不改 tests/e2e/server.ts）
// 同一個埠同時當 http://localhost:<port>（Dashcam 白名單）與 http://app.test:<port>（非白名單，手動錄製用）
// 路由：
//   /storm               事件風暴頁（window.__perf：start／stop／startConsole／fillWorstCase／timeFetch）
//   /api/fail?n=         500，回應約 5KB JSON（風暴用）
//   /api/ok?n=&kb=       200，回應約 1KB（或 kb 指定大小）JSON
//   /api/fail-big?n=     500，回應約 70KB JSON（有 Content-Length、小於 1MB：會被讀、再依單筆上限截斷）
//   /big/500             500 application/json，3MB chunked（沒有 Content-Length）
//   /big/200             200 text/plain，3MB chunked
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { chromium, type BrowserContext } from '@playwright/test';

/** 大 body 的大小（位元組） */
export const BIG_BODY_BYTES = 3 * 1024 * 1024;
const CHUNK_BYTES = 64 * 1024;

/** 風暴頁：只用 ES2017 語法，網頁腳本不經建置 */
const STORM_HTML = `<!doctype html>
<html lang="en">
  <head>
    <meta charset="utf-8" />
    <title>BugPack perf storm</title>
  </head>
  <body>
    <h1>BugPack perf storm</h1>
    <div id="buttons"></div>
    <div id="inputs"></div>
    <script>
      (function () {
        function pad(n, ch) {
          return new Array(n + 1).join(ch || 'x');
        }
        var BUTTONS = 10;
        var INPUTS = 10;
        var buttons = [];
        var inputs = [];
        var i;
        for (i = 0; i < BUTTONS; i++) {
          var b = document.createElement('button');
          b.type = 'button';
          b.id = 'perf-button-' + i;
          // 元素文字超過單筆上限（30 字）
          b.textContent = 'Perf storm button number ' + i + ' ' + pad(40, 'w');
          document.getElementById('buttons').appendChild(b);
          buttons.push(b);
        }
        for (i = 0; i < INPUTS; i++) {
          var f = document.createElement('input');
          f.type = 'text';
          f.id = 'perf-input-' + i;
          f.name = 'perf-input-' + i;
          document.getElementById('inputs').appendChild(f);
          inputs.push(f);
        }

        var seq = 0;
        var inflight = 0;
        var counts = { click: 0, input: 0, error: 0, fail: 0, ok: 0 };
        var timer = null;

        function track(promise) {
          inflight++;
          return promise
            .then(function (r) { return r.text(); })
            .catch(function () {})
            .then(function () { inflight--; });
        }

        function emit(kind) {
          seq++;
          switch (kind) {
            case 0:
              buttons[seq % BUTTONS].click();
              counts.click++;
              break;
            case 1: {
              var el = inputs[seq % INPUTS];
              el.value = 'storm value ' + seq + ' ' + pad(60, 'v');
              el.dispatchEvent(new Event('input', { bubbles: true }));
              counts.input++;
              break;
            }
            case 2:
              // 2KB 訊息；每筆不同，避免被去重合併
              console.error('storm error #' + seq + ' ' + pad(2048, 'e'));
              counts.error++;
              break;
            case 3:
              track(fetch('/api/fail?n=' + seq));
              counts.fail++;
              break;
            default:
              track(fetch('/api/ok?n=' + seq));
              counts.ok++;
          }
        }

        // ── T033 console heap 根因：只發 console.error 的變體（不影響上面的 start 風暴） ──
        // 第一次用到才建立，預設風暴（start）的 heap 不受影響
        var LITERAL_MESSAGE = null;
        var SHARED_PAD = null;
        var consoleTimer = null;
        var consoleSeq = 0;
        /** 依變體產生每則 console.error 的參數字串 */
        function consoleMessage(variant) {
          consoleSeq++;
          switch (variant) {
            case 'flat':
              // 已攤平：JSON 來回一次得到平面字串（不是串接字串）
              return JSON.parse(JSON.stringify('storm error #' + consoleSeq + ' ' + pad(2048, 'e')));
            case 'literal':
              // 每次同一個字串
              if (LITERAL_MESSAGE === null) LITERAL_MESSAGE = 'storm error literal ' + pad(2048, 'e');
              return LITERAL_MESSAGE;
            case 'sharedpad':
              // 串接字串，但 2KB 部分每則共用同一個字串
              if (SHARED_PAD === null) SHARED_PAD = pad(2048, 'e');
              return 'storm error #' + consoleSeq + ' ' + SHARED_PAD;
            case 'uniquepad':
              // 串接字串，2KB 部分每則是新的平面字串（真實頁面較常見：組成部分不被別處共用）
              return 'storm error #' + consoleSeq + ' ' + JSON.parse(JSON.stringify(pad(2048, 'e') + consoleSeq));
            case 'short':
              // 短訊息（約 20 字）：看每則多留的量是否跟訊息大小成正比
              return 'storm error #' + consoleSeq;
            default:
              // concat：和 start 風暴同一種寫法
              return 'storm error #' + consoleSeq + ' ' + pad(2048, 'e');
          }
        }

        /** 在 depth 層深的呼叫堆疊裡建立 Error（stack 行數超過上限 10 行） */
        function deepError(depth, message) {
          if (depth <= 0) return new Error(message);
          return deepError(depth - 1, message);
        }

        window.__perf = {
          /** 每秒 rate 筆，五種事件輪流；rate 為 0 不產生事件 */
          start: function (rate) {
            if (timer !== null || !(rate > 0)) return;
            var perTick = rate / 10;
            var acc = 0;
            var k = 0;
            timer = setInterval(function () {
              acc += perTick;
              while (acc >= 1) {
                acc -= 1;
                emit(k % 5);
                k++;
              }
            }, 100);
          },
          stop: function () {
            if (timer !== null) clearInterval(timer);
            timer = null;
            if (consoleTimer !== null) clearInterval(consoleTimer);
            consoleTimer = null;
          },
          /** T033：每秒 rate 則，只發 console.error（variant 見 consoleMessage） */
          startConsole: function (rate, variant) {
            if (consoleTimer !== null || !(rate > 0)) return;
            var perTick = rate / 10;
            var acc = 0;
            consoleTimer = setInterval(function () {
              acc += perTick;
              while (acc >= 1) {
                acc -= 1;
                console.error(consoleMessage(variant));
                counts.error++;
              }
            }, 100);
          },
          counts: function () {
            return { click: counts.click, input: counts.input, error: counts.error, fail: counts.fail, ok: counts.ok, total: seq };
          },
          /** 等所有進行中的 fetch 讀完 */
          idle: function () {
            return new Promise(function (resolve) {
              (function check() {
                if (inflight === 0) resolve();
                else setTimeout(check, 50);
              })();
            });
          },
          /**
           * 最壞情況緩衝：各分類都灌超過配額（architecture 第 5 節），各欄位到單筆上限以上。
           * 動作 200（配額 150）、console.error 60（50）、warn 40（30）、失敗 API 60（50）、成功 API 25（20）
           */
          fillWorstCase: async function () {
            var j;
            for (j = 0; j < 200; j++) {
              if (j % 2 === 0) {
                buttons[j % BUTTONS].click();
              } else {
                var field = inputs[j % INPUTS];
                field.value = 'worst value ' + j + ' ' + pad(80, 'v');
                field.dispatchEvent(new Event('input', { bubbles: true }));
              }
            }
            for (j = 0; j < 60; j++) {
              console.error('worst error #' + j + ' ' + pad(3000, 'e'), deepError(14, 'worst stack #' + j));
            }
            for (j = 0; j < 40; j++) {
              console.warn('worst warn #' + j + ' ' + pad(3000, 'w'), deepError(14, 'worst warn stack #' + j));
            }
            var urlPad = pad(2100, 'u');
            var headers = { Authorization: 'Bearer ' + pad(2100, 'a') };
            for (var h = 0; h < 6; h++) headers['x-perf-' + h] = pad(2100, 'h');
            var body = JSON.stringify({ email: 'someone@example.com', note: pad(6000, 'b') });
            var all = [];
            for (j = 0; j < 60; j++) {
              all.push(
                fetch('/api/fail-big?n=' + j + '&pad=' + urlPad, {
                  method: 'POST',
                  headers: Object.assign({ 'Content-Type': 'application/json' }, headers),
                  body: body,
                })
                  .then(function (r) { return r.text(); })
                  .catch(function () {}),
              );
            }
            for (j = 0; j < 25; j++) {
              all.push(
                fetch('/api/ok?kb=2&n=' + j + '&pad=' + urlPad, { headers: headers })
                  .then(function (r) { return r.text(); })
                  .catch(function () {}),
              );
            }
            await Promise.all(all);
            // 等背景讀 body、輸入合併計時器、bridge 傳遞都結束
            await new Promise(function (resolve) { setTimeout(resolve, 1000); });
            return true;
          },
          /** fetch 到 text() 完成的時間（毫秒） */
          timeFetch: async function (path) {
            var t0 = performance.now();
            var response = await fetch(path);
            var text = await response.text();
            return { ms: performance.now() - t0, status: response.status, length: text.length };
          },
        };
      })();
    </script>
  </body>
</html>
`;

/** 帶一些會被遮蔽的內容（email、JWT 形狀），讓遮蔽引擎也有事做 */
function jsonOfSize(bytes: number, extra: Record<string, unknown>): string {
  const base = {
    ...extra,
    email: 'perf.user@example.com',
    token: 'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiJwZXJmIn0.c2lnbmF0dXJl',
  };
  const head = JSON.stringify(base);
  const padLength = Math.max(0, bytes - head.length - 10);
  return JSON.stringify({ ...base, pad: 'p'.repeat(padLength) });
}

function sendJson(res: ServerResponse, status: number, text: string): void {
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(text),
  });
  res.end(text);
}

/** 不給 Content-Length，Node 會用 chunked 傳輸；每塊 64KB，遵守 backpressure */
function sendChunked(res: ServerResponse, status: number, contentType: string, total: number): void {
  res.writeHead(status, { 'Content-Type': contentType });
  const isJson = contentType.startsWith('application/json');
  const head = Buffer.from(isJson ? '{"error":"big body","pad":"' : '');
  const tail = Buffer.from(isJson ? '"}' : '');
  const filler = Buffer.alloc(CHUNK_BYTES, 'a');
  let remaining = total - head.length - tail.length;
  if (head.length > 0) res.write(head);
  const pump = (): void => {
    while (remaining > 0) {
      const size = Math.min(CHUNK_BYTES, remaining);
      remaining -= size;
      if (!res.write(filler.subarray(0, size))) {
        res.once('drain', pump);
        return;
      }
    }
    res.end(tail);
  };
  pump();
}

function handle(req: IncomingMessage, res: ServerResponse): void {
  const url = new URL(req.url ?? '/', 'http://localhost');
  req.resume();
  req.on('end', () => {
    const n = url.searchParams.get('n');
    switch (url.pathname) {
      case '/api/fail':
        sendJson(res, 500, jsonOfSize(5 * 1024, { error: 'perf storm failure', n }));
        return;
      case '/api/ok': {
        const kb = Number(url.searchParams.get('kb') ?? '1');
        sendJson(res, 200, jsonOfSize(Math.max(1, kb) * 1024, { ok: true, n }));
        return;
      }
      case '/api/fail-big':
        sendJson(res, 500, jsonOfSize(70 * 1024, { error: 'perf worst-case failure', n }));
        return;
      case '/big/500':
        sendChunked(res, 500, 'application/json; charset=utf-8', BIG_BODY_BYTES);
        return;
      case '/big/200':
        sendChunked(res, 200, 'text/plain; charset=utf-8', BIG_BODY_BYTES);
        return;
      case '/favicon.ico':
        res.writeHead(204);
        res.end();
        return;
      default:
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
        res.end(STORM_HTML);
    }
  });
}

export interface PerfServer {
  port: number;
  /** 白名單網域（localhost）：Dashcam */
  localUrl(path?: string): string;
  /** 非白名單網域（app.test）：手動錄製 */
  testUrl(path?: string): string;
  close(): Promise<void>;
}

/** T033 console.error 參數字串變體（風暴頁 startConsole） */
export const CONSOLE_VARIANTS = ['concat', 'flat', 'literal', 'sharedpad', 'uniquepad', 'short'] as const;
export type ConsoleVariant = (typeof CONSOLE_VARIANTS)[number];

/** 風暴頁的 window.__perf（型別給 page.evaluate 用） */
export interface PerfApi {
  start(rate: number): void;
  stop(): void;
  startConsole(rate: number, variant: ConsoleVariant): void;
  counts(): { click: number; input: number; error: number; fail: number; ok: number; total: number };
  idle(): Promise<void>;
  fillWorstCase(): Promise<boolean>;
  timeFetch(path: string): Promise<{ ms: number; status: number; length: number }>;
}
export type PerfWindow = { __perf: PerfApi };

// ── 量測共用工具（perf 各檔共用；相關檔案只限本卡清單，所以放在這裡） ──

/** 量測產出目錄（worktree 內 .claude/shots/t022/） */
export const OUT_DIR = resolve(import.meta.dirname, '../../.claude/shots/t022');

export function writeResult(name: string, data: unknown, dir: string = OUT_DIR): void {
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, name), `${JSON.stringify(data, null, 2)}\n`, 'utf8');
}

export function median(values: readonly number[]): number {
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  if (sorted.length === 0) return Number.NaN;
  return sorted.length % 2 === 1 ? sorted[mid]! : (sorted[mid - 1]! + sorted[mid]!) / 2;
}

export function maxOf(values: readonly number[]): number {
  return values.reduce((a, b) => Math.max(a, b), Number.NEGATIVE_INFINITY);
}

export const MB = 1024 * 1024;

/**
 * 正式量測 6 分鐘（D003 第 20 項：增長取第 4～6 分鐘）；快速版 PERF_MINUTES=1。
 * 每 30 秒取樣一次，非 0.5 的倍數會讓取樣點對不上（例如結束點不在 30 秒格線上），直接丟錯。
 */
export function perfMinutes(): number {
  const value = Number(process.env.PERF_MINUTES ?? '6');
  if (!Number.isFinite(value) || value <= 0) return 6;
  if (!Number.isInteger(value * 2)) {
    throw new Error(`PERF_MINUTES 需為 0.5 的倍數（每 30 秒取樣一次），收到 ${process.env.PERF_MINUTES}`);
  }
  return value;
}

/** 每秒事件數；鑑別力驗證可設 0 */
export function perfRate(): number {
  const value = Number(process.env.PERF_RATE ?? '30');
  return Number.isFinite(value) && value >= 0 ? value : 30;
}

/** 對照組：同樣的 headless Chromium，但不載入擴充功能 */
export function launchWithoutExtension(userDataDir: string): Promise<BrowserContext> {
  return chromium.launchPersistentContext(userDataDir, {
    channel: 'chromium',
    headless: true,
    args: ['--host-resolver-rules=MAP *.test 127.0.0.1', '--lang=en'],
  });
}

export async function startPerfServer(): Promise<PerfServer> {
  // 最壞情況請求帶多個 2KB header，放寬預設 16KB 的 header 上限
  const server: Server = createServer({ maxHeaderSize: 64 * 1024 }, handle);
  await new Promise<void>((resolve) => server.listen(0, resolve));
  const { port } = server.address() as AddressInfo;
  return {
    port,
    localUrl: (path = '/') => `http://localhost:${port}${path}`,
    testUrl: (path = '/') => `http://app.test:${port}${path}`,
    close: () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections();
        server.close(() => resolve());
      }),
  };
}
