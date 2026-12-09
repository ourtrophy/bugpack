// EventBuffer：分類配額、截斷、最壞情況記憶體、dashcam／manual 時間清除
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createEventBuffer } from '../src/core/eventBuffer.ts';
import { LIMITS } from '../src/types/index.ts';
import type {
  ConsoleEvent,
  NavigationEvent,
  NetworkEvent,
  TimelineEvent,
} from '../src/types/index.ts';

let seq = 0;

function consoleEvt(
  level: 'error' | 'warn',
  timestamp = 0,
  extra: Partial<ConsoleEvent> = {},
): ConsoleEvent {
  return {
    id: `c${seq++}`,
    type: 'console',
    timestamp,
    level,
    message: `${level} ${seq}`,
    count: 1,
    ...extra,
  };
}

function netEvt(isFailed: boolean, timestamp = 0, extra: Partial<NetworkEvent> = {}): NetworkEvent {
  return {
    id: `n${seq++}`,
    type: 'network',
    timestamp,
    method: 'GET',
    url: `/api/item/${seq}`,
    status: isFailed ? 500 : 200,
    durationMs: 3,
    isFailed,
    ...extra,
  };
}

function navEvt(timestamp = 0, extra: Partial<NavigationEvent> = {}): NavigationEvent {
  return { id: `v${seq++}`, type: 'navigation', timestamp, from: '/a', to: '/b', ...extra };
}

function countBy(events: TimelineEvent[], pred: (e: TimelineEvent) => boolean): number {
  return events.filter(pred).length;
}

const isOk = (e: TimelineEvent) => e.type === 'network' && !e.isFailed;
const isError = (e: TimelineEvent) => e.type === 'console' && e.level === 'error';
const isWarn = (e: TimelineEvent) => e.type === 'console' && e.level === 'warn';

describe('分類配額', () => {
  it('灌 1000 筆成功 API 後，先前 5 筆 console error 全在、networkOk 只剩 60、總數 ≤ 340', () => {
    const buf = createEventBuffer({ mode: 'manual', now: () => 0 });
    const errors = Array.from({ length: 5 }, (_, i) => consoleEvt('error', i));
    errors.forEach((e) => buf.push(e));
    for (let i = 0; i < 1000; i++) buf.push(netEvt(false, 10 + i));

    const { events, dropped } = buf.snapshot();
    const errorIds = events.filter(isError).map((e) => e.id);
    expect(errorIds).toEqual(errors.map((e) => e.id));
    expect(countBy(events, isOk)).toBe(LIMITS.bufferQuota.networkOk);
    expect(events.length).toBeLessThanOrEqual(LIMITS.bufferTotal);
    // 留下的是最新的 networkOk 配額筆數
    const okTimestamps = events.filter(isOk).map((e) => e.timestamp);
    expect(okTimestamps[0]).toBe(10 + 1000 - LIMITS.bufferQuota.networkOk);
    expect(dropped.quota).toBe(1000 - LIMITS.bufferQuota.networkOk);
    expect(dropped.expired).toBe(0);
  });

  it('T058：先推 5 筆疑似業務錯誤，再灌 1000 筆成功 API → 5 筆全在、networkOk 剛好 60、總數 ≤ bufferTotal', () => {
    const buf = createEventBuffer({ mode: 'manual', now: () => 0 });
    const suspects = Array.from({ length: 5 }, (_, i) =>
      netEvt(false, i, { suspectedBusinessError: true, businessCode: '1001', businessMessage: 'Wrong password' }),
    );
    suspects.forEach((e) => buf.push(e));
    for (let i = 0; i < 1000; i++) buf.push(netEvt(false, 10 + i));

    const { events } = buf.snapshot();
    const isSuspect = (e: TimelineEvent) => e.type === 'network' && e.suspectedBusinessError === true;
    const isPlainOk = (e: TimelineEvent) => isOk(e) && !isSuspect(e);
    expect(events.filter(isSuspect).map((e) => e.id)).toEqual(suspects.map((e) => e.id));
    expect(countBy(events, isPlainOk)).toBe(60);
    expect(countBy(events, isPlainOk)).toBe(LIMITS.bufferQuota.networkOk);
    expect(events.length).toBeLessThanOrEqual(LIMITS.bufferTotal);
  });

  it('T058：疑似業務錯誤的 body 用 failedBodyChars 上限', () => {
    const buf = createEventBuffer({ mode: 'manual' });
    buf.push(netEvt(false, 1, { suspectedBusinessError: true, responseBody: 'x'.repeat(9000) }));
    const [event] = buf.snapshot().events as NetworkEvent[];
    expect(event!.responseBody).toHaveLength(LIMITS.failedBodyChars);
    expect(event!.bodyTruncated).toBe(true);
  });

  it('灌 100 筆 warn 後 error 仍在（warn 不擠 error）', () => {
    const buf = createEventBuffer({ mode: 'manual', now: () => 0 });
    const errors = Array.from({ length: 5 }, (_, i) => consoleEvt('error', i));
    errors.forEach((e) => buf.push(e));
    for (let i = 0; i < 100; i++) buf.push(consoleEvt('warn', 10 + i));

    const { events, dropped } = buf.snapshot();
    expect(countBy(events, isError)).toBe(5);
    expect(countBy(events, isWarn)).toBe(LIMITS.bufferQuota.consoleWarn);
    expect(dropped.quota).toBe(100 - LIMITS.bufferQuota.consoleWarn);
  });

  it('每類都灌超過配額，總數剛好 340，各類不超過自己的配額', () => {
    const buf = createEventBuffer({ mode: 'manual', now: () => 0 });
    for (let i = 0; i < 500; i++) {
      buf.push(navEvt(i));
      buf.push(consoleEvt('error', i));
      buf.push(consoleEvt('warn', i));
      buf.push(netEvt(true, i));
      buf.push(netEvt(false, i));
    }
    const { events } = buf.snapshot();
    expect(events.length).toBe(LIMITS.bufferTotal);
    expect(countBy(events, (e) => e.type === 'navigation')).toBe(150);
    expect(countBy(events, isError)).toBe(50);
    expect(countBy(events, isWarn)).toBe(30);
    expect(countBy(events, (e) => e.type === 'network' && e.isFailed)).toBe(50);
    expect(countBy(events, isOk)).toBe(LIMITS.bufferQuota.networkOk);
    expect(buf.size).toBe(LIMITS.bufferTotal);
  });

  it('被 noiseFilter 濾掉的不進 buffer、不計入 dropped', () => {
    const buf = createEventBuffer({ mode: 'manual' });
    expect(buf.push(netEvt(false, 0, { url: '/app.js' }))).toBe(false);
    expect(buf.push(netEvt(true, 0, { url: '/app.js', status: 404 }))).toBe(true);
    const snap = buf.snapshot();
    expect(snap.events).toHaveLength(1);
    expect(snap.dropped).toEqual({ quota: 0, expired: 0 });
  });
});

describe('截斷', () => {
  it('url、header 值、失敗 body 5120、成功 body 5120，截斷時標 bodyTruncated', () => {
    const buf = createEventBuffer({ mode: 'manual' });
    const long = 'x'.repeat(9000);
    const failed = netEvt(true, 1, {
      url: `/api/${long}`,
      requestHeaders: { 'X-Long': long, 'X-Short': 'ok' },
      requestBody: long,
      responseBody: long,
    });
    buf.push(failed);
    buf.push(netEvt(false, 2, { responseBody: long }));
    buf.push(netEvt(false, 3, { responseBody: 'short' }));

    const [f, ok, okShort] = buf.snapshot().events as NetworkEvent[];
    expect(f!.url).toHaveLength(LIMITS.urlChars);
    expect(f!.requestHeaders!['X-Long']).toHaveLength(LIMITS.headerValueChars);
    expect(f!.requestHeaders!['X-Short']).toBe('ok');
    expect(f!.requestBody).toHaveLength(LIMITS.failedBodyChars);
    expect(f!.responseBody).toHaveLength(LIMITS.failedBodyChars);
    expect(f!.bodyTruncated).toBe(true);
    expect(ok!.responseBody).toHaveLength(LIMITS.okBodyChars);
    expect(ok!.bodyTruncated).toBe(true);
    expect(okShort!.responseBody).toBe('short');
    expect(okShort!.bodyTruncated).toBeUndefined();
    // 不改呼叫端的原物件
    expect(failed.url.length).toBeGreaterThan(LIMITS.urlChars);
    expect(failed.bodyTruncated).toBeUndefined();
  });

  it('stack 只留前 10 行', () => {
    const buf = createEventBuffer({ mode: 'manual' });
    const stack = Array.from({ length: 30 }, (_, i) => `at fn${i}`).join('\n');
    buf.push(consoleEvt('error', 0, { stack }));
    const [e] = buf.snapshot().events as ConsoleEvent[];
    expect(e!.stack!.split('\n')).toHaveLength(LIMITS.stackLines);
  });

  it('console message 截到 2048、stack 每行截到 512', () => {
    const buf = createEventBuffer({ mode: 'manual' });
    const stack = ['short line', 's'.repeat(3000), 'tail'].join('\n');
    buf.push(consoleEvt('error', 0, { message: 'm'.repeat(10_000), stack }));
    const [e] = buf.snapshot().events as ConsoleEvent[];
    expect(e!.message).toHaveLength(LIMITS.consoleMessageChars);
    expect(e!.stack!.split('\n')).toEqual([
      'short line',
      's'.repeat(LIMITS.stackLineChars),
      'tail',
    ]);
  });

  it('截斷不會把代理對（emoji）切成兩半', () => {
    const LONE_HIGH = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])/;
    const buf = createEventBuffer({ mode: 'manual' });
    // 'x' 之後每個 emoji 佔 2 單位，第 2048 個單位剛好是 emoji 的前半
    const emojis = `x${'😀'.repeat(3000)}`;
    buf.push(consoleEvt('error', 0, { message: emojis }));
    buf.push(netEvt(true, 1, { url: `/${'😀'.repeat(3000)}`, responseBody: emojis }));
    const [c, n] = buf.snapshot().events as [ConsoleEvent, NetworkEvent];
    expect(c.message).toHaveLength(LIMITS.consoleMessageChars - 1);
    expect(LONE_HIGH.test(c.message)).toBe(false);
    expect(LONE_HIGH.test(n.url)).toBe(false);
    expect(LONE_HIGH.test(n.responseBody!)).toBe(false);
    expect(n.responseBody).toHaveLength(LIMITS.failedBodyChars - 1);
  });

  it('snapshot 是複本：改它不影響 buffer', () => {
    const buf = createEventBuffer({ mode: 'manual' });
    buf.push(netEvt(true, 0, { requestHeaders: { a: '1' } }));
    const first = buf.snapshot();
    (first.events[0] as NetworkEvent).requestHeaders!.a = 'changed';
    first.events.length = 0;
    first.dropped.quota = 99;
    const second = buf.snapshot();
    expect((second.events[0] as NetworkEvent).requestHeaders!.a).toBe('1');
    expect(second.dropped.quota).toBe(0);
  });
});

describe('最壞情況記憶體（陷阱 19）', () => {
  it('每類灌滿、每筆欄位塞到上限以上，JSON 長度 < 5,000,000', () => {
    const buf = createEventBuffer({ mode: 'manual', now: () => 0 });
    // 刻意灌超過上限的長度，順便驗證截斷有效
    const over = (n: number) => 'y'.repeat(n * 2);
    const headers = Object.fromEntries(
      Array.from({ length: 10 }, (_, i) => [`x-header-${i}`, over(LIMITS.headerValueChars)]),
    );
    // stack 行數與每行長度都給上限 2 倍
    const stack = Array.from({ length: LIMITS.stackLines * 2 }, () =>
      over(LIMITS.stackLineChars),
    ).join('\n');
    const message = over(LIMITS.consoleMessageChars);
    // 灌兩輪，確保每類都滿
    for (let round = 0; round < 2; round++) {
      for (let i = 0; i < LIMITS.bufferQuota.action; i++) {
        buf.push(navEvt(i, { from: over(LIMITS.urlChars), to: over(LIMITS.urlChars) }));
      }
      for (let i = 0; i < LIMITS.bufferQuota.consoleError; i++) {
        buf.push(consoleEvt('error', i, { message, stack }));
      }
      for (let i = 0; i < LIMITS.bufferQuota.consoleWarn; i++) {
        buf.push(consoleEvt('warn', i, { message, stack }));
      }
      for (let i = 0; i < LIMITS.bufferQuota.networkFail; i++) {
        buf.push(
          netEvt(true, i, {
            url: `/api/${over(LIMITS.urlChars)}`,
            requestHeaders: headers,
            requestBody: over(LIMITS.failedBodyChars),
            responseBody: over(LIMITS.failedBodyChars),
          }),
        );
      }
      for (let i = 0; i < LIMITS.bufferQuota.networkOk; i++) {
        buf.push(
          netEvt(false, i, {
            url: `/api/${over(LIMITS.urlChars)}`,
            requestHeaders: headers,
            requestBody: over(LIMITS.okBodyChars),
            responseBody: over(LIMITS.okBodyChars),
          }),
        );
      }
    }
    const snap = buf.snapshot();
    expect(snap.events).toHaveLength(LIMITS.bufferTotal);
    const length = JSON.stringify(snap).length;
    // 實測數字寫進任務單實作紀錄
    console.info(`[T002] 最壞情況 JSON 長度：${length}`);
    // 輸入刻意給上限的兩倍：沒截斷會約 6.4MB，超過門檻
    expect(length).toBeLessThan(5_000_000);
    // 每筆確實被截到上限（不是因為筆數少才過關）
    const failed = snap.events.find((e) => e.type === 'network' && e.isFailed) as NetworkEvent;
    expect(failed.requestBody).toHaveLength(LIMITS.failedBodyChars);
    expect(Object.values(failed.requestHeaders!)).toHaveLength(10);
    const err = snap.events.find((e) => e.type === 'console') as ConsoleEvent;
    expect(err.message).toHaveLength(LIMITS.consoleMessageChars);
    expect(err.stack).toHaveLength(
      LIMITS.stackLines * LIMITS.stackLineChars + LIMITS.stackLines - 1,
    );
  });
});

describe('時間清除', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-11-30T00:00:00Z'));
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it('dashcam：prune() 後無超過 60 秒的事件，dropped.expired 正確', () => {
    const buf = createEventBuffer({ mode: 'dashcam' });
    const t0 = Date.now();
    buf.push(consoleEvt('error', t0));
    buf.push(netEvt(true, t0));
    vi.advanceTimersByTime(30_000);
    buf.push(navEvt(Date.now()));
    vi.advanceTimersByTime(31_000);
    buf.push(netEvt(false, Date.now()));

    expect(buf.prune()).toBe(2);
    const { events, dropped } = buf.snapshot();
    expect(events).toHaveLength(2);
    expect(events.every((e) => Date.now() - e.timestamp <= LIMITS.dashcamWindowMs)).toBe(true);
    expect(dropped).toEqual({ quota: 0, expired: 2 });

    // 剛好 60 秒仍保留，超過才清
    vi.advanceTimersByTime(60_000);
    buf.prune();
    expect(buf.snapshot().events).toHaveLength(1);
    vi.advanceTimersByTime(1);
    buf.prune();
    expect(buf.snapshot().events).toHaveLength(0);
    expect(buf.snapshot().dropped.expired).toBe(4);
  });

  it('manual：推進 10 分鐘後 prune() 不清除', () => {
    const buf = createEventBuffer({ mode: 'manual' });
    buf.push(consoleEvt('error', Date.now()));
    buf.push(navEvt(Date.now()));
    vi.advanceTimersByTime(10 * 60_000);
    expect(buf.prune()).toBe(0);
    const { events, dropped } = buf.snapshot();
    expect(events).toHaveLength(2);
    expect(dropped.expired).toBe(0);
  });

  it('配額淘汰計入 dropped.quota，與 expired 分開', () => {
    const buf = createEventBuffer({ mode: 'dashcam' });
    for (let i = 0; i < LIMITS.bufferQuota.networkOk + 5; i++) buf.push(netEvt(false, Date.now()));
    vi.advanceTimersByTime(61_000);
    buf.prune();
    expect(buf.snapshot().dropped).toEqual({ quota: 5, expired: LIMITS.bufferQuota.networkOk });
  });

  it('startedAt 取建立時間；clear() 清空並重設', () => {
    const buf = createEventBuffer({ mode: 'manual' });
    const t0 = Date.now();
    for (let i = 0; i < 25; i++) buf.push(netEvt(false, t0));
    expect(buf.snapshot().startedAt).toBe(t0);
    vi.advanceTimersByTime(5_000);
    buf.clear();
    const snap = buf.snapshot();
    expect(snap.events).toHaveLength(0);
    expect(snap.dropped).toEqual({ quota: 0, expired: 0 });
    expect(snap.startedAt).toBe(t0 + 5_000);
  });

  it('snapshot 依時間排序（不同類交錯推入）', () => {
    const buf = createEventBuffer({ mode: 'manual', now: () => 0 });
    buf.push(netEvt(false, 30));
    buf.push(consoleEvt('error', 10));
    buf.push(navEvt(20));
    buf.push(consoleEvt('warn', 10));
    const ts = buf.snapshot().events.map((e) => [e.timestamp, e.type]);
    expect(ts).toEqual([
      [10, 'console'],
      [10, 'console'],
      [20, 'navigation'],
      [30, 'network'],
    ]);
  });
});
