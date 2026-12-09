// T021 陷阱回歸 E2E 專用測試伺服器（介面照 server.ts 的 TestServer：localUrl／testUrl／close）
// 同一個埠同時當 http://localhost:<port>（白名單）與 http://app.test:<port>（非白名單）
// 頁面：/csp（嚴格 CSP）、/rem（62.5%）、/sse、/big、/clip（clipboard-write=()）、/form → /form-done
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import type { TestServer } from './server.ts';

/** /csp 頁的 console.error 訊息 */
export const CSP_CONSOLE_MESSAGE = 'T021 csp page console boom';
/** SSE 每則訊息的內容前綴（全文不得出現） */
export const SSE_MARKER = 'sse-payload-zebra';
export const SSE_COUNT = 5;
/** /form 的密碼值（pack 與 preview 全文不得出現） */
export const FORM_PASSWORD = 'hunter2-form';

/** 大檔大小（位元組） */
export const BIG_OK_BYTES = 3 * 1024 * 1024;
export const BIG_FAIL_BYTES = 2 * 1024 * 1024;

/**
 * 只給鑑別力驗證用（臨時改 spec 把案例弄壞、確認會失敗後還原）；
 * 正式案例（traps.spec.ts 的 test.extend）不准帶任何參數，一律 startTrapServer()。
 */
export interface TrapServerOptions {
  /** /csp 不送 CSP header */
  noCspHeader?: boolean;
  /** SSE 每則間隔（毫秒），預設 200 */
  sseIntervalMs?: number;
  /** /form 的密碼欄位型別，預設 password */
  passwordType?: string;
  /** /api/big-fail 帶 Content-Length（會整個略過不讀） */
  bigFailWithLength?: boolean;
}

/**
 * 產生剛好 size 位元組的 JSON（ASCII），結尾固定為 `"tail":"END"}`。
 * 頁面以長度、最後一字元、JSON.parse 與 tail 欄位驗證完整收到
 */
export function bigJson(size: number, label: string): string {
  const head = `{"error":"${label}","pad":"`;
  const tail = '","tail":"END"}';
  const padLength = size - head.length - tail.length;
  return head + 'x'.repeat(padLength) + tail;
}

const HTML_HEAD = (title: string, extra = '') => `<!doctype html>
<html lang="en">
  <head>
    <meta charset="utf-8" />
    <title>${title}</title>
    ${extra}
  </head>`;

// ── /csp：外部腳本，不可 inline ──
const CSP_HTML = `${HTML_HEAD('T021 CSP page', '<script src="/csp.js"></script>')}
  <body>
    <h1>T021 CSP page</h1>
    <p id="status">loading</p>
  </body>
</html>
`;

const CSP_JS = `// 最早註冊：記下所有 CSP 違規
window.__cspViolations = [];
document.addEventListener('securitypolicyviolation', function (event) {
  window.__cspViolations.push({
    directive: event.violatedDirective,
    blocked: event.blockedURI,
    sample: event.sample,
  });
});
window.addEventListener('DOMContentLoaded', async function () {
  try { await fetch('/api/fail?from=csp'); } catch (e) {}
  console.error(${JSON.stringify(CSP_CONSOLE_MESSAGE)});
  document.body.setAttribute('data-done', 'csp');
});
`;

// ── /rem：62.5% 宿主頁＋失敗請求按鈕 ──
const REM_HTML = `${HTML_HEAD('T021 rem page', '<style>html { font-size: 62.5%; } body { font-size: 1.4rem; }</style>')}
  <body>
    <h1>T021 rem page</h1>
    <button id="boom" type="button">Trigger error</button>
    <script>
      document.getElementById('boom').addEventListener('click', async function () {
        try { await fetch('/api/fail?from=rem'); } catch (e) {}
        console.error('T021 rem console boom');
        document.body.setAttribute('data-done', 'boom');
      });
    </script>
  </body>
</html>
`;

// ── /sse：EventSource 與 fetch 串流兩邊都要收齊 ──
const SSE_HTML = `${HTML_HEAD('T021 SSE page')}
  <body>
    <h1>T021 SSE page</h1>
    <p>EventSource: <span id="es-count">0</span></p>
    <p>fetch stream: <span id="fetch-count">0</span></p>
    <button id="boom" type="button">Trigger error</button>
    <script>
      var TOTAL = ${SSE_COUNT};
      var esCount = 0;
      var fetchCount = 0;
      function check() {
        document.getElementById('es-count').textContent = String(esCount);
        document.getElementById('fetch-count').textContent = String(fetchCount);
        if (esCount === TOTAL && fetchCount === TOTAL) document.body.setAttribute('data-done', 'sse');
      }
      var es = new EventSource('/api/sse?via=es');
      es.onmessage = function (event) {
        if (event.data.indexOf(${JSON.stringify(SSE_MARKER)}) === 0) esCount += 1;
        // 伺服器送完就關，避免 EventSource 自動重連重新計數
        if (esCount >= TOTAL) es.close();
        check();
      };
      (async function () {
        var res = await fetch('/api/sse?via=fetch');
        var reader = res.body.getReader();
        var decoder = new TextDecoder();
        var buffer = '';
        for (;;) {
          var chunk = await reader.read();
          if (chunk.done) break;
          buffer += decoder.decode(chunk.value, { stream: true });
          var parts = buffer.split('\\n\\n');
          buffer = parts.pop();
          for (var i = 0; i < parts.length; i++) {
            if (parts[i].indexOf('data: ' + ${JSON.stringify(SSE_MARKER)}) === 0) fetchCount += 1;
          }
          check();
        }
      })();
      document.getElementById('boom').addEventListener('click', async function () {
        try { await fetch('/api/fail?from=sse'); } catch (e) {}
        console.error('T021 sse console boom');
        document.body.setAttribute('data-done', 'boom');
      });
    </script>
  </body>
</html>
`;

// ── /big：依序 fetch 三個大檔，比對長度、最後一字元、tail 欄位 ──
const BIG_HTML = `${HTML_HEAD('T021 big page')}
  <body>
    <h1>T021 big page</h1>
    <script>
      window.__bigResults = [];
      (async function () {
        var targets = [
          { path: '/api/big-cl', size: ${BIG_OK_BYTES} },
          { path: '/api/big-chunked', size: ${BIG_OK_BYTES} },
          { path: '/api/big-fail', size: ${BIG_FAIL_BYTES} },
        ];
        for (var i = 0; i < targets.length; i++) {
          var t = targets[i];
          var result = { path: t.path, expected: t.size };
          try {
            var res = await fetch(t.path);
            var text = await res.text();
            result.status = res.status;
            result.length = text.length;
            result.last = text.charAt(text.length - 1);
            result.contentLength = res.headers.get('content-length');
            result.tail = JSON.parse(text).tail;
          } catch (e) {
            result.error = String(e);
          }
          window.__bigResults.push(result);
        }
        document.body.setAttribute('data-done', 'big');
      })();
    </script>
  </body>
</html>
`;

// ── /clip：Permissions-Policy: clipboard-write=() ──
const CLIP_HTML = `${HTML_HEAD('T021 clipboard page')}
  <body>
    <h1>T021 clipboard page</h1>
    <button id="boom" type="button">Trigger error</button>
    <script>
      document.getElementById('boom').addEventListener('click', async function () {
        try { await fetch('/api/fail?from=clip'); } catch (e) {}
        console.error('T021 clip console boom');
        document.body.setAttribute('data-done', 'boom');
      });
    </script>
  </body>
</html>
`;

const formHtml = (passwordType: string) => `${HTML_HEAD('T021 form page')}
  <body>
    <h1>T021 form page</h1>
    <form id="login" method="post" action="/form-done">
      <label>Nickname <input id="nickname" name="nickname" type="text" /></label>
      <!-- id／name 刻意不含 password 字樣：遮蔽只能靠 type=password 判定，改 type=text 鑑別力驗證才會失敗 -->
      <label>Password <input id="field-b" name="field_b" type="${passwordType}" /></label>
      <button id="submit" type="submit">Sign in</button>
    </form>
  </body>
</html>
`;

const FORM_DONE_HTML = `${HTML_HEAD('T021 form done')}
  <body>
    <h1>T021 form done</h1>
  </body>
</html>
`;

/** 其他路徑（例如讀剪貼簿用的分頁）：沒有任何特殊 header 的一般頁 */
const PLAIN_HTML = `${HTML_HEAD('T021 plain page')}
  <body>
    <h1>T021 plain page</h1>
  </body>
</html>
`;

function sendHtml(res: ServerResponse, html: string, headers: Record<string, string> = {}): void {
  res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', ...headers });
  res.end(html);
}

/** 不帶 Content-Length、分多塊寫出（Node 會自動用 chunked） */
function sendChunked(res: ServerResponse, status: number, body: string): void {
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' });
  const chunkSize = 64 * 1024;
  let offset = 0;
  const writeNext = (): void => {
    while (offset < body.length) {
      const chunk = body.slice(offset, offset + chunkSize);
      offset += chunkSize;
      if (!res.write(chunk)) {
        res.once('drain', writeNext);
        return;
      }
    }
    res.end();
  };
  writeNext();
}

function sendSse(res: ServerResponse, intervalMs: number): void {
  res.writeHead(200, {
    'Content-Type': 'text/event-stream; charset=utf-8',
    'Cache-Control': 'no-cache',
    Connection: 'keep-alive',
  });
  // 先送註解行讓瀏覽器立刻拿到 header
  res.write(': open\n\n');
  let sent = 0;
  const timer = setInterval(() => {
    sent += 1;
    res.write(`data: ${SSE_MARKER}-${sent}\n\n`);
    if (sent >= SSE_COUNT) {
      clearInterval(timer);
      res.end();
    }
  }, intervalMs);
  res.on('close', () => clearInterval(timer));
}

function createHandler(options: TrapServerOptions) {
  const bigOk = bigJson(BIG_OK_BYTES, 'big ok payload');
  const bigFail = bigJson(BIG_FAIL_BYTES, 'T021 big failure');
  return (req: IncomingMessage, res: ServerResponse): void => {
    const url = new URL(req.url ?? '/', 'http://localhost');
    // 把請求 body 讀完再回應（表單 POST 不讀完有些環境會重設連線）
    req.resume();
    req.on('end', () => {
      switch (url.pathname) {
        case '/csp':
          sendHtml(
            res,
            CSP_HTML,
            options.noCspHeader
              ? {}
              : {
                  'Content-Security-Policy':
                    "default-src 'self'; script-src 'self'; style-src 'self'; connect-src 'self'",
                },
          );
          return;
        case '/csp.js':
          res.writeHead(200, { 'Content-Type': 'text/javascript; charset=utf-8' });
          res.end(CSP_JS);
          return;
        case '/rem':
          sendHtml(res, REM_HTML);
          return;
        case '/sse':
          sendHtml(res, SSE_HTML);
          return;
        case '/api/sse':
          sendSse(res, options.sseIntervalMs ?? 200);
          return;
        case '/big':
          sendHtml(res, BIG_HTML);
          return;
        case '/api/big-cl':
          res.writeHead(200, {
            'Content-Type': 'application/json; charset=utf-8',
            'Content-Length': String(Buffer.byteLength(bigOk)),
          });
          res.end(bigOk);
          return;
        case '/api/big-chunked':
          sendChunked(res, 200, bigOk);
          return;
        case '/api/big-fail':
          if (options.bigFailWithLength) {
            res.writeHead(500, {
              'Content-Type': 'application/json; charset=utf-8',
              'Content-Length': String(Buffer.byteLength(bigFail)),
            });
            res.end(bigFail);
          } else {
            sendChunked(res, 500, bigFail);
          }
          return;
        case '/clip':
          sendHtml(res, CLIP_HTML, { 'Permissions-Policy': 'clipboard-write=()' });
          return;
        case '/form':
          sendHtml(res, formHtml(options.passwordType ?? 'password'));
          return;
        case '/form-done':
          sendHtml(res, FORM_DONE_HTML);
          return;
        case '/api/fail':
          res.writeHead(500, { 'Content-Type': 'application/json; charset=utf-8' });
          res.end(JSON.stringify({ error: 'T021 trap exploded', from: url.searchParams.get('from') }));
          return;
        case '/favicon.ico':
          res.writeHead(204);
          res.end();
          return;
        default:
          sendHtml(res, PLAIN_HTML);
      }
    });
  };
}

export async function startTrapServer(options: TrapServerOptions = {}): Promise<TestServer> {
  const server: Server = createServer(createHandler(options));
  // 不指定 host：IPv4／IPv6 loopback 都收（localhost 可能解析成任一個）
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
