// Popup 狀態判斷（T012，screens.md S1）：純函式，A～G 各有案例與優先順序
import { describe, expect, it } from 'vitest';
import {
  blockedReason,
  decidePopupState,
  domainParamOf,
  enableFirstMatchingDomain,
  findNavigationPending,
  findRetrievedNavigation,
  formatClock,
  hostOf,
  matchingDomains,
  splitDuration,
  type PendingLike,
  type PopupInput,
} from '../src/popup/state.ts';
import { DEFAULT_SETTINGS, type DashcamDomain } from '../src/types/index.ts';

const TAB = 7;
const NOW = 1_800_000_000_000;
const TTL = 30 * 60_000;

const LOCAL = '*://localhost/*';
const CUSTOM = 'https://staging.example.com/*';

const domains = (...extra: DashcamDomain[]): DashcamDomain[] => [
  ...DEFAULT_SETTINGS.dashcamDomains.map((domain) => ({ ...domain })),
  ...extra,
];

const pack = (patch: Partial<PendingLike> = {}): PendingLike => ({
  packId: 'p1',
  tabId: TAB,
  kind: 'navigation',
  createdAt: NOW - 5_000,
  meta: { startedAt: NOW - 70_000, endedAt: NOW - 5_000 },
  ...patch,
});

/** 預設：localhost 白名單分頁、已注入並記錄中 → 狀態 A */
const input = (patch: Partial<PopupInput> = {}): PopupInput => ({
  tabId: TAB,
  url: 'http://localhost:3000/cart',
  domains: domains(),
  granted: [LOCAL],
  pong: { dashcam: true, bufferedSec: 42 },
  rec: undefined,
  pending: [],
  now: NOW,
  pendingTtlMs: TTL,
  ...patch,
});

describe('decidePopupState：A～G', () => {
  it('A：白名單網域、已啟用、有權限、ping 回 dashcam: true → 帶 host 與已保留秒數', () => {
    expect(decidePopupState(input())).toEqual({
      kind: 'A',
      host: 'localhost:3000',
      bufferedSec: 42,
    });
  });

  it('A：bufferedSec 超過 60、負數、缺少或不是數字時收斂到 0～60', () => {
    const of = (bufferedSec: unknown) =>
      decidePopupState(input({ pong: { dashcam: true, bufferedSec: bufferedSec as number } }));
    expect(of(75)).toMatchObject({ kind: 'A', bufferedSec: 60 });
    expect(of(-3)).toMatchObject({ kind: 'A', bufferedSec: 0 });
    expect(of(undefined)).toMatchObject({ kind: 'A', bufferedSec: 0 });
    expect(of(Number.NaN)).toMatchObject({ kind: 'A', bufferedSec: 0 });
    expect(of(12.9)).toMatchObject({ kind: 'A', bufferedSec: 12 });
  });

  it('B：白名單網域但 ping 沒回應（安裝前就開著、還沒重新整理）', () => {
    expect(decidePopupState(input({ pong: undefined }))).toEqual({
      kind: 'B',
      host: 'localhost:3000',
    });
  });

  it('B：分頁上只有手動錄製臨時注入的實例（dashcam: false）也算還沒開始記錄', () => {
    expect(decidePopupState(input({ pong: { dashcam: false } }))).toMatchObject({ kind: 'B' });
  });

  it('C：不在白名單的一般網站', () => {
    expect(
      decidePopupState(input({ url: 'http://app.test:8080/shop', granted: [], pong: undefined })),
    ).toEqual({ kind: 'C', host: 'app.test:8080' });
  });

  it('C：網域有加入也啟用，但權限被收回（permissions.contains 為假）→ 當作沒開', () => {
    const state = decidePopupState(
      input({
        url: 'https://staging.example.com/a',
        domains: domains({ pattern: CUSTOM, enabled: true, builtin: false }),
        granted: [],
        pong: undefined,
      }),
    );
    expect(state).toEqual({ kind: 'C', host: 'staging.example.com' });
  });

  it('D：手動錄製中（有 rec），帶開始時間與事件數', () => {
    expect(
      decidePopupState(
        input({
          url: 'http://app.test/shop',
          granted: [],
          pong: { dashcam: false },
          rec: { startedAt: NOW - 83_000, eventCount: 37 },
        }),
      ),
    ).toEqual({ kind: 'D', host: 'app.test', startedAt: NOW - 83_000, eventCount: 37 });
  });

  it('E：符合白名單但使用者停用了', () => {
    const disabled = domains().map((domain) =>
      domain.pattern === LOCAL ? { ...domain, enabled: false } : domain,
    );
    expect(decidePopupState(input({ domains: disabled, granted: [], pong: undefined }))).toEqual({
      kind: 'E',
      host: 'localhost:3000',
    });
  });

  it('E：停用後舊的實例還活著（ping 仍回 dashcam: true）仍顯示 E（以設定為準）', () => {
    const disabled = domains().map((domain) => ({ ...domain, enabled: false }));
    expect(decidePopupState(input({ domains: disabled, granted: [] }))).toMatchObject({
      kind: 'E',
    });
  });

  it('F：chrome:// 與其他非 http(s)／file 的頁面', () => {
    for (const url of [
      'chrome://extensions/',
      'chrome-extension://abcdefgh/src/options/index.html',
      'about:blank',
      'devtools://devtools/bundled/inspector.html',
      'edge://settings',
      'view-source:https://example.com/',
    ]) {
      expect(decidePopupState(input({ url, pong: undefined })), url).toEqual({
        kind: 'F',
        reason: 'restricted',
      });
    }
  });

  it('F：Chrome 線上應用程式商店（新舊網址）', () => {
    for (const url of [
      'https://chromewebstore.google.com/',
      'https://chromewebstore.google.com/detail/some-extension/abcdefgh',
      'https://chrome.google.com/webstore/category/extensions',
      'https://chrome.google.com/webstore',
    ]) {
      expect(decidePopupState(input({ url, pong: undefined })), url).toEqual({
        kind: 'F',
        reason: 'restricted',
      });
    }
  });

  it('F：內建 PDF 檢視器（網址是 PDF 本身）', () => {
    expect(
      decidePopupState(input({ url: 'https://example.com/files/Report.PDF', pong: undefined })),
    ).toEqual({ kind: 'F', reason: 'restricted' });
    // 白名單網域上的 PDF 也一樣
    expect(decidePopupState(input({ url: 'http://localhost:3000/doc.pdf' }))).toEqual({
      kind: 'F',
      reason: 'restricted',
    });
  });

  it('F：file:// 另外標成 file（畫面附「允許存取檔案網址」說明）', () => {
    expect(decidePopupState(input({ url: 'file:///C:/work/index.html', pong: undefined }))).toEqual(
      { kind: 'F', reason: 'file' },
    );
  });

  it('F：讀不到網址或網址解析失敗', () => {
    expect(decidePopupState(input({ url: undefined, pong: undefined }))).toEqual({
      kind: 'F',
      reason: 'restricted',
    });
    expect(decidePopupState(input({ url: 'not a url', pong: undefined }))).toMatchObject({
      kind: 'F',
    });
  });

  it('不是商店、不是 PDF 的 google.com 與 chrome.google.com 其他路徑不算 F', () => {
    for (const url of [
      'https://www.google.com/search?q=chromewebstore',
      'https://chrome.google.com/webstorefront',
      'https://example.com/pdf',
      'https://example.com/a.pdf.html',
      'https://example.com/view?file=a.pdf',
    ]) {
      expect(decidePopupState(input({ url, granted: [], pong: undefined })), url).toMatchObject({
        kind: 'C',
      });
    }
  });

  it('G：該分頁有還沒取回的跳轉打包，帶 packId 與打包的秒數', () => {
    expect(decidePopupState(input({ pending: [pack()] }))).toEqual({
      kind: 'G',
      packId: 'p1',
      durationSec: 65,
    });
  });
});

describe('decidePopupState：優先順序', () => {
  // T028 #11（D003 第 15 項）：原本「G 優先於 D → G」，改成 D ＞ G（和徽章 REC ＞ 1、快捷鍵先看 rec 一致）
  it('D 優先於 G：同時有未取回的跳轉打包與錄製中 → D', () => {
    expect(
      decidePopupState(
        input({ pending: [pack()], rec: { startedAt: NOW - 1_000, eventCount: 1 } }),
      ),
    ).toMatchObject({ kind: 'D' });
  });

  it('G 優先於 A、B、C、E、F', () => {
    const disabled = domains().map((domain) => ({ ...domain, enabled: false }));
    const cases: Array<Partial<PopupInput>> = [
      {},
      { pong: undefined },
      { url: 'http://app.test/', granted: [], pong: undefined },
      { domains: disabled, granted: [], pong: undefined },
      { url: 'chrome://newtab/', pong: undefined },
    ];
    for (const patch of cases) {
      expect(decidePopupState(input({ ...patch, pending: [pack()] }))).toMatchObject({
        kind: 'G',
      });
    }
  });

  it('D 優先於 A、B、C、E、F', () => {
    const rec = { startedAt: NOW - 1_000, eventCount: 3 };
    const disabled = domains().map((domain) => ({ ...domain, enabled: false }));
    const cases: Array<Partial<PopupInput>> = [
      {},
      { pong: undefined },
      { url: 'http://app.test/', granted: [], pong: undefined },
      { domains: disabled, granted: [], pong: undefined },
      { url: 'file:///C:/a.html', pong: undefined },
    ];
    for (const patch of cases) {
      expect(decidePopupState(input({ ...patch, rec }))).toMatchObject({ kind: 'D' });
    }
  });

  it('F 優先於網域判斷：白名單網域上的禁止頁面不會變成 A', () => {
    expect(decidePopupState(input({ url: 'http://localhost/a.pdf' }))).toMatchObject({
      kind: 'F',
    });
  });

  it('同時符合多筆設定：只要有一筆啟用且有權限就算開著（不會掉到 E）', () => {
    const many = [
      { pattern: '*://*.example.com/*', enabled: false, builtin: false },
      { pattern: CUSTOM, enabled: true, builtin: false },
    ];
    expect(
      decidePopupState(
        input({
          url: 'https://staging.example.com/',
          domains: domains(...many),
          granted: [CUSTOM],
        }),
      ),
    ).toMatchObject({ kind: 'A' });
  });
});

describe('同分頁只有 fallback pending 時狀態不是 G', () => {
  it('只有 fallback → 照原本的狀態（A）', () => {
    expect(decidePopupState(input({ pending: [pack({ kind: 'fallback' })] }))).toMatchObject({
      kind: 'A',
    });
  });

  it('只有 fallback＋錄製中 → D', () => {
    expect(
      decidePopupState(
        input({
          pending: [pack({ kind: 'fallback' })],
          rec: { startedAt: NOW - 1_000, eventCount: 0 },
        }),
      ),
    ).toMatchObject({ kind: 'D' });
  });

  it('別的分頁的跳轉打包、已取回的、過期的都不算', () => {
    const others = [
      pack({ packId: 'other-tab', tabId: 8 }),
      pack({ packId: 'retrieved', retrieved: true }),
      pack({ packId: 'expired', createdAt: NOW - TTL }),
    ];
    expect(decidePopupState(input({ pending: others }))).toMatchObject({ kind: 'A' });
    // 差 1 毫秒還沒過期 → 算
    expect(
      decidePopupState(input({ pending: [pack({ createdAt: NOW - TTL + 1 })] })),
    ).toMatchObject({ kind: 'G' });
  });

  it('fallback 與 navigation 並存 → G，而且拿的是 navigation 那筆', () => {
    const pending = [pack({ packId: 'fb', kind: 'fallback', createdAt: NOW - 1 }), pack()];
    expect(decidePopupState(input({ pending }))).toMatchObject({ kind: 'G', packId: 'p1' });
  });
});

describe('findNavigationPending', () => {
  it('同分頁多筆時拿最新的一筆', () => {
    const pending = [
      pack({ packId: 'old', createdAt: NOW - 9_000 }),
      pack({ packId: 'new', createdAt: NOW - 1_000 }),
      pack({ packId: 'mid', createdAt: NOW - 5_000 }),
    ];
    expect(findNavigationPending(pending, TAB, NOW, TTL)?.packId).toBe('new');
  });

  it('沒有就回 undefined', () => {
    expect(findNavigationPending([], TAB, NOW, TTL)).toBeUndefined();
  });
});

describe('G 的打包秒數', () => {
  it('四捨五入到秒；endedAt 早於 startedAt 時為 0', () => {
    const of = (startedAt: number, endedAt: number) =>
      decidePopupState(input({ pending: [pack({ meta: { startedAt, endedAt } })] }));
    expect(of(NOW - 15_400, NOW)).toMatchObject({ durationSec: 15 });
    expect(of(NOW - 15_500, NOW)).toMatchObject({ durationSec: 16 });
    expect(of(NOW, NOW - 500)).toMatchObject({ durationSec: 0 });
  });
});

describe('blockedReason／hostOf／matchingDomains', () => {
  it('一般 http／https 頁面可以用', () => {
    expect(blockedReason('http://localhost:3000/')).toBeNull();
    expect(blockedReason('https://example.com/a?b=c.pdf')).toBeNull();
  });

  it('hostOf：含埠號；IPv6 保留中括號；解析不了回空字串', () => {
    expect(hostOf('http://localhost:3000/x')).toBe('localhost:3000');
    expect(hostOf('https://example.com/')).toBe('example.com');
    expect(hostOf('http://[::1]:5173/')).toBe('[::1]:5173');
    expect(hostOf(undefined)).toBe('');
    expect(hostOf('nope')).toBe('');
  });

  it('matchingDomains：忽略埠號，不看啟用與否', () => {
    const list = domains({ pattern: CUSTOM, enabled: false, builtin: false });
    expect(matchingDomains('http://localhost:3000/', list).map((d) => d.pattern)).toEqual([LOCAL]);
    expect(matchingDomains('https://staging.example.com/', list).map((d) => d.pattern)).toEqual([
      CUSTOM,
    ]);
    expect(matchingDomains('http://staging.example.com/', list)).toEqual([]);
    expect(matchingDomains(undefined, list)).toEqual([]);
  });
});

// T028：enableMatchingDomains（會打開所有符合的停用網域）已無人使用而刪除，連同它的案例；
// 原案例的期望（只動符合的、其他原樣、不改傳入陣列）由下面 enableFirstMatchingDomain 的第 1 個案例承接
describe('enableFirstMatchingDomain（狀態 E 的「重新啟用」，T028）', () => {
  it('只打開符合這個網址、原本停用的項目；其他原樣，不改到傳入的陣列', () => {
    const before: DashcamDomain[] = [
      { pattern: LOCAL, enabled: false, builtin: true },
      { pattern: '*://127.0.0.1/*', enabled: false, builtin: true },
      { pattern: CUSTOM, enabled: false, builtin: false },
    ];
    const frozen = structuredClone(before);
    expect(enableFirstMatchingDomain('http://localhost:3000/', before)).toEqual([
      { pattern: LOCAL, enabled: true, builtin: true },
      { pattern: '*://127.0.0.1/*', enabled: false, builtin: true },
      { pattern: CUSTOM, enabled: false, builtin: false },
    ]);
    expect(before).toEqual(frozen);
  });

  it('多筆符合且停用：只打開清單中的第一筆，其他符合的維持停用', () => {
    const before: DashcamDomain[] = [
      { pattern: CUSTOM, enabled: false, builtin: false },
      { pattern: 'http://localhost/*', enabled: false, builtin: false },
      { pattern: LOCAL, enabled: false, builtin: true },
    ];
    expect(enableFirstMatchingDomain('http://localhost:3000/', before)).toEqual([
      { pattern: CUSTOM, enabled: false, builtin: false },
      { pattern: 'http://localhost/*', enabled: true, builtin: false },
      { pattern: LOCAL, enabled: false, builtin: true },
    ]);
  });

  it('符合的那筆已經啟用就跳過，找下一筆停用的；都沒有或沒有網址 → 原樣', () => {
    const list: DashcamDomain[] = [
      { pattern: LOCAL, enabled: true, builtin: true },
      { pattern: 'http://localhost/*', enabled: false, builtin: false },
    ];
    expect(enableFirstMatchingDomain('http://localhost/', list)[1]?.enabled).toBe(true);
    expect(enableFirstMatchingDomain('https://other.test/', list)).toEqual(list);
    expect(enableFirstMatchingDomain(undefined, list)).toEqual(list);
  });
});

describe('findRetrievedNavigation（「重新開啟上一次的打包結果」，T028）', () => {
  it('同分頁、已取回、未過期的 navigation → 回傳', () => {
    const found = findRetrievedNavigation([pack({ retrieved: true })], TAB, NOW, TTL);
    expect(found?.packId).toBe('p1');
  });

  it('還沒取回、別分頁、已過期、fallback → undefined', () => {
    const cases: PendingLike[] = [
      pack(),
      pack({ retrieved: false }),
      pack({ retrieved: true, tabId: TAB + 1 }),
      pack({ retrieved: true, createdAt: NOW - TTL }),
      pack({ retrieved: true, kind: 'fallback' }),
    ];
    for (const one of cases) {
      expect(findRetrievedNavigation([one], TAB, NOW, TTL)).toBeUndefined();
    }
    // 差 1 毫秒還沒過期 → 算
    expect(
      findRetrievedNavigation([pack({ retrieved: true, createdAt: NOW - TTL + 1 })], TAB, NOW, TTL),
    ).toBeDefined();
  });

  it('和 SW 的 openPending 取同一筆：最新一筆還沒取回（狀態 G）→ undefined；最新一筆已取回 → 回傳它', () => {
    const older = pack({ packId: 'old', retrieved: true, createdAt: NOW - 9_000 });
    const newer = pack({ packId: 'new', createdAt: NOW - 1_000 });
    expect(findRetrievedNavigation([older, newer], TAB, NOW, TTL)).toBeUndefined();
    const newerDone = pack({ packId: 'new', retrieved: true, createdAt: NOW - 1_000 });
    expect(findRetrievedNavigation([newerDone, older], TAB, NOW, TTL)?.packId).toBe('new');
  });
});

describe('domainParamOf（狀態 C 帶給設定頁的 ?domain=）', () => {
  it('https 只帶主機名；http 連協定一起帶；都不帶埠號與路徑', () => {
    expect(domainParamOf('https://staging.example.com:8443/a/b?c=1')).toBe('staging.example.com');
    expect(domainParamOf('http://app.test:8080/shop')).toBe('http://app.test');
    expect(domainParamOf(undefined)).toBe('');
  });
});

describe('formatClock／splitDuration', () => {
  it('mm:ss，補零；超過 99 分照樣往上加；負數當 0', () => {
    expect(formatClock(0)).toBe('00:00');
    expect(formatClock(999)).toBe('00:00');
    expect(formatClock(83_000)).toBe('01:23');
    expect(formatClock(59 * 60_000 + 59_999)).toBe('59:59');
    expect(formatClock(125 * 60_000)).toBe('125:00');
    expect(formatClock(-5_000)).toBe('00:00');
  });

  it('splitDuration：分、秒與補零的秒字串', () => {
    expect(splitDuration(65)).toEqual({ min: 1, sec: 5, secText: '05' });
    expect(splitDuration(42)).toEqual({ min: 0, sec: 42, secText: '42' });
    expect(splitDuration(-1)).toEqual({ min: 0, sec: 0, secText: '00' });
  });
});
