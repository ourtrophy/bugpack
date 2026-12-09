// T068 商店截圖用的示範頁伺服器（獨立於 tests/e2e/server.ts，不共用、不修改它）
// - 虛構的「Demo Shop」結帳頁，內容全為假資料（R028 第 2 節 A）：
//   人名 Alex Rivera、Email 一律 @example.test、token 為明顯假的 demo_fake_token_…
// - 網址走 http://localhost:<port>/checkout（Dashcam 預設網域），不使用任何真實網域
// - 頁面不得出現任何真實品牌名稱、商標或 logo
// - 情境：載入時 POST /api/session（回應含 Email 與 session_token → 遮蔽）、
//   Apply → POST /api/coupon（HTTP 200＋code 40102 → 疑似業務錯誤）、
//   Place Order → POST /api/checkout（HTTP 500）＋ console.error(Error)（含 stack）
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';

export const DEMO_NAME = 'Alex Rivera';
export const DEMO_EMAIL = 'alex.rivera@example.test';
export const DEMO_PROMO = 'SAVE20';
export const DEMO_TOKEN = 'demo_fake_token_9f3a8c2b1e7d406a';

const PAGE_HTML = `<!doctype html>
<html lang="en">
  <head>
    <meta charset="utf-8" />
    <title>Checkout · Demo Shop</title>
    <style>
      * { box-sizing: border-box; }
      html, body { margin: 0; }
      body {
        background: #F8FAFC;
        color: #334155;
        font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, 'Helvetica Neue', Arial, sans-serif;
        font-size: 14px;
        line-height: 20px;
        min-height: 100vh;
      }
      /* 重拍穩定：輸入框不顯示閃爍游標 */
      input { caret-color: transparent; }
      .nav {
        height: 52px; background: #FFFFFF; border-bottom: 1px solid #E2E8F0;
        padding: 0 48px; display: flex; align-items: center; justify-content: space-between;
      }
      .brand { display: flex; align-items: center; gap: 10px; color: #0F172A; font-weight: 600; font-size: 15px; }
      .brand-mark { width: 20px; height: 20px; border-radius: 5px; background: #E2E8F0; }
      .nav-links { display: flex; gap: 28px; color: #64748B; font-size: 14px; }
      .main {
        /* 48 + 740 + 72 = 860：右欄從抽屜左緣（x=860）開始，抽屜開啟時完整蓋住右欄、不留殘片 */
        padding: 24px 48px; display: grid; grid-template-columns: 740px 372px; column-gap: 72px;
        align-items: start;
      }
      .heading { display: flex; align-items: baseline; justify-content: space-between; margin: 0 0 16px; }
      .heading h1 { margin: 0; font-size: 20px; line-height: 28px; font-weight: 600; color: #0F172A; }
      .muted { color: #64748B; font-size: 13px; }
      .card {
        background: #FFFFFF; border: 1px solid #E2E8F0; border-radius: 8px; padding: 20px 24px;
        margin-bottom: 16px;
      }
      .card h2 { margin: 0 0 14px; font-size: 15px; line-height: 22px; font-weight: 600; color: #0F172A; }
      .row { display: flex; gap: 16px; }
      .field { flex: 1; display: flex; flex-direction: column; gap: 6px; margin-bottom: 14px; }
      .field:last-child { margin-bottom: 0; }
      label { font-size: 13px; color: #64748B; }
      input {
        height: 38px; border: 1px solid #CBD5E1; border-radius: 6px; padding: 0 12px;
        font: inherit; color: #0F172A; background: #FFFFFF; outline: none;
      }
      .promo { display: flex; gap: 10px; }
      .promo input { flex: 1; }
      button { font: inherit; cursor: pointer; outline: none; }
      .btn-secondary {
        height: 38px; padding: 0 18px; border-radius: 6px; background: #FFFFFF;
        border: 1px solid #CBD5E1; color: #334155; font-weight: 500;
      }
      .btn-primary {
        height: 40px; padding: 0 22px; border-radius: 6px; background: #334155;
        border: 1px solid #334155; color: #FFFFFF; font-weight: 600;
      }
      .item { display: flex; align-items: center; gap: 14px; padding: 10px 0; border-bottom: 1px solid #F1F5F9; }
      .thumb { width: 36px; height: 36px; border-radius: 6px; background: #F1F5F9; flex: none; }
      .item-name { flex: 1; color: #0F172A; }
      .item-qty { color: #64748B; font-size: 13px; width: 64px; }
      .item-price { width: 72px; text-align: right; color: #0F172A; }
      .actions { display: flex; align-items: center; justify-content: space-between; gap: 16px; margin-top: 16px; min-height: 40px; }
      .error {
        visibility: hidden; background: #FEF2F2; border: 1px solid #FECACA; color: #991B1B;
        font-size: 13px; border-radius: 6px; padding: 7px 12px;
      }
      .error[data-visible='true'] { visibility: visible; }
      .coupon-msg { margin-top: 8px; min-height: 18px; font-size: 13px; color: #64748B; }
      .sum-row { display: flex; justify-content: space-between; padding: 6px 0; }
      .sum-total { border-top: 1px solid #E2E8F0; margin-top: 6px; padding-top: 12px; font-weight: 600; color: #0F172A; }
      .demo-note { margin-top: 14px; font-size: 12px; color: #64748B; }
    </style>
  </head>
  <body>
    <header class="nav">
      <div class="brand"><span class="brand-mark"></span>Demo Shop</div>
      <nav class="nav-links"><span>Catalog</span><span>Orders</span><span>Cart (3)</span></nav>
    </header>
    <main class="main">
      <section>
        <div class="heading"><h1>Checkout</h1><span class="muted">Order #DS-2048</span></div>
        <div class="card">
          <h2>Customer &amp; Promo</h2>
          <div class="row">
            <div class="field"><label for="name">Full name</label><input id="name" name="fullName" type="text" autocomplete="off" /></div>
            <div class="field"><label for="email">Email</label><input id="email" name="email" type="email" autocomplete="off" /></div>
          </div>
          <div class="field">
            <label for="promo">Promo code</label>
            <div class="promo">
              <input id="promo" name="promoCode" type="text" autocomplete="off" />
              <button id="apply" class="btn-secondary" type="button">Apply</button>
            </div>
            <div id="coupon-msg" class="coupon-msg"></div>
          </div>
        </div>
        <div class="card">
          <h2>Items</h2>
          <div class="item"><span class="thumb"></span><span class="item-name">Mechanical Keycap Set</span><span class="item-qty">Qty 1</span><span class="item-price">$48.00</span></div>
          <div class="item"><span class="thumb"></span><span class="item-name">Desk Cable Organizer</span><span class="item-qty">Qty 2</span><span class="item-price">$38.00</span></div>
          <div class="actions">
            <div id="error" class="error" data-visible="false">Checkout failed (500). Please try again.</div>
            <button id="place" class="btn-primary" type="button">Place Order</button>
          </div>
        </div>
      </section>
      <aside>
        <div class="card">
          <h2>Order Summary</h2>
          <div class="sum-row"><span>Subtotal</span><span>$86.00</span></div>
          <div class="sum-row"><span>Shipping</span><span>$6.00</span></div>
          <div class="sum-row sum-total"><span>Total</span><span>$92.00</span></div>
          <div class="demo-note">Demo environment — test data only</div>
        </div>
      </aside>
    </main>
    <script>
      var json = { 'Content-Type': 'application/json' };
      function done(name) { document.body.setAttribute('data-done', name); }
      // 載入時建立工作階段：回應含 Email 與 session_token（截圖要看到遮蔽標籤）
      fetch('/api/session', {
        method: 'POST',
        headers: json,
        body: JSON.stringify({ email: '${DEMO_EMAIL}', cart: 'DS-2048' }),
      }).then(function (r) { return r.json(); }).then(function () { done('session'); }, function () { done('session'); });
      document.getElementById('apply').addEventListener('click', async function () {
        try {
          var res = await fetch('/api/coupon', {
            method: 'POST',
            headers: json,
            body: JSON.stringify({ code: document.getElementById('promo').value }),
          });
          var data = await res.json();
          document.getElementById('coupon-msg').textContent = data.message || '';
        } catch (e) {}
        done('apply');
      });
      document.getElementById('place').addEventListener('click', async function () {
        try {
          var res = await fetch('/api/checkout', {
            method: 'POST',
            headers: json,
            body: JSON.stringify({ order: 'DS-2048', total: 92 }),
          });
          if (!res.ok) {
            console.error(new Error('Checkout submit failed: HTTP ' + res.status));
            document.getElementById('error').setAttribute('data-visible', 'true');
          }
        } catch (e) {}
        done('place');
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
  // 把請求 body 讀完再回應（POST 不讀完某些環境會重設連線）
  req.resume();
  req.on('end', () => {
    switch (url.pathname) {
      case '/api/session':
        sendJson(res, 200, {
          code: 0,
          data: { user: DEMO_NAME, email: DEMO_EMAIL, session_token: DEMO_TOKEN },
        });
        return;
      case '/api/coupon':
        sendJson(res, 200, { code: 40102, message: 'Coupon expired for this tier' });
        return;
      case '/api/checkout':
        sendJson(res, 500, { error: 'Payment step unavailable', order: 'DS-2048' });
        return;
      case '/favicon.ico':
        res.writeHead(204);
        res.end();
        return;
      default:
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
        res.end(PAGE_HTML);
    }
  });
}

export interface DemoServer {
  port: number;
  /** 示範結帳頁網址（localhost，Dashcam 預設網域） */
  checkoutUrl: string;
  close(): Promise<void>;
}

/** 固定埠：抽屜頁首會顯示 localhost:<port>，固定才能讓重拍結果一致；被占用時退回隨機埠 */
export const DEMO_PORT = 47068;

function listen(server: Server, port: number, host: string): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    const onError = (error: Error) => {
      server.off('listening', onListening);
      reject(error);
    };
    const onListening = () => {
      server.off('error', onError);
      resolve();
    };
    server.once('error', onError);
    server.once('listening', onListening);
    server.listen(port, host);
  });
}

function closeServer(server: Server): Promise<void> {
  if (!server.listening) return Promise.resolve();
  return new Promise<void>((resolve) => {
    server.closeAllConnections();
    server.close(() => resolve());
  });
}

/**
 * 只綁 loopback（不對外網卡開埠）：localhost 可能解析成 127.0.0.1 或 ::1，兩個都綁同一個埠。
 * 系統沒有 IPv6（EADDRNOTAVAIL）時只綁 IPv4——那種環境 localhost 也不會解析成 ::1。
 */
export async function startDemoServer(): Promise<DemoServer> {
  for (const candidate of [DEMO_PORT, 0]) {
    const v4: Server = createServer(handle);
    const v6: Server = createServer(handle);
    try {
      await listen(v4, candidate, '127.0.0.1');
    } catch {
      continue;
    }
    const { port } = v4.address() as AddressInfo;
    try {
      await listen(v6, port, '::1');
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EADDRNOTAVAIL') {
        // ::1 這個埠被占用：換下一個候選埠（兩邊都要能連）
        await closeServer(v4);
        continue;
      }
    }
    return {
      port,
      checkoutUrl: `http://localhost:${port}/checkout`,
      close: async () => {
        await Promise.all([closeServer(v4), closeServer(v6)]);
      },
    };
  }
  throw new Error('示範頁伺服器找不到可用的 loopback 埠');
}
