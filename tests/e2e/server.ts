// E2E 測試伺服器：一般頁＋500 API＋GraphQL 200 錯誤＋帶 Authorization 的請求
// 同一個埠同時當 http://localhost:<port>（白名單）與 http://app.test:<port>（非白名單，靠 host-resolver-rules 指回本機）
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';

/** 測試用的假機密：同時放在 Authorization header、URL query 與回應 body */
export const SECRET_TOKEN = 'abc.def.ghi';

/** T060 登入情境：業務錯誤訊息裡的 Email（輸出中須被遮） */
export const LOGIN_EMAIL = 'alice@example.test';
/** T060 登入情境：第二次登入成功回傳的假 access_token（輸出中須被遮） */
export const LOGIN_ACCESS_TOKEN = 'atk_E2Efake_9Xq4Lm7Pz2Rw5Nb8';
/** T060 頂層 err 格式的業務錯誤訊息 */
export const LEGACY_ERR_MESSAGE = 'E2E legacy login rejected';

const PAGE_HTML = `<!doctype html>
<html lang="en">
  <head>
    <meta charset="utf-8" />
    <title>BugPack E2E page</title>
    <script>
      // 網頁自己的監聽：記下收到的每一則 window message 與 keydown，供測試檢查
      window.__messages = [];
      window.addEventListener('message', function (event) {
        var data;
        try {
          data = JSON.parse(JSON.stringify(event.data));
        } catch (e) {
          data = String(event.data);
        }
        window.__messages.push(data);
      });
      window.__keys = [];
      window.addEventListener('keydown', function (event) { window.__keys.push(event.key); }, true);
    </script>
  </head>
  <body>
    <h1>BugPack E2E page</h1>
    <button id="boom" type="button">Trigger error</button>
    <button id="gql" type="button">GraphQL error</button>
    <button id="auth" type="button">Auth request</button>
    <button id="push" type="button">Push state</button>
    <button id="login" type="button">Login flow</button>
    <button id="legacy-login" type="button">Legacy login</button>
    <input id="nickname" name="nickname" type="text" />
    <script>
      var count = 0;
      function done(name) {
        document.body.setAttribute('data-done', name);
      }
      document.getElementById('boom').addEventListener('click', async function () {
        count += 1;
        var n = count;
        try { await fetch('/api/fail?n=' + n); } catch (e) {}
        console.error('E2E console boom #' + n);
        done('boom' + n);
      });
      document.getElementById('gql').addEventListener('click', async function () {
        try {
          await fetch('/api/graphql', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ query: '{ me { id } }' }),
          });
        } catch (e) {}
        done('gql');
      });
      document.getElementById('auth').addEventListener('click', async function () {
        try {
          await fetch('/api/secret?token=${SECRET_TOKEN}', {
            headers: { Authorization: 'Bearer ${SECRET_TOKEN}' },
          });
        } catch (e) {}
        done('auth');
      });
      document.getElementById('push').addEventListener('click', function () {
        history.pushState({}, '', '/pushed/route');
        done('push');
      });
      // T060：老闆回報的登入情境，整段都是 HTTP 200（沒有任何 HTTP 失敗）
      document.getElementById('login').addEventListener('click', async function () {
        var json = { 'Content-Type': 'application/json' };
        try {
          await fetch('/api/profile');
          await fetch('/api/login', {
            method: 'POST',
            headers: json,
            body: JSON.stringify({ email: '${LOGIN_EMAIL}', password: 'wrong-pass' }),
          });
          await fetch('/api/login2', {
            method: 'POST',
            headers: json,
            body: JSON.stringify({ email: '${LOGIN_EMAIL}', password: 'right-pass' }),
          });
        } catch (e) {}
        done('login');
      });
      // T060：頂層 err 欄位格式的業務錯誤（HTTP 200）
      document.getElementById('legacy-login').addEventListener('click', async function () {
        try {
          await fetch('/api/legacy-login', { method: 'POST', body: 'user=bob' });
        } catch (e) {}
        done('legacy-login');
      });
    </script>
  </body>
</html>
`;

function sendJson(res: ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' });
  res.end(JSON.stringify(body));
}

function handle(req: IncomingMessage, res: ServerResponse): void {
  const url = new URL(req.url ?? '/', 'http://localhost');
  // 把請求 body 讀完再回應（POST 不讀完有些環境會重設連線）
  req.resume();
  req.on('end', () => {
    switch (url.pathname) {
      case '/api/fail':
        sendJson(res, 500, { error: 'E2E server exploded', n: url.searchParams.get('n') });
        return;
      case '/api/graphql':
        sendJson(res, 200, { errors: [{ message: 'E2E field me failed' }], data: null });
        return;
      case '/api/secret':
        sendJson(res, 500, { error: 'denied', token: SECRET_TOKEN });
        return;
      case '/api/profile':
        sendJson(res, 200, { code: 0, data: { id: 7, nickname: 'Alice' } });
        return;
      case '/api/login':
        sendJson(res, 200, { code: 1001, message: `Wrong password for ${LOGIN_EMAIL}`, data: null });
        return;
      case '/api/login2':
        sendJson(res, 200, { code: 0, data: { access_token: LOGIN_ACCESS_TOKEN } });
        return;
      case '/api/legacy-login':
        sendJson(res, 200, { err: 1, errmsg: LEGACY_ERR_MESSAGE });
        return;
      case '/favicon.ico':
        res.writeHead(204);
        res.end();
        return;
      default:
        // 其餘路徑（含 pushState 後重新整理）一律回測試頁
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
        res.end(PAGE_HTML);
    }
  });
}

export interface TestServer {
  port: number;
  /** 白名單網域（localhost）的網址 */
  localUrl(path?: string): string;
  /** 非白名單網域（app.test）的網址 */
  testUrl(path?: string): string;
  close(): Promise<void>;
}

export async function startTestServer(): Promise<TestServer> {
  const server: Server = createServer(handle);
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
