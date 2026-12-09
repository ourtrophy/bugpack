// content/main/consolePatch：console 包裝不改變網頁行為、序列化安全、stack 截斷
import v8 from 'node:v8';
import vm from 'node:vm';
import { beforeAll, describe, expect, it, vi } from 'vitest';
import { installConsolePatch, serializeArg, CONSOLE_ARG_CHARS } from '../src/content/main/consolePatch.ts';
import { LIMITS, type ConsoleEvent } from '../src/types/index.ts';

function setup(emitImpl?: (event: ConsoleEvent) => void) {
  const originalError = vi.fn<(...args: unknown[]) => string>(() => 'error-result');
  const originalWarn = vi.fn<(...args: unknown[]) => void>(() => undefined);
  const fakeConsole = { error: originalError, warn: originalWarn } as unknown as Console;
  const target = new EventTarget();
  const events: ConsoleEvent[] = [];
  let n = 0;
  installConsolePatch({
    console: fakeConsole,
    target,
    addEventListener: EventTarget.prototype.addEventListener,
    emit: emitImpl ?? ((event) => events.push(event)),
    now: () => 1234,
    nextId: () => `c${(n += 1)}`,
  });
  return { fakeConsole, originalError, originalWarn, target, events };
}

describe('console.error／warn 包裝', () => {
  it('原函式被呼叫的次數、參數、this 與回傳值都不變', () => {
    const { fakeConsole, originalError, originalWarn, events } = setup();
    const payload = { a: 1 };
    expect(fakeConsole.error('boom', payload, 3)).toBe('error-result');
    fakeConsole.warn('careful');
    expect(originalError).toHaveBeenCalledTimes(1);
    expect(originalError.mock.calls[0]).toEqual(['boom', payload, 3]);
    expect(originalError.mock.calls[0]?.[1]).toBe(payload);
    expect(originalError.mock.contexts[0]).toBe(fakeConsole);
    expect(originalWarn).toHaveBeenCalledTimes(1);
    expect(events).toEqual([
      { id: 'c1', type: 'console', timestamp: 1234, level: 'error', message: 'boom {"a": 1} 3', count: 1 },
      { id: 'c2', type: 'console', timestamp: 1234, level: 'warn', message: 'careful', count: 1 },
    ]);
  });

  it('其他 this 呼叫時原樣傳給原函式', () => {
    const { fakeConsole, originalError } = setup();
    const other = { tag: 'other' };
    fakeConsole.error.call(other, 'x');
    expect(originalError.mock.contexts[0]).toBe(other);
  });

  it('原函式拋錯時照原樣往外拋', () => {
    const { fakeConsole, originalError, events } = setup();
    const failure = new Error('inner');
    originalError.mockImplementationOnce(() => {
      throw failure;
    });
    expect(() => fakeConsole.error('x')).toThrow(failure);
    expect(events).toHaveLength(0);
  });

  it('emit 出錯不影響網頁呼叫 console.error', () => {
    const { fakeConsole, originalError } = setup(() => {
      throw new Error('emit broken');
    });
    expect(() => fakeConsole.error('x')).not.toThrow();
    expect(originalError).toHaveBeenCalledTimes(1);
  });

  it('循環參照不拋錯，標成 [Circular]', () => {
    const { fakeConsole, events } = setup();
    const loop: Record<string, unknown> = { name: 'loop' };
    loop.self = loop;
    loop.list = [loop];
    expect(() => fakeConsole.error(loop)).not.toThrow();
    expect(events[0]?.message).toBe('{"name": "loop", "self": [Circular], "list": [[Circular]]}');
  });

  it('stack 超過 10 行被截斷', () => {
    const { fakeConsole, events } = setup();
    const error = new TypeError('bad thing');
    error.stack = ['TypeError: bad thing', ...Array.from({ length: 20 }, (_, i) => `    at f${i} (app.js:${i}:1)`)].join('\n');
    fakeConsole.error('Caught:', error);
    expect(events[0]?.message).toBe('Caught: TypeError: bad thing');
    const lines = events[0]?.stack?.split('\n') ?? [];
    expect(lines).toHaveLength(LIMITS.stackLines);
    expect(lines[0]).toBe('TypeError: bad thing');
    expect(lines[9]).toBe('    at f8 (app.js:8:1)');
  });

  it('不觸發網頁物件的 getter', () => {
    const { fakeConsole, events } = setup();
    const getter = vi.fn(() => 'secret');
    const obj = Object.defineProperty({ plain: 1 }, 'lazy', { get: getter, enumerable: true });
    fakeConsole.warn(obj);
    expect(getter).not.toHaveBeenCalled();
    expect(events[0]?.message).toBe('{"plain": 1, "lazy": [Getter]}');
  });

  it('patch 後保留 name、length、toString', () => {
    const { fakeConsole, originalError } = setup();
    expect(fakeConsole.error.name).toBe(originalError.name);
    expect(fakeConsole.error.length).toBe(originalError.length);
    expect(String(fakeConsole.error)).toBe(Function.prototype.toString.call(originalError));
  });
});

describe('serializeArg', () => {
  it('DOM 節點只描述標籤、id、class，不含內容 HTML', () => {
    const div = document.createElement('div');
    div.id = 'main';
    div.className = 'a  b';
    div.appendChild(document.createElement('span')).textContent = 'inner-secret';
    expect(serializeArg(div)).toBe('<div#main.a.b>');
    expect(serializeArg({ el: div })).toBe('{"el": <div#main.a.b>}');
    expect(serializeArg(document.createTextNode('hello'))).toBe('#text "hello"');
  });

  it('單筆上限 2KB', () => {
    expect(serializeArg('x'.repeat(5000))).toHaveLength(CONSOLE_ARG_CHARS);
    const big = Array.from({ length: 40 }, (_, i) => ({ key: `k${i}`, value: 'v'.repeat(100) }));
    expect(serializeArg(big).length).toBeLessThanOrEqual(CONSOLE_ARG_CHARS);
  });

  it('原始型別、函式、symbol、bigint、巢狀 Error', () => {
    expect(serializeArg(undefined)).toBe('undefined');
    expect(serializeArg(null)).toBe('null');
    expect(serializeArg(42)).toBe('42');
    expect(serializeArg(10n)).toBe('10n');
    expect(serializeArg(Symbol('s'))).toBe('Symbol(s)');
    expect(serializeArg(function named() {})).toBe('[Function named]');
    expect(serializeArg({ err: new RangeError('r') })).toBe('{"err": [RangeError: r]}');
  });

  it('會拋錯的 Proxy 不讓序列化拋錯', () => {
    const hostile = new Proxy(
      {},
      {
        ownKeys() {
          throw new Error('nope');
        },
      },
    );
    expect(serializeArg(hostile)).toBe('[Unserializable]');
  });
});

describe('全域錯誤', () => {
  it('error 事件記錄訊息與截斷後的 stack', () => {
    const { target, events } = setup();
    const error = new Error('kaboom');
    error.stack = Array.from({ length: 15 }, (_, i) => `line${i}`).join('\n');
    target.dispatchEvent(new ErrorEvent('error', { message: 'Uncaught Error: kaboom', error }));
    expect(events[0]).toMatchObject({ level: 'error', message: 'Uncaught Error: kaboom' });
    expect(events[0]?.stack?.split('\n')).toHaveLength(LIMITS.stackLines);
  });

  it('unhandledrejection 記錄 reason', () => {
    const { target, events } = setup();
    const event = Object.assign(new Event('unhandledrejection'), { reason: new Error('async fail') });
    target.dispatchEvent(event);
    expect(events[0]).toMatchObject({ level: 'error', message: 'Uncaught (in promise) Error: async fail' });
    expect(event.defaultPrevented).toBe(false);
  });
});

describe('退件1：重入保護與累計上限', () => {
  it('序列化時網頁的 getter 又呼叫 console.error：不無限遞迴、只記一筆、原函式照常被呼叫', () => {
    const { fakeConsole, originalError, events } = setup();
    let inner = 0;
    const tricky = new Error('base');
    Object.defineProperty(tricky, 'message', {
      get() {
        inner += 1;
        if (inner < 50) fakeConsole.error('from getter');
        return 'tricky';
      },
    });
    expect(() => fakeConsole.error(tricky)).not.toThrow();
    // 我們讀 message 一次；V8 首次讀 stack 時格式化也可能再讀一次
    expect(inner).toBeLessThanOrEqual(2);
    expect(originalError).toHaveBeenCalledTimes(1 + inner);
    expect(events).toHaveLength(1);
    expect(events[0]?.message).toBe('Error: tricky');
  });

  it('累計長度到上限就停止序列化後面的參數', () => {
    const { fakeConsole, events } = setup();
    // 任何一個 trap 被觸發都代表還在序列化後面的參數
    const touched = vi.fn();
    const late = new Proxy(
      {},
      {
        ownKeys: () => (touched('ownKeys'), []),
        get: (target, key) => (touched('get'), Reflect.get(target, key)),
        getPrototypeOf: (target) => (touched('getPrototypeOf'), Reflect.getPrototypeOf(target)),
      },
    );
    const args = [...Array.from({ length: 10 }, () => 'x'.repeat(CONSOLE_ARG_CHARS)), late];
    fakeConsole.error(...args);
    expect(touched).not.toHaveBeenCalled();
    expect(events[0]?.message.length).toBeLessThanOrEqual(LIMITS.consoleMessageChars);
  });

  it('整筆訊息上限是 LIMITS.consoleMessageChars，單一參數上限不超過它', () => {
    const { fakeConsole, events } = setup();
    expect(CONSOLE_ARG_CHARS).toBeLessThanOrEqual(LIMITS.consoleMessageChars);
    fakeConsole.error('a'.repeat(1500), 'b'.repeat(1500));
    expect(events[0]?.message).toBe(`${'a'.repeat(1500)} ${'b'.repeat(LIMITS.consoleMessageChars - 1501)}`);
    expect(events[0]?.message).toHaveLength(LIMITS.consoleMessageChars);
  });
});

describe('T033：不攤平網頁傳入的串接字串', () => {
  let gc: () => void;

  beforeAll(() => {
    // 開啟 V8 的 gc()（只影響這個測試 worker）
    v8.setFlagsFromString('--expose-gc');
    gc = vm.runInNewContext('gc') as () => void;
  });

  const COUNT = 2_000;
  const PAD = 'e'.repeat(4_096);

  /** GC 後的 heap 使用量 */
  function heapAfterGc(): number {
    gc();
    gc();
    return v8.getHeapStatistics().used_heap_size;
  }

  /**
   * 建 COUNT 個「前綴＋共用 4KB 填充」的串接字串並一直留住（模擬主控台保存的參數），
   * 對每個字串做 read，回傳 GC 後 heap 增加的位元組數。
   * read 若就地攤平字串，每個字串會多留一份 4KB 平面副本（共約 8MB）。
   */
  function retainedGrowth(read: (s: string) => void): number {
    const kept: string[] = [];
    for (let i = 0; i < COUNT; i += 1) kept.push(`storm error #${i}-${Math.random()} ${PAD}`);
    const before = heapAfterGc();
    for (const s of kept) read(s);
    const growth = heapAfterGc() - before;
    // 確保量測期間 kept 一直活著
    expect(kept).toHaveLength(COUNT);
    return growth;
  }

  it('前提：直接 slice 會就地攤平（環境會重現問題，下面的斷言不是空轉）', () => {
    expect(retainedGrowth((s) => void s.slice(0, CONSOLE_ARG_CHARS))).toBeGreaterThan(COUNT * 2_048);
  });

  it('console.error(串接字串) 記錄後，網頁的字串沒有被攤平（不多留副本）', () => {
    const { fakeConsole, originalError } = setup(() => undefined);
    // mockClear：vi.fn 會留住每次呼叫的參數，不清掉會算進增長
    const growth = retainedGrowth((s) => {
      fakeConsole.error(s);
      originalError.mockClear();
    });
    // 攤平時約 COUNT × 4KB ≈ 8MB；不攤平只剩雜訊
    expect(growth).toBeLessThan(COUNT * 512);
  });

  it('物件內的字串（JSON 路徑）同樣不攤平，輸出內容不變', () => {
    const { fakeConsole, originalError } = setup(() => undefined);
    const growth = retainedGrowth((s) => {
      fakeConsole.error({ msg: s });
      originalError.mockClear();
    });
    expect(growth).toBeLessThan(COUNT * 512);
    // 內容與原本 JSON.stringify 的結果一致
    const sample = `quote " back \\ line\n${PAD}`;
    expect(serializeArg({ msg: sample })).toBe(`{"msg": ${JSON.stringify(sample)}}`.slice(0, CONSOLE_ARG_CHARS));
    expect(serializeArg({ empty: '' })).toBe('{"empty": ""}');
    expect(serializeArg(`abc${PAD}`)).toBe(`abc${PAD}`.slice(0, CONSOLE_ARG_CHARS));
    expect(serializeArg('')).toBe('');
  });

  // 邊界：detachedCopy 先串一個空白再去掉，開頭本來就是空白或引號、空字串時都要和直接讀的結果整串相等（T037）
  const EDGE_STRINGS = ['', ' x', '  ', '"q'];

  it.each(EDGE_STRINGS.map((value) => [JSON.stringify(value), value]))(
    '字串參數路徑：%s 的輸出等於 value.slice(0, CONSOLE_ARG_CHARS)',
    (_label, value) => {
      expect(serializeArg(value)).toBe(value.slice(0, CONSOLE_ARG_CHARS));
    },
  );

  it.each(EDGE_STRINGS.map((value) => [JSON.stringify(value), value]))(
    '物件內字串路徑：%s 的輸出等於 JSON.stringify 的結果',
    (_label, value) => {
      expect(serializeArg({ msg: value })).toBe(`{"msg": ${JSON.stringify(value)}}`);
    },
  );
});
