// shared/bridge：MAIN ↔ ISOLATED 握手、暫存、重握手、偽造來源、事件驗證與截斷（architecture 第 4 節）
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  createIsolatedBridge,
  createMainBridge,
  sanitizeEvent,
  type IsolatedBridge,
  type MainBridge,
  type MainNatives,
} from '../src/shared/bridge.ts';
import { LIMITS, type NetworkEvent, type TimelineEvent } from '../src/types/index.ts';
import { BRIDGE_NS } from '../src/types/messages.ts';

/** happy-dom 的 window.postMessage 不支援 transfer，所以用一個會帶 source 與 ports 的假 window */
class FakeWindow extends EventTarget {
  postMessage(data: unknown, _origin?: string, transfer?: unknown[]): void {
    const ports = (transfer ?? []) as MessagePort[];
    setTimeout(() => {
      this.dispatchEvent(new MessageEvent('message', { data, source: this as never, ports }));
    }, 0);
  }
}

const portProto = (() => {
  const probe = new MessageChannel();
  const proto = Object.getPrototypeOf(probe.port1) as MessagePort;
  probe.port1.close();
  probe.port2.close();
  return proto;
})();

function nativesFor(): MainNatives {
  return {
    windowPostMessage: FakeWindow.prototype.postMessage as Window['postMessage'],
    addEventListener: EventTarget.prototype.addEventListener,
    removeEventListener: EventTarget.prototype.removeEventListener,
    portPostMessage: portProto.postMessage,
  };
}

/**
 * 固定等一段時間：只用在「確認某件事沒有發生」或讓前一步的 window message 先跑完。
 * 注意（T020）：不能拿來等 MessagePort 送達。機器忙時事件迴圈停頓超過 30ms，
 * FakeWindow 的 setTimeout(0)（hello）與這裡的 setTimeout(30) 會在同一個 timers 階段一起到期，
 * hello 處理完把事件丟進 port 後，這裡的 Promise 也立刻 resolve，port 訊息要到之後的 poll 階段才送達。
 */
const flush = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 30));

/** 等到條件成立（MessagePort 送達時間不固定），再多等一輪重驗一次，確認之後沒有多出重複事件 */
async function settled(assertion: () => void): Promise<void> {
  await vi.waitFor(assertion, { timeout: 2_000, interval: 5 });
  await flush();
  assertion();
}

function consoleEvent(n: number): TimelineEvent {
  return { id: `e${n}`, type: 'console', timestamp: 1000 + n, level: 'error', message: `secret-${n}`, count: 1 };
}

const cleanups: Array<() => void> = [];
afterEach(() => {
  for (const fn of cleanups.splice(0)) fn();
});

function setup() {
  const win = new FakeWindow();
  const asWindow = win as unknown as Window;
  const received: TimelineEvent[] = [];
  const channels: MessageChannel[] = [];
  const startMain = (): MainBridge => {
    const bridge = createMainBridge(nativesFor(), asWindow);
    cleanups.push(() => bridge.dispose());
    return bridge;
  };
  const startIsolated = (): IsolatedBridge => {
    const bridge = createIsolatedBridge({
      target: asWindow,
      onEvent: (event) => received.push(event),
      createChannel: () => {
        const channel = new MessageChannel();
        channels.push(channel);
        return channel;
      },
    });
    cleanups.push(() => {
      bridge.dispose();
      for (const channel of channels) channel.port2.close();
    });
    return bridge;
  };
  return { win, asWindow, received, channels, startMain, startIsolated };
}

describe('握手順序與暫存', () => {
  it('MAIN 先啟動：暫存事件在 ISOLATED 握手後全部送達且不重複', async () => {
    const { received, startMain, startIsolated } = setup();
    const main = startMain();
    main.send(consoleEvent(1));
    main.send(consoleEvent(2));
    main.send(consoleEvent(3));
    startIsolated();
    await flush();
    main.send(consoleEvent(4));
    await settled(() => expect(received.map((e) => e.id)).toEqual(['e1', 'e2', 'e3', 'e4']));
  });

  it('ISOLATED 先啟動：MAIN 的 ready 觸發握手，暫存事件送達且不重複', async () => {
    const { received, startMain, startIsolated } = setup();
    startIsolated();
    await flush(); // 第一個 hello 沒人接
    const main = startMain();
    main.send(consoleEvent(1));
    main.send(consoleEvent(2));
    await flush();
    main.send(consoleEvent(3));
    await settled(() => expect(received.map((e) => e.id)).toEqual(['e1', 'e2', 'e3']));
  });

  it('暫存上限 100 筆，超過丟最舊', async () => {
    const { received, startMain, startIsolated } = setup();
    const main = startMain();
    for (let i = 0; i < 150; i += 1) main.send(consoleEvent(i));
    startIsolated();
    await settled(() => expect(received).toHaveLength(LIMITS.bridgeQueue));
    expect(received[0]?.id).toBe('e50');
    expect(received.at(-1)?.id).toBe('e149');
  });
});

describe('偽造與重握手', () => {
  it('event.source 不是 window 的 hello 被忽略', async () => {
    const { win, received, startMain, startIsolated } = setup();
    const main = startMain();
    const attacker = new MessageChannel();
    cleanups.push(() => {
      attacker.port1.close();
      attacker.port2.close();
    });
    const stolen: unknown[] = [];
    attacker.port1.addEventListener('message', (e) => stolen.push((e as MessageEvent).data));
    attacker.port1.start();
    // source 不是這個 window（例如 iframe 或偽造）
    win.dispatchEvent(
      new MessageEvent('message', {
        data: { ns: BRIDGE_NS, type: 'hello' },
        source: null,
        ports: [attacker.port2],
      }),
    );
    main.send(consoleEvent(1));
    await flush();
    expect(stolen).toEqual([]);
    // 真的 ISOLATED 握手後仍拿到暫存
    startIsolated();
    await settled(() => expect(received.map((e) => e.id)).toEqual(['e1']));
  });

  it('namespace 錯誤或沒有 port 的 hello 被忽略', async () => {
    const { win, received, startMain, startIsolated } = setup();
    const main = startMain();
    const other = new MessageChannel();
    cleanups.push(() => {
      other.port1.close();
      other.port2.close();
    });
    const stolen: unknown[] = [];
    other.port1.addEventListener('message', (e) => stolen.push((e as MessageEvent).data));
    other.port1.start();
    win.postMessage({ ns: 'other', type: 'hello' }, '*', [other.port2]);
    win.postMessage({ ns: BRIDGE_NS, type: 'hello' }, '*', []);
    await flush();
    main.send(consoleEvent(1));
    await flush();
    expect(stolen).toEqual([]);
    startIsolated();
    await settled(() => expect(received.map((e) => e.id)).toEqual(['e1']));
  });

  it('帶新 port 的重握手後，事件改從新 port 送出', async () => {
    const { win, received, startMain, startIsolated } = setup();
    const main = startMain();
    startIsolated();
    await flush();
    main.send(consoleEvent(1));
    await settled(() => expect(received.map((e) => e.id)).toEqual(['e1']));

    const next = new MessageChannel();
    cleanups.push(() => {
      next.port1.close();
      next.port2.close();
    });
    const viaNext: string[] = [];
    next.port1.addEventListener('message', (e) => {
      viaNext.push(((e as MessageEvent).data as { event: TimelineEvent }).event.id);
    });
    next.port1.start();
    win.postMessage({ ns: BRIDGE_NS, type: 'hello' }, '*', [next.port2]);
    await flush();
    main.send(consoleEvent(2));
    await settled(() => expect(viaNext).toEqual(['e2']));
    expect(received.map((e) => e.id)).toEqual(['e1']);
  });

  it('網頁事後覆寫 window.postMessage 不影響 MAIN 廣播 ready', async () => {
    const { win, startMain } = setup();
    const seen: unknown[] = [];
    win.addEventListener('message', (e) => seen.push((e as MessageEvent).data));
    const main = startMain();
    const hijack = vi.fn();
    (win as unknown as { postMessage: unknown }).postMessage = hijack;
    main.announce();
    await flush();
    expect(hijack).not.toHaveBeenCalled();
    expect(seen).toEqual([
      { ns: BRIDGE_NS, type: 'ready' },
      { ns: BRIDGE_NS, type: 'ready' },
    ]);
  });
});

describe('同頁其他 window message 監聽者', () => {
  it('握手後只看得到 ready／hello，收不到任何事件內容', async () => {
    const { win, received, startMain, startIsolated } = setup();
    const seen: unknown[] = [];
    win.addEventListener('message', (e) => seen.push((e as MessageEvent).data));
    const main = startMain();
    main.send(consoleEvent(1));
    startIsolated();
    await flush();
    main.send(consoleEvent(2));
    main.send(consoleEvent(3));
    await settled(() => expect(received).toHaveLength(3));
    expect(seen.length).toBeGreaterThan(0);
    for (const data of seen) {
      expect(Object.keys(data as object).sort()).toEqual(['ns', 'type']);
      expect(['ready', 'hello']).toContain((data as { type: string }).type);
    }
    expect(JSON.stringify(seen)).not.toContain('secret-');
  });
});

describe('ISOLATED 端驗證 port 上的資料', () => {
  it('不合格資料被丟棄，合格資料被截斷後交出', async () => {
    const { received, channels, startIsolated } = setup();
    startIsolated();
    await flush();
    const port2 = channels[0]!.port2;
    const longUrl = `https://x.test/${'a'.repeat(3000)}`;
    // 不合格：namespace 錯、type 錯、ISOLATED 自己產生的類型、缺欄位、非物件
    port2.postMessage({ ns: 'nope', type: 'event', event: consoleEvent(1) });
    port2.postMessage({ ns: BRIDGE_NS, type: 'hello', event: consoleEvent(2) });
    port2.postMessage({ ns: BRIDGE_NS, type: 'event', event: { id: 'c', type: 'click', timestamp: 1, selector: 'a', text: '' } });
    port2.postMessage({ ns: BRIDGE_NS, type: 'event', event: { id: 'x', type: 'console', timestamp: 1, level: 'info', message: 'm', count: 1 } });
    port2.postMessage({ ns: BRIDGE_NS, type: 'event', event: 'string' });
    port2.postMessage('garbage');
    // 合格：網路事件，欄位過長
    port2.postMessage({
      ns: BRIDGE_NS,
      type: 'event',
      event: {
        id: 'n1',
        type: 'network',
        timestamp: 1,
        method: 'POST',
        url: longUrl,
        status: 500,
        durationMs: 12,
        isFailed: true,
        failureKind: 'http',
        isContext: true,
        requestHeaders: { 'content-type': 'application/json', bad: 42 },
        responseBody: 'b'.repeat(6000),
      },
    });
    await settled(() => expect(received).toHaveLength(1));
    const event = received[0] as NetworkEvent;
    expect(event.url).toHaveLength(LIMITS.urlChars);
    expect(event.responseBody).toHaveLength(LIMITS.failedBodyChars);
    expect(event.bodyTruncated).toBe(true);
    expect(event.requestHeaders).toEqual({ 'content-type': 'application/json' });
    expect(event).not.toHaveProperty('isContext');
  });
});

describe('sanitizeEvent', () => {
  it('成功請求 body 截到 okBodyChars；未知 failureKind 被移除', () => {
    const event = sanitizeEvent({
      id: 'n',
      type: 'network',
      timestamp: 1,
      method: 'GET',
      url: '/a',
      status: 200,
      durationMs: 1,
      isFailed: false,
      failureKind: 'evil',
      // T058：okBodyChars 調成 5120，資料加長到超過新上限
      responseBody: 'x'.repeat(9000),
    }) as NetworkEvent;
    expect(event.responseBody).toHaveLength(LIMITS.okBodyChars);
    expect(event.bodyTruncated).toBe(true);
    expect(event).not.toHaveProperty('failureKind');
  });

  describe('T058：疑似業務錯誤欄位', () => {
    const net = (extra: Record<string, unknown>) =>
      sanitizeEvent({
        id: 'n',
        type: 'network',
        timestamp: 1,
        method: 'POST',
        url: '/login',
        status: 200,
        durationMs: 1,
        isFailed: false,
        ...extra,
      }) as NetworkEvent;

    it('suspectedBusinessError: true 與 code／message 原樣保留', () => {
      const event = net({ suspectedBusinessError: true, businessCode: '1001', businessMessage: 'Wrong password' });
      expect(event).toMatchObject({ suspectedBusinessError: true, businessCode: '1001', businessMessage: 'Wrong password' });
    });

    it('suspectedBusinessError: "yes" 被丟掉，連帶 code／message 也不收', () => {
      const event = net({ suspectedBusinessError: 'yes', businessCode: '1', businessMessage: 'm' });
      expect(event).not.toHaveProperty('suspectedBusinessError');
      expect(event).not.toHaveProperty('businessCode');
      expect(event).not.toHaveProperty('businessMessage');
    });

    it('businessMessage 300 字截到 200、businessCode 100 字截到 64；非字串被丟掉', () => {
      const event = net({ suspectedBusinessError: true, businessCode: 'C'.repeat(100), businessMessage: 'm'.repeat(300) });
      expect(event.businessMessage).toHaveLength(LIMITS.businessMessageChars);
      expect(event.businessMessage).toHaveLength(200);
      expect(event.businessCode).toHaveLength(LIMITS.businessCodeChars);
      const typed = net({ suspectedBusinessError: true, businessCode: 1001, businessMessage: { x: 1 } });
      expect(typed.suspectedBusinessError).toBe(true);
      expect(typed).not.toHaveProperty('businessCode');
      expect(typed).not.toHaveProperty('businessMessage');
    });

    it('businessCode／businessMessage 為空字串或純空白時不寫入，suspectedBusinessError 仍為 true', () => {
      const empty = net({ suspectedBusinessError: true, businessCode: '', businessMessage: '' });
      expect(empty.suspectedBusinessError).toBe(true);
      expect(empty).not.toHaveProperty('businessCode');
      expect(empty).not.toHaveProperty('businessMessage');
      const blank = net({ suspectedBusinessError: true, businessCode: '   ', businessMessage: ' \n\t ' });
      expect(blank.suspectedBusinessError).toBe(true);
      expect(blank).not.toHaveProperty('businessCode');
      expect(blank).not.toHaveProperty('businessMessage');
      // 有值時保留原字串，不 trim 內容
      const padded = net({ suspectedBusinessError: true, businessCode: ' 1001 ', businessMessage: '' });
      expect(padded.businessCode).toBe(' 1001 ');
      expect(padded).not.toHaveProperty('businessMessage');
    });

    it('isFailed: true 時三個欄位一律丟掉', () => {
      const event = net({
        isFailed: true,
        failureKind: 'graphql',
        suspectedBusinessError: true,
        businessCode: '1',
        businessMessage: 'm',
      });
      expect(event).toMatchObject({ isFailed: true, failureKind: 'graphql' });
      expect(event).not.toHaveProperty('suspectedBusinessError');
      expect(event).not.toHaveProperty('businessCode');
      expect(event).not.toHaveProperty('businessMessage');
    });

    it('疑似業務錯誤的 responseBody 用 failedBodyChars 上限', () => {
      const event = net({ suspectedBusinessError: true, responseBody: 'x'.repeat(9000) });
      expect(event.responseBody).toHaveLength(LIMITS.failedBodyChars);
      expect(event.bodyTruncated).toBe(true);
    });
  });

  it('console 訊息截到 LIMITS.consoleMessageChars', () => {
    const event = sanitizeEvent({ id: 'c', type: 'console', timestamp: 1, level: 'error', message: 'm'.repeat(5000), count: 1 });
    expect((event as { message: string }).message).toHaveLength(LIMITS.consoleMessageChars);
  });

  it('console stack 超過 10 行被截斷、count 不合法時為 1', () => {
    const stack = Array.from({ length: 25 }, (_, i) => `    at f${i} (x.js:${i})`).join('\n');
    const event = sanitizeEvent({ id: 'c', type: 'console', timestamp: 1, level: 'warn', message: 'm', stack, count: -3 });
    expect(event).toMatchObject({ type: 'console', level: 'warn', count: 1 });
    expect((event as { stack: string }).stack.split('\n')).toHaveLength(LIMITS.stackLines);
  });

  it('navigation 需要 from／to 字串；timestamp 必須是有限數字', () => {
    expect(sanitizeEvent({ id: 'v', type: 'navigation', timestamp: 1, from: '/a', to: '/b' })).toEqual({
      id: 'v',
      type: 'navigation',
      timestamp: 1,
      from: '/a',
      to: '/b',
    });
    expect(sanitizeEvent({ id: 'v', type: 'navigation', timestamp: 1, from: '/a' })).toBeNull();
    expect(sanitizeEvent({ id: 'v', type: 'navigation', timestamp: Number.NaN, from: '/a', to: '/b' })).toBeNull();
    expect(sanitizeEvent(null)).toBeNull();
    expect(sanitizeEvent([1, 2])).toBeNull();
  });
});
