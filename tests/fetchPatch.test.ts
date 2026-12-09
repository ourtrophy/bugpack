// content/main/networkPatch（fetch）：網頁看到的行為不變、同步 clone、不讀不該讀的 body、逾時取消、遮蔽 header
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi, type Mock } from 'vitest';
import { installFetchPatch, REDACTED_HEADER, type NetworkPatchOptions } from '../src/content/main/networkPatch.ts';
import { LIMITS, type NetworkEvent } from '../src/types/index.ts';

const encoder = new TextEncoder();

interface FakeReader {
  read: Mock<() => Promise<{ done: boolean; value?: Uint8Array }>>;
  cancel: Mock<() => Promise<void>>;
}

/** 假 reader：依序吐出 chunks；never 為 true 時最後一次 read 永不結束，直到 cancel() */
function makeReader(chunks: Array<string | Uint8Array>, never: boolean): FakeReader {
  const queue = [...chunks];
  let releasePending: ((value: { done: boolean }) => void) | null = null;
  return {
    read: vi.fn(() => {
      const next = queue.shift();
      if (next !== undefined) return Promise.resolve({ done: false, value: typeof next === "string" ? encoder.encode(next) : next });
      if (!never) return Promise.resolve({ done: true });
      return new Promise<{ done: boolean }>((resolve) => {
        releasePending = resolve;
      });
    }),
    cancel: vi.fn(() => {
      releasePending?.({ done: true });
      return Promise.resolve();
    }),
  };
}

interface FakeResponseInit {
  status?: number;
  type?: ResponseType;
  headers?: Record<string, string>;
  chunks?: Array<string | Uint8Array>;
  nullBody?: boolean;
  never?: boolean;
}

function fakeResponse(init: FakeResponseInit = {}) {
  const { status = 200, type = 'basic', headers = {}, chunks = [], nullBody = false, never = false } = init;
  const makeBody = () => {
    const reader = makeReader(chunks, never);
    return { reader, getReader: vi.fn(() => reader) };
  };
  const originalBody = nullBody ? null : makeBody();
  const cloneBody = nullBody ? null : makeBody();
  const order: string[] = [];
  const clone = vi.fn(() => {
    order.push('clone');
    return { status, type, headers: new Headers(headers), body: cloneBody, clone: vi.fn() };
  });
  const response = { status, type, headers: new Headers(headers), body: originalBody, clone, ok: status < 400 };
  return { response: response as unknown as Response, clone, originalBody, cloneBody, order };
}

/** 讓原生 fetch 看起來像原生函式（bound function 的 toString 含 [native code]） */
function nativeLikeFetch(impl: (...args: unknown[]) => unknown) {
  const spy = vi.fn(impl);
  const bound = spy.bind(null);
  Object.defineProperty(bound, 'name', { value: 'fetch' });
  return { spy, original: bound as unknown as typeof fetch };
}

let events: NetworkEvent[];
let unhandled: Mock;
let windowUnhandled: Mock;

function install(impl: (...args: unknown[]) => unknown) {
  const { spy, original } = nativeLikeFetch(impl);
  const target: { fetch?: typeof fetch } = { fetch: original };
  let n = 0;
  const options: NetworkPatchOptions = {
    emit: (event) => events.push(event),
    now: () => Date.now(),
    nextId: () => `n${(n += 1)}`,
    setTimeout: (handler, ms) => setTimeout(handler, ms),
    clearTimeout: (id) => clearTimeout(id as ReturnType<typeof setTimeout>),
    baseUrl: () => 'http://app.test/dir/page',
    addEventListener: EventTarget.prototype.addEventListener,
  };
  installFetchPatch(target, options);
  return { fetch: target.fetch as typeof fetch, original, spy };
}

const settle = () => vi.advanceTimersByTimeAsync(0);

beforeEach(() => {
  vi.useFakeTimers();
  events = [];
  unhandled = vi.fn();
  windowUnhandled = vi.fn();
  process.on('unhandledRejection', unhandled);
  window.addEventListener('unhandledrejection', windowUnhandled);
});

afterEach(async () => {
  await settle();
  await vi.runAllTimersAsync();
  // 整個測試期間沒有額外的 unhandledrejection
  expect(unhandled).not.toHaveBeenCalled();
  expect(windowUnhandled).not.toHaveBeenCalled();
  process.off('unhandledRejection', unhandled);
  window.removeEventListener('unhandledrejection', windowUnhandled);
  vi.useRealTimers();
});

describe('網頁看到的行為不變', () => {
  it('網頁拿到原本的 Response 物件，clone() 在交給網頁前已同步呼叫', async () => {
    const fake = fakeResponse({ headers: { 'content-type': 'application/json' }, chunks: ['{"ok":true}'] });
    const { fetch, spy } = install(() => Promise.resolve(fake.response));
    const result = await fetch('/api/a').then((response) => {
      fake.order.push('page');
      return response;
    });
    expect(result).toBe(fake.response);
    expect(fake.order).toEqual(['clone', 'page']);
    expect(spy).toHaveBeenCalledWith('/api/a');
    // 網頁自己的 body 沒有被動到
    expect(fake.originalBody?.getReader).not.toHaveBeenCalled();
    await settle();
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({
      method: 'GET',
      url: 'http://app.test/api/a',
      status: 200,
      isFailed: false,
      responseBody: '{"ok":true}',
    });
  });

  it('參數與 this 原樣傳給原 fetch', async () => {
    const fake = fakeResponse({ status: 204 });
    const { fetch, spy } = install(() => Promise.resolve(fake.response));
    const init = { method: 'post', body: 'a=1' };
    await fetch('/x', init);
    expect(spy.mock.calls[0]).toEqual(['/x', init]);
    expect(spy.mock.calls[0]?.[1]).toBe(init);
  });

  it('原 fetch reject 時網頁拿到同一個錯誤物件，事件標 network', async () => {
    const failure = new TypeError('Failed to fetch');
    const { fetch } = install(() => Promise.reject(failure));
    await expect(fetch('/down')).rejects.toBe(failure);
    await settle();
    expect(events[0]).toMatchObject({ status: 0, isFailed: true, failureKind: 'network' });
    expect(events[0]?.networkErrorNote).toContain('Failed to fetch');
  });

  it('AbortError：事件 aborted: true、沒有 failureKind，錯誤原樣拋出', async () => {
    const abortError = new DOMException('The user aborted a request.', 'AbortError');
    const { fetch } = install(() => Promise.reject(abortError));
    await expect(fetch('/slow')).rejects.toBe(abortError);
    await settle();
    expect(events[0]).toMatchObject({ aborted: true, isFailed: false, status: 0 });
    expect(events[0]).not.toHaveProperty('failureKind');
  });

  it('signal 以自訂 reason 中止也標 aborted', async () => {
    const controller = new AbortController();
    controller.abort('custom');
    const { fetch } = install(() => Promise.reject('custom'));
    await expect(fetch('/slow', { signal: controller.signal })).rejects.toBe('custom');
    await settle();
    expect(events[0]).toMatchObject({ aborted: true, isFailed: false });
  });

  it('原 fetch 同步拋錯時照原樣拋出', () => {
    const failure = new TypeError('sync');
    const { fetch } = install(() => {
      throw failure;
    });
    expect(() => fetch('/x')).toThrow(failure);
  });

  it('patch 後 fetch.name === "fetch"、String(fetch) 含 [native code]、length 不變', () => {
    const { fetch, original } = install(() => Promise.resolve(fakeResponse().response));
    expect(fetch).not.toBe(original);
    expect(fetch.name).toBe('fetch');
    expect(String(fetch)).toContain('[native code]');
    expect(String(fetch)).toBe(String(original));
    expect(fetch.length).toBe(original.length);
  });
});

describe('不讀不該讀的 body', () => {
  it.each<[string, FakeResponseInit, string]>([
    ['text/event-stream', { headers: { 'content-type': 'text/event-stream' }, chunks: ['data: x'] }, 'unsupported content-type: text/event-stream'],
    ['image/png', { headers: { 'content-type': 'image/png' }, chunks: ['png'] }, 'unsupported content-type: image/png'],
    ['沒有 Content-Type', { chunks: ['?'] }, 'unsupported content-type: none'],
    ['204', { status: 204, headers: { 'content-type': 'application/json' } }, 'no body (status 204)'],
    ['304', { status: 304, headers: { 'content-type': 'application/json' } }, 'no body (status 304)'],
    ['opaque', { status: 0, type: 'opaque' }, 'opaque response (opaque)'],
    ['body: null', { headers: { 'content-type': 'application/json' }, nullBody: true }, 'no body'],
    ['Content-Length > 1MB', { headers: { 'content-type': 'application/json', 'content-length': String(2 * 1024 * 1024) }, chunks: ['{}'] }, 'body too large'],
  ])('%s：不 clone、不 getReader，記 skippedReason', async (_name, init, reason) => {
    const fake = fakeResponse(init);
    const { fetch } = install(() => Promise.resolve(fake.response));
    expect(await fetch('/r')).toBe(fake.response);
    await settle();
    expect(fake.clone).not.toHaveBeenCalled();
    expect(fake.originalBody?.getReader ?? vi.fn()).not.toHaveBeenCalled();
    expect(fake.cloneBody?.getReader ?? vi.fn()).not.toHaveBeenCalled();
    expect(events).toHaveLength(1);
    expect(events[0]?.skippedReason).toBe(reason);
    expect(events[0]?.isFailed).toBe(false);
  });

  it('白名單內的類型會讀：application/problem+json、text/plain、x-www-form-urlencoded', async () => {
    for (const ct of ['application/problem+json', 'text/plain; charset=utf-8', 'application/x-www-form-urlencoded']) {
      const fake = fakeResponse({ headers: { 'content-type': ct }, chunks: ['body'] });
      const { fetch } = install(() => Promise.resolve(fake.response));
      await fetch('/r');
      await settle();
      expect(fake.cloneBody?.getReader).toHaveBeenCalledTimes(1);
    }
    expect(events.map((e) => e.responseBody)).toEqual(['body', 'body', 'body']);
  });
});

describe('讀取上限與逾時', () => {
  it('永不結束的 JSON 串流在 3 秒後被 cancel()', async () => {
    const fake = fakeResponse({ headers: { 'content-type': 'application/json' }, chunks: ['{"partial":'], never: true });
    const { fetch } = install(() => Promise.resolve(fake.response));
    await fetch('/stream');
    await vi.advanceTimersByTimeAsync(LIMITS.bodyReadTimeoutMs - 1);
    expect(fake.cloneBody?.reader.cancel).not.toHaveBeenCalled();
    expect(events).toHaveLength(0);
    await vi.advanceTimersByTimeAsync(1);
    expect(fake.cloneBody?.reader.cancel).toHaveBeenCalledTimes(1);
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({ responseBody: '{"partial":', bodyTruncated: true });
  });

  it('失敗請求 body 超過 5120 字元：事件 ≤ 5120 且 bodyTruncated', async () => {
    const fake = fakeResponse({ status: 500, headers: { 'content-type': 'text/plain' }, chunks: ['x'.repeat(4000), 'y'.repeat(4000)] });
    const { fetch } = install(() => Promise.resolve(fake.response));
    await fetch('/boom');
    await settle();
    expect(events[0]).toMatchObject({ status: 500, isFailed: true, failureKind: 'http', bodyTruncated: true });
    expect(events[0]?.responseBody?.length).toBe(LIMITS.failedBodyChars);
  });

  it('成功請求 body 截到 okBodyChars', async () => {
    const fake = fakeResponse({ headers: { 'content-type': 'application/json' }, chunks: [`"${'z'.repeat(9000)}"`] }); // T058：加長到超過新 okBodyChars
    const { fetch } = install(() => Promise.resolve(fake.response));
    await fetch('/big');
    await settle();
    expect(events[0]?.responseBody?.length).toBe(LIMITS.okBodyChars);
    expect(events[0]?.bodyTruncated).toBe(true);
  });

  it('讀到 64KB 就 cancel，不再讀下去', async () => {
    const chunk = 'a'.repeat(40 * 1024);
    const fake = fakeResponse({ headers: { 'content-type': 'text/plain' }, chunks: [chunk, chunk, chunk, chunk] });
    const { fetch } = install(() => Promise.resolve(fake.response));
    await fetch('/huge');
    await settle();
    expect(fake.cloneBody?.reader.read).toHaveBeenCalledTimes(2);
    expect(fake.cloneBody?.reader.cancel).toHaveBeenCalledTimes(1);
    expect(events[0]?.bodyTruncated).toBe(true);
  });

  it('GraphQL 200 錯誤標 graphql', async () => {
    const fake = fakeResponse({ headers: { 'content-type': 'application/graphql-response+json' }, chunks: ['{"data":null,', '"errors":[{"message":"no"}]}'] });
    const { fetch } = install(() => Promise.resolve(fake.response));
    await fetch('/graphql', { method: 'POST', body: '{"query":"{ me }"}' });
    await settle();
    expect(events[0]).toMatchObject({ method: 'POST', isFailed: true, failureKind: 'graphql', requestBody: '{"query":"{ me }"}' });
  });

  it('讀取中串流出錯：吞掉錯誤、照樣送事件', async () => {
    const fake = fakeResponse({ headers: { 'content-type': 'application/json' }, chunks: [] });
    fake.cloneBody!.reader.read.mockImplementationOnce(() => Promise.reject(new DOMException('aborted', 'AbortError')));
    const { fetch } = install(() => Promise.resolve(fake.response));
    await fetch('/x');
    await settle();
    expect(events[0]).toMatchObject({ status: 200, skippedReason: 'body read failed' });
  });
});

describe('請求描述：Request 物件、URL、三種 header 形式', () => {
  it('fetch(new Request(url, {headers:{authorization}})) 的事件不含 Bearer x', async () => {
    const { fetch } = install(() => Promise.resolve(fakeResponse({ status: 204 }).response));
    await fetch(new Request('http://api.test/me', { method: 'PUT', headers: { authorization: 'Bearer x', 'x-trace': 't1' } }));
    await settle();
    expect(JSON.stringify(events)).not.toContain('Bearer x');
    expect(events[0]).toMatchObject({
      method: 'PUT',
      url: 'http://api.test/me',
      requestHeaders: { authorization: REDACTED_HEADER, 'x-trace': 't1' },
    });
  });

  it('URL 物件與相對路徑', async () => {
    const { fetch } = install(() => Promise.resolve(fakeResponse({ status: 204 }).response));
    await fetch(new URL('http://u.test/p?q=1'));
    await fetch('rel');
    await settle();
    expect(events.map((e) => e.url)).toEqual(['http://u.test/p?q=1', 'http://app.test/dir/rel']);
  });

  it('Headers 物件、陣列、純物件；名稱不分大小寫遮蔽敏感值', async () => {
    const { fetch } = install(() => Promise.resolve(fakeResponse({ status: 204 }).response));
    await fetch('/a', { headers: new Headers({ 'X-Auth-Token': 'tok', Accept: 'text/plain' }) });
    await fetch('/b', { headers: [['Cookie', 'sid=1'], ['X-Trace', '2']] });
    await fetch('/c', { headers: { 'X-API-KEY': 'k', 'Content-Type': 'application/json', 'Set-Cookie': 'z' } });
    await settle();
    expect(events.map((e) => e.requestHeaders)).toEqual([
      { 'x-auth-token': REDACTED_HEADER, accept: 'text/plain' },
      { cookie: REDACTED_HEADER, 'x-trace': '2' },
      { 'x-api-key': REDACTED_HEADER, 'content-type': 'application/json', 'set-cookie': REDACTED_HEADER },
    ]);
    expect(JSON.stringify(events)).not.toMatch(/"tok"|sid=1|"k"/);
  });

  it('T020：x-api-key、x-csrf-token、x-amz-security-token 擷取時就變成 [REDACTED_HEADER]', async () => {
    const { fetch } = install(() => Promise.resolve(fakeResponse({ status: 204 }).response));
    await fetch('/t020', {
      headers: {
        'X-Api-Key': 'key-secret-1',
        'X-CSRF-Token': 'csrf-secret-2',
        'X-Amz-Security-Token': 'amz-secret-3',
        Accept: 'text/plain',
      },
    });
    await settle();
    expect(REDACTED_HEADER).toBe('[REDACTED_HEADER]');
    expect(events[0]?.requestHeaders).toEqual({
      'x-api-key': REDACTED_HEADER,
      'x-csrf-token': REDACTED_HEADER,
      'x-amz-security-token': REDACTED_HEADER,
      accept: 'text/plain',
    });
    expect(JSON.stringify(events)).not.toMatch(/key-secret-1|csrf-secret-2|amz-secret-3/);
  });

  it('networkPatch.ts 不再自己維護一份敏感 header 清單（改用 redactionRules 單一來源）', () => {
    const source = readFileSync(resolve(import.meta.dirname, '../src/content/main/networkPatch.ts'), 'utf8');
    expect(source).toMatch(/import \{[^}]*\bSENSITIVE_HEADERS\b[^}]*\} from '\.\.\/\.\.\/core\/redactionRules\.ts'/);
    expect(source).not.toMatch(/new Set\(\s*\[\s*'authorization'/);
    expect(source).not.toMatch(/'x-auth-token'|'proxy-authorization'/);
  });

  it('init.headers 取代 Request 自己的 headers；request body 只存字串且上限 5120', async () => {
    const { fetch } = install(() => Promise.resolve(fakeResponse({ status: 204 }).response));
    const request = new Request('http://api.test/x', { headers: { authorization: 'Bearer y' } });
    await fetch(request, { headers: { 'x-only': '1' }, method: 'POST', body: 'b'.repeat(6000) });
    await fetch('/blob', { method: 'POST', body: new Blob(['binary']) });
    await fetch('/form', { method: 'POST', body: new URLSearchParams({ a: '1', b: '2' }) });
    await settle();
    expect(events[0]?.requestHeaders).toEqual({ 'x-only': '1' });
    expect(events[0]?.requestBody).toHaveLength(LIMITS.failedBodyChars);
    expect(events[1]).not.toHaveProperty('requestBody');
    expect(events[2]?.requestBody).toBe('a=1&b=2');
  });

  it('emit 出錯不影響網頁拿到 Response', async () => {
    const fake = fakeResponse({ headers: { 'content-type': 'application/json' }, chunks: ['{}'] });
    const { spy, original } = nativeLikeFetch(() => Promise.resolve(fake.response));
    const target: { fetch?: typeof fetch } = { fetch: original };
    installFetchPatch(target, {
      emit: () => {
        throw new Error('emit broken');
      },
      now: () => 0,
      nextId: () => 'x',
      setTimeout: (h, ms) => setTimeout(h, ms),
      clearTimeout: (id) => clearTimeout(id as ReturnType<typeof setTimeout>),
      baseUrl: () => 'http://app.test/',
      addEventListener: EventTarget.prototype.addEventListener,
    });
    expect(await target.fetch!('/a')).toBe(fake.response);
    await settle();
    expect(spy).toHaveBeenCalledTimes(1);
  });
});

describe('退件1：讀取額度、解碼、原生參照、unhandledrejection', () => {
  it('沒有 Content-Length 的單一超大 chunk：只解碼 64KB 額度內，標 truncated 並 cancel', async () => {
    const decodeSpy = vi.spyOn(TextDecoder.prototype, 'decode');
    try {
      const huge = new Uint8Array(3 * 1024 * 1024).fill(0x61);
      const fake = fakeResponse({ headers: { 'content-type': 'text/plain' }, chunks: [huge, 'never-read'] });
      const { fetch } = install(() => Promise.resolve(fake.response));
      await fetch('/huge-chunk');
      await settle();
      const decodedBytes = decodeSpy.mock.calls.reduce(
        (sum, [input]) => sum + ((input as Uint8Array | undefined)?.byteLength ?? 0),
        0,
      );
      expect(decodedBytes).toBe(LIMITS.errorScanBytes);
      expect(fake.cloneBody?.reader.read).toHaveBeenCalledTimes(1);
      expect(fake.cloneBody?.reader.cancel).toHaveBeenCalledTimes(1);
      expect(events[0]).toMatchObject({ bodyTruncated: true, responseBody: 'a'.repeat(LIMITS.okBodyChars) });
    } finally {
      decodeSpy.mockRestore();
    }
  });

  it('中文字被 chunk 切開時正確接回', async () => {
    const bytes = encoder.encode('{"a":"中文"}');
    const cut = 7; // 「中」的 3 個位元組在 6～8，切在中間
    const fake = fakeResponse({
      headers: { 'content-type': 'application/json' },
      chunks: [bytes.subarray(0, cut), bytes.subarray(cut)],
    });
    const { fetch } = install(() => Promise.resolve(fake.response));
    await fetch('/zh');
    await settle();
    expect(events[0]?.responseBody).toBe('{"a":"中文"}');
    expect(events[0]?.bodyTruncated).toBeUndefined();
  });

  it('串流結束時尾端是被切開的中文字：結束時 flush，不會默默吃掉', async () => {
    const bytes = encoder.encode('ab中');
    const fake = fakeResponse({ headers: { 'content-type': 'text/plain' }, chunks: [bytes.subarray(0, bytes.length - 1)] });
    const { fetch } = install(() => Promise.resolve(fake.response));
    await fetch('/tail');
    await settle();
    expect(events[0]?.responseBody).toBe('ab�');
  });

  it('header 名稱是 toString／constructor／__proto__ 時只當普通欄位', async () => {
    const { fetch } = install(() => Promise.resolve(fakeResponse({ status: 204 }).response));
    await fetch('/h', {
      headers: [
        ['toString', 'a'],
        ['constructor', 'b'],
        ['__proto__', 'c'],
        ['toString', 'd'],
      ],
    });
    await settle();
    const headers = events[0]?.requestHeaders as Record<string, string>;
    expect(Object.keys(headers)).toEqual(['tostring', 'constructor', '__proto__']);
    expect(Object.getOwnPropertyDescriptor(headers, '__proto__')?.value).toBe('c');
    expect(headers.constructor).toBe('b');
    expect(headers.tostring).toBe('a, d');
    expect(Object.getPrototypeOf(headers)).toBe(Object.prototype);
  });

  it('網頁事後覆寫 Response.prototype.clone／ReadableStream.prototype.getReader 不會被我們呼叫', async () => {
    const real = new Response('{"ok":1}', { status: 200, headers: { 'content-type': 'application/json' } });
    const { fetch } = install(() => Promise.resolve(real));
    const originalClone = Response.prototype.clone;
    const originalGetReader = ReadableStream.prototype.getReader;
    const hijackClone = vi.fn(() => {
      throw new Error('hijacked clone');
    });
    const hijackGetReader = vi.fn(() => {
      throw new Error('hijacked getReader');
    });
    Response.prototype.clone = hijackClone;
    ReadableStream.prototype.getReader = hijackGetReader as unknown as typeof originalGetReader;
    try {
      expect(await fetch('/real')).toBe(real);
      await vi.advanceTimersByTimeAsync(10);
    } finally {
      Response.prototype.clone = originalClone;
      ReadableStream.prototype.getReader = originalGetReader;
    }
    expect(hijackClone).not.toHaveBeenCalled();
    expect(hijackGetReader).not.toHaveBeenCalled();
    expect(events[0]).toMatchObject({ status: 200, responseBody: '{"ok":1}' });
  });

  it('網頁沒接 reject 時，unhandledrejection 剛好觸發 1 次（與沒 patch 時相同）', async () => {
    vi.useRealTimers();
    const saved = process.listeners('unhandledRejection');
    process.removeAllListeners('unhandledRejection');
    const seen = vi.fn();
    process.on('unhandledRejection', seen);
    const failure = new TypeError('Failed to fetch');
    let pending: Promise<Response> | null = null;
    try {
      const { fetch } = install(() => Promise.reject(failure));
      pending = fetch('/unhandled'); // 網頁沒有接 reject
      await new Promise((resolve) => setTimeout(resolve, 20));
    } finally {
      process.removeAllListeners('unhandledRejection');
      for (const listener of saved) process.on('unhandledRejection', listener as (...args: unknown[]) => void);
      // 還沒被回報成 unhandled（例如前面丟錯提早進 finally）才事後接起來，避免影響其他測試。
      // 已回報過的不要再接：事後接起來 Node 會印 PromiseRejectionHandledWarning（T036）
      if (seen.mock.calls.length === 0) pending?.catch(() => {});
      vi.useFakeTimers();
    }
    expect(seen).toHaveBeenCalledTimes(1);
    expect(seen.mock.calls[0]?.[0]).toBe(failure);
    expect(events[0]).toMatchObject({ failureKind: 'network' });
  });
});

describe('T058：疑似業務錯誤（HTTP 200 但 body 是錯誤）', () => {
  const json = { 'content-type': 'application/json' };

  it('200＋{"code":1001,"message":"Wrong password"} → suspectedBusinessError，isFailed 仍為 false', async () => {
    const fake = fakeResponse({ headers: json, chunks: ['{"code":1001,', '"message":"Wrong password"}'] });
    const { fetch } = install(() => Promise.resolve(fake.response));
    await fetch('/login', { method: 'POST' });
    await settle();
    expect(events[0]).toMatchObject({
      status: 200,
      isFailed: false,
      suspectedBusinessError: true,
      businessCode: '1001',
      businessMessage: 'Wrong password',
    });
    expect(events[0]).not.toHaveProperty('failureKind');
  });

  it('200＋{"code":0,"message":"ok"} → 三個欄位都不存在', async () => {
    const fake = fakeResponse({ headers: json, chunks: ['{"code":0,"message":"ok"}'] });
    const { fetch } = install(() => Promise.resolve(fake.response));
    await fetch('/ok');
    await settle();
    expect(events[0]).toMatchObject({ status: 200, isFailed: false });
    expect(events[0]).not.toHaveProperty('suspectedBusinessError');
    expect(events[0]).not.toHaveProperty('businessCode');
    expect(events[0]).not.toHaveProperty('businessMessage');
  });

  it('GraphQL errors → isFailed: true，沒有 suspectedBusinessError（互斥）', async () => {
    // 同時帶 code／message，若不互斥就會被標成疑似業務錯誤
    const fake = fakeResponse({ headers: json, chunks: ['{"errors":[{"message":"no"}],"code":1,"message":"bad"}'] });
    const { fetch } = install(() => Promise.resolve(fake.response));
    await fetch('/graphql', { method: 'POST' });
    await settle();
    expect(events[0]).toMatchObject({ isFailed: true, failureKind: 'graphql' });
    expect(events[0]).not.toHaveProperty('suspectedBusinessError');
    expect(events[0]).not.toHaveProperty('businessCode');
    expect(events[0]).not.toHaveProperty('businessMessage');
  });

  it('只有 code 沒有訊息時只設 businessCode', async () => {
    const fake = fakeResponse({ headers: json, chunks: ['{"success":false,"code":"E42"}'] });
    const { fetch } = install(() => Promise.resolve(fake.response));
    await fetch('/x');
    await settle();
    expect(events[0]).toMatchObject({ suspectedBusinessError: true, businessCode: 'E42' });
    expect(events[0]).not.toHaveProperty('businessMessage');
  });

  it('疑似業務錯誤且 body 9,000 字 → responseBody 5,120 字、bodyTruncated', async () => {
    const head = '{"code":1001,"message":"Wrong password","pad":"';
    const body = `${head}${'p'.repeat(9000 - head.length - 2)}"}`;
    expect(body).toHaveLength(9000);
    const fake = fakeResponse({ headers: json, chunks: [body] });
    const { fetch } = install(() => Promise.resolve(fake.response));
    await fetch('/big-biz');
    await settle();
    expect(events[0]).toMatchObject({ isFailed: false, suspectedBusinessError: true, bodyTruncated: true });
    expect(events[0]?.responseBody).toHaveLength(LIMITS.failedBodyChars);
    expect(events[0]?.responseBody).toHaveLength(5120);
  });
});
