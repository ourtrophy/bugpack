// content/main/networkPatch（XHR）：responseType 各路徑、失敗判定、中止、遮蔽 header、網頁自己的監聽不受影響
import { describe, expect, it, vi } from 'vitest';
import { installXhrPatch, REDACTED_HEADER } from '../src/content/main/networkPatch.ts';
import { LIMITS, type NetworkEvent } from '../src/types/index.ts';

interface RespondInit {
  status: number;
  headers?: Record<string, string>;
  text?: string;
  json?: unknown;
}

/** 每個測試一個全新的假 XHR 類別（patch 會改 prototype） */
function makeFakeXhrClass() {
  const calls = { open: [] as unknown[][], send: [] as unknown[][], setRequestHeader: [] as unknown[][] };
  const reads = { responseText: 0, response: 0 };

  class FakeXhr extends EventTarget {
    readyState = 0;
    status = 0;
    responseType: XMLHttpRequestResponseType = '';
    onload: ((event: Event) => void) | null = null;
    onreadystatechange: ((event: Event) => void) | null = null;
    private text = '';
    private json: unknown = null;
    private headers: Record<string, string> = {};

    get responseText(): string {
      reads.responseText += 1;
      if (this.responseType !== '' && this.responseType !== 'text') {
        throw new DOMException('responseText is only available for "" or "text"', 'InvalidStateError');
      }
      return this.text;
    }

    get response(): unknown {
      reads.response += 1;
      if (this.responseType === 'json') return this.json;
      if (this.responseType === '' || this.responseType === 'text') return this.text;
      return { binary: true };
    }

    open(...args: unknown[]): void {
      calls.open.push(args);
      this.readyState = 1;
    }

    setRequestHeader(...args: unknown[]): void {
      if (this.readyState !== 1) throw new DOMException('not opened', 'InvalidStateError');
      calls.setRequestHeader.push(args);
    }

    send(...args: unknown[]): void {
      calls.send.push(args);
    }

    getResponseHeader(name: string): string | null {
      return this.headers[name.toLowerCase()] ?? null;
    }

    abort(): void {
      this.status = 0;
      this.readyState = 4;
      this.fire('readystatechange');
      this.fire('abort');
      this.fire('loadend');
    }

    // ── 測試輔助 ──
    respond(init: RespondInit): void {
      this.status = init.status;
      this.headers = Object.fromEntries(Object.entries(init.headers ?? {}).map(([k, v]) => [k.toLowerCase(), v]));
      this.text = init.text ?? '';
      this.json = init.json ?? null;
      this.readyState = 4;
      this.fire('readystatechange');
      this.fire('load');
      this.fire('loadend');
    }

    failNetwork(): void {
      this.status = 0;
      this.readyState = 4;
      this.fire('readystatechange');
      this.fire('error');
      this.fire('loadend');
    }

    private fire(type: string): void {
      // happy-dom 的 EventTarget.dispatchEvent 會自動呼叫 on<type> 屬性處理器
      this.dispatchEvent(new Event(type));
    }
  }

  return { FakeXhr, calls, reads };
}

function setup() {
  const fake = makeFakeXhrClass();
  const originals = {
    open: fake.FakeXhr.prototype.open,
    send: fake.FakeXhr.prototype.send,
    setRequestHeader: fake.FakeXhr.prototype.setRequestHeader,
  };
  const events: NetworkEvent[] = [];
  let n = 0;
  let clock = 1000;
  installXhrPatch(fake.FakeXhr as unknown as typeof XMLHttpRequest, {
    emit: (event) => events.push(event),
    now: () => (clock += 5),
    nextId: () => `x${(n += 1)}`,
    setTimeout: (h, ms) => setTimeout(h, ms),
    clearTimeout: (id) => clearTimeout(id as ReturnType<typeof setTimeout>),
    baseUrl: () => 'http://app.test/',
    addEventListener: EventTarget.prototype.addEventListener,
  });
  return { ...fake, originals, events };
}

describe('responseType 各路徑', () => {
  it.each(['', 'text'] as const)('responseType "%s" 讀 responseText', (responseType) => {
    const { FakeXhr, events } = setup();
    const xhr = new FakeXhr();
    xhr.open('GET', '/api/list');
    xhr.responseType = responseType;
    xhr.send();
    xhr.respond({ status: 200, headers: { 'Content-Type': 'application/json' }, text: '{"items":[1]}' });
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({
      method: 'GET',
      url: 'http://app.test/api/list',
      status: 200,
      isFailed: false,
      responseBody: '{"items":[1]}',
    });
  });

  it('responseType json 讀 xhr.response 後 JSON.stringify（不碰 responseText）', () => {
    const { FakeXhr, events, reads } = setup();
    const xhr = new FakeXhr();
    xhr.open('POST', '/graphql');
    xhr.responseType = 'json';
    xhr.send('{"query":"{ me }"}');
    xhr.respond({ status: 200, headers: { 'content-type': 'application/json' }, json: { errors: [{ message: 'no' }] } });
    expect(reads.responseText).toBe(0);
    expect(events[0]).toMatchObject({
      responseBody: '{"errors":[{"message":"no"}]}',
      isFailed: true,
      failureKind: 'graphql',
      requestBody: '{"query":"{ me }"}',
    });
  });

  it.each(['blob', 'arraybuffer', 'document'] as const)('responseType %s 不讀 body', (responseType) => {
    const { FakeXhr, events, reads } = setup();
    const xhr = new FakeXhr();
    xhr.open('GET', '/file');
    xhr.responseType = responseType;
    xhr.send();
    xhr.respond({ status: 200, headers: { 'content-type': 'application/json' }, text: 'ignored' });
    expect(reads.responseText).toBe(0);
    expect(reads.response).toBe(0);
    expect(events[0]).not.toHaveProperty('responseBody');
    expect(events[0]?.skippedReason).toBe(`responseType ${responseType} not read`);
  });

  it('Content-Type 不在白名單時不讀 responseText', () => {
    const { FakeXhr, events, reads } = setup();
    const xhr = new FakeXhr();
    xhr.open('GET', '/img');
    xhr.send();
    xhr.respond({ status: 200, headers: { 'content-type': 'image/png' }, text: '\u0089PNG' });
    expect(reads.responseText).toBe(0);
    expect(events[0]?.skippedReason).toBe('unsupported content-type: image/png');
  });

  it('失敗請求 body 超過 5120 字元時截斷並標 bodyTruncated', () => {
    const { FakeXhr, events } = setup();
    const xhr = new FakeXhr();
    xhr.open('GET', '/big');
    xhr.send();
    xhr.respond({ status: 502, headers: { 'content-type': 'text/html' }, text: 'e'.repeat(9000) });
    expect(events[0]?.responseBody).toHaveLength(LIMITS.failedBodyChars);
    expect(events[0]?.bodyTruncated).toBe(true);
  });
});

describe('T058：疑似業務錯誤', () => {
  it('responseType json 回 {"success":false,"msg":"x"} → suspectedBusinessError', () => {
    const { FakeXhr, events } = setup();
    const xhr = new FakeXhr();
    xhr.open('POST', '/api/save');
    xhr.responseType = 'json';
    xhr.send();
    xhr.respond({ status: 200, headers: { 'content-type': 'application/json' }, json: { success: false, msg: 'x' } });
    expect(events[0]).toMatchObject({
      status: 200,
      isFailed: false,
      suspectedBusinessError: true,
      businessMessage: 'x',
    });
    expect(events[0]).not.toHaveProperty('businessCode');
  });
});

describe('失敗判定', () => {
  it('500 標 http 失敗', () => {
    const { FakeXhr, events } = setup();
    const xhr = new FakeXhr();
    xhr.open('DELETE', '/item/1');
    xhr.send();
    xhr.respond({ status: 500, headers: { 'content-type': 'text/plain' }, text: 'Internal Error' });
    expect(events[0]).toMatchObject({ method: 'DELETE', status: 500, isFailed: true, failureKind: 'http', responseBody: 'Internal Error' });
  });

  it('xhr.abort() 標 aborted，不算失敗', () => {
    const { FakeXhr, events } = setup();
    const xhr = new FakeXhr();
    xhr.open('GET', '/slow');
    xhr.send();
    xhr.abort();
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({ aborted: true, isFailed: false, status: 0 });
    expect(events[0]).not.toHaveProperty('failureKind');
  });

  it('網路錯誤（status 0、非 abort）標 network', () => {
    const { FakeXhr, events } = setup();
    const xhr = new FakeXhr();
    xhr.open('GET', 'http://down.test/');
    xhr.send();
    xhr.failNetwork();
    expect(events[0]).toMatchObject({ status: 0, isFailed: true, failureKind: 'network' });
    expect(events[0]?.aborted).toBeUndefined();
  });

  it('同一個 xhr 重複使用：每次各送一筆事件，abort 狀態不殘留', () => {
    const { FakeXhr, events } = setup();
    const xhr = new FakeXhr();
    xhr.open('GET', '/a');
    xhr.send();
    xhr.abort();
    xhr.open('GET', '/b');
    xhr.send();
    xhr.respond({ status: 404 });
    expect(events.map((e) => [e.url, e.aborted ?? false, e.failureKind ?? null])).toEqual([
      ['http://app.test/a', true, null],
      ['http://app.test/b', false, 'http'],
    ]);
  });
});

describe('網頁看到的行為不變', () => {
  it('setRequestHeader("X-API-KEY", "k") 的值被遮蔽，原函式收到原值', () => {
    const { FakeXhr, events, calls } = setup();
    const xhr = new FakeXhr();
    xhr.open('GET', '/secure');
    xhr.setRequestHeader('X-API-KEY', 'k');
    xhr.setRequestHeader('Accept', 'application/json');
    xhr.setRequestHeader('Accept', 'text/plain');
    xhr.send();
    xhr.respond({ status: 204 });
    expect(calls.setRequestHeader).toEqual([
      ['X-API-KEY', 'k'],
      ['Accept', 'application/json'],
      ['Accept', 'text/plain'],
    ]);
    expect(events[0]?.requestHeaders).toEqual({ 'x-api-key': REDACTED_HEADER, accept: 'application/json, text/plain' });
    expect(JSON.stringify(events)).not.toContain('"k"');
  });

  it('T020：x-csrf-token、x-amz-security-token 擷取時就遮蔽', () => {
    const { FakeXhr, events } = setup();
    const xhr = new FakeXhr();
    xhr.open('POST', '/secure');
    xhr.setRequestHeader('X-CSRF-Token', 'csrf-secret-1');
    xhr.setRequestHeader('x-amz-security-token', 'amz-secret-2');
    xhr.setRequestHeader('X-Trace', 't1');
    xhr.send();
    xhr.respond({ status: 500 });
    expect(events[0]?.requestHeaders).toEqual({
      'x-csrf-token': REDACTED_HEADER,
      'x-amz-security-token': REDACTED_HEADER,
      'x-trace': 't1',
    });
    expect(JSON.stringify(events)).not.toMatch(/csrf-secret-1|amz-secret-2/);
  });

  it('原函式拋錯時照原樣拋出（setRequestHeader 在 open 之前）', () => {
    const { FakeXhr } = setup();
    const xhr = new FakeXhr();
    expect(() => xhr.setRequestHeader('a', 'b')).toThrow('not opened');
  });

  it('網頁自己的 onload／onreadystatechange／addEventListener("loadend") 被呼叫次數不變', () => {
    const run = (patched: boolean) => {
      const fake = patched ? setup() : makeFakeXhrClass();
      const xhr = new fake.FakeXhr();
      const onload = vi.fn();
      const onreadystatechange = vi.fn();
      const loadend = vi.fn();
      xhr.onload = onload;
      xhr.onreadystatechange = onreadystatechange;
      xhr.addEventListener('loadend', loadend);
      xhr.open('GET', '/x');
      xhr.send();
      xhr.respond({ status: 200, headers: { 'content-type': 'text/plain' }, text: 'ok' });
      xhr.open('GET', '/y');
      xhr.send();
      xhr.respond({ status: 200, headers: { 'content-type': 'text/plain' }, text: 'ok' });
      return [onload.mock.calls.length, onreadystatechange.mock.calls.length, loadend.mock.calls.length];
    };
    expect(run(true)).toEqual(run(false));
    expect(run(true)).toEqual([2, 2, 2]);
  });

  it('open／send 的參數原樣傳給原函式；patch 後保留 name、length、toString', () => {
    const { FakeXhr, calls, originals } = setup();
    const xhr = new FakeXhr();
    xhr.open('get', '/p', true, 'user', 'pass');
    xhr.send('payload');
    expect(calls.open).toEqual([['get', '/p', true, 'user', 'pass']]);
    expect(calls.send).toEqual([['payload']]);
    const proto = FakeXhr.prototype;
    for (const name of ['open', 'send', 'setRequestHeader'] as const) {
      expect(proto[name]).not.toBe(originals[name]);
      expect(proto[name].name).toBe(name);
      expect(proto[name].length).toBe(originals[name].length);
      expect(String(proto[name])).toBe(Function.prototype.toString.call(originals[name]));
    }
  });
});

describe('退件1：XHR 先排除沒有 body 與過大的回應', () => {
  it.each([204, 304])('status %i 不讀 body，記 no body', (status) => {
    const { FakeXhr, events, reads } = setup();
    const xhr = new FakeXhr();
    xhr.open('GET', '/empty');
    xhr.send();
    xhr.respond({ status, headers: { 'content-type': 'application/json' }, text: '' });
    expect(reads.responseText).toBe(0);
    expect(reads.response).toBe(0);
    expect(events[0]?.skippedReason).toBe(`no body (status ${status})`);
  });

  // networkPatch 在載入時快取了 JSON.stringify，spy 抓不到；改以「response／responseText 都沒被讀」
  // 證明沒有 stringify（stringify 的輸入只能來自 xhr.response）
  it.each(['', 'json'] as const)('Content-Length > 1MB（responseType "%s"）不讀、不 JSON.stringify', (responseType) => {
    const { FakeXhr, events, reads } = setup();
    const xhr = new FakeXhr();
    xhr.open('GET', '/big.json');
    xhr.responseType = responseType;
    xhr.send();
    xhr.respond({
      status: 200,
      headers: { 'content-type': 'application/json', 'content-length': String(LIMITS.maxContentLength + 1) },
      text: '{"big":true}',
      json: { big: true },
    });
    expect(reads.responseText).toBe(0);
    expect(reads.response).toBe(0);
    expect(events[0]).toMatchObject({ status: 200, skippedReason: 'body too large' });
  });

  it('Content-Length 剛好 1MB 仍會讀', () => {
    const { FakeXhr, events } = setup();
    const xhr = new FakeXhr();
    xhr.open('GET', '/ok.json');
    xhr.send();
    xhr.respond({
      status: 200,
      headers: { 'content-type': 'application/json', 'content-length': String(LIMITS.maxContentLength) },
      text: '{"a":1}',
    });
    expect(events[0]?.responseBody).toBe('{"a":1}');
  });
});
