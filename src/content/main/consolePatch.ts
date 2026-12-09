// MAIN world：console.error／console.warn 包裝＋全域 error／unhandledrejection 監聽
// 首要原則：網頁看到的行為不變——先呼叫原函式（保留 this 與參數）、回傳原結果，記錄失敗只放棄記錄
import { truncateStack } from '../../shared/bridge.ts';
import { LIMITS, type ConsoleEvent } from '../../types/index.ts';

// 模組載入時（document_start）先抓住，避免網頁之後覆寫
const reflectApply = Reflect.apply;
const fnToString = Function.prototype.toString;
const objectToString = Object.prototype.toString;
const getOwnDescriptor = Object.getOwnPropertyDescriptor;
const ownKeys = Object.keys;
const isArray = Array.isArray;
const jsonStringify = JSON.stringify;

/** 單一參數序列化上限 */
export const CONSOLE_ARG_CHARS: number = LIMITS.consoleMessageChars;
const MAX_DEPTH = 5;
const MAX_KEYS = 50;

/** 事件 id 與時間來源（index.ts 提供；測試可替換） */
export interface EmitContext {
  now(): number;
  nextId(): string;
}

/**
 * 讓 patch 後的函式看起來和原生一樣：保留 `name`、`length`，`toString()` 回傳原函式的字串。
 * （`Function.prototype.toString.call(fn)` 仍看得出差異，這是已知限制）
 */
export function maskAsNative<T extends object>(wrapper: T, original: unknown): T {
  try {
    const source = original as { name?: unknown; length?: unknown };
    Object.defineProperty(wrapper, 'name', { value: source.name, configurable: true });
    Object.defineProperty(wrapper, 'length', { value: source.length, configurable: true });
    const toStringShim = {
      toString(): string {
        return reflectApply(fnToString, original, []) as string;
      },
    }.toString;
    Object.defineProperty(wrapper, 'toString', {
      value: toStringShim,
      configurable: true,
      writable: true,
      enumerable: false,
    });
  } catch {
    // 偽裝失敗不影響功能
  }
  return wrapper;
}

function isErrorLike(value: unknown): value is Error {
  if (typeof value !== 'object' || value === null) return false;
  if (value instanceof Error) return true;
  return reflectApply(objectToString, value, []) === '[object Error]';
}

function isNodeLike(value: unknown): value is Node {
  if (typeof value !== 'object' || value === null) return false;
  const node = value as { nodeType?: unknown; nodeName?: unknown };
  return typeof node.nodeType === 'number' && typeof node.nodeName === 'string';
}

function describeError(error: Error): string {
  // 每個屬性只讀一次（可能是網頁的 getter）
  const rawName: unknown = error.name;
  const rawMessage: unknown = error.message;
  const name = typeof rawName === 'string' ? rawName : 'Error';
  const message = typeof rawMessage === 'string' ? rawMessage : '';
  return message ? `${name}: ${message}` : name;
}

/** DOM 節點只描述標籤、id、class，不讀 innerHTML */
function describeNode(node: Node): string {
  if (node.nodeType === 1) {
    const element = node as Element;
    const tag = String(element.tagName).toLowerCase();
    const id = typeof element.id === 'string' && element.id ? `#${element.id}` : '';
    const className = typeof element.className === 'string' ? element.className.trim() : '';
    const classes = className ? `.${className.split(/\s+/).join('.')}` : '';
    return `<${tag}${id}${classes}>`;
  }
  if (node.nodeType === 3) return `#text "${String(node.textContent ?? '').slice(0, 50)}"`;
  return String(node.nodeName);
}

/**
 * 讀網頁傳入的字串而不改動它的內部表示（T033）。
 * V8 讀串接字串（ConsString）的內容（slice、JSON.stringify 等）時，會「就地攤平」：
 * 配置一份平面副本並讓原字串指向它。主控台保存的訊息（上限 1,000 則）留住的正是這個參數字串，
 * 若它原本的組成部分是共用的（例如重複的填充字串），攤平後每則就多留一份完整副本。
 * 先串上一個空白再讀，被攤平的是我們自己建立的暫時字串，網頁的字串維持原狀、暫時字串用完即回收。
 * 看似多餘，請勿簡化成 `value.slice(...)`／`JSON.stringify(value)`，見 T033。
 * 大型字串（例如 5MB）每則會暫時多配置一份同大小字串（約 1ms），刻意不設長度門檻改走直接 slice：
 * 那會讓網頁的大型串接字串被攤平、由主控台保存最多 1,000 則留住，記憶體增長和字串大小成正比（見 T037）。
 */
function detachedCopy(value: string): string {
  return ` ${value}`;
}

/** 取網頁字串的前 max 字，不攤平原字串 */
function sliceDetached(value: string, max: number): string {
  return detachedCopy(value).slice(1, max + 1);
}

/** JSON.stringify 網頁字串，不攤平原字串（`" ...` 去掉開頭的空白） */
function quoteDetached(value: string): string {
  return `"${jsonStringify(detachedCopy(value)).slice(2)}`;
}

function describePrimitive(value: unknown): string {
  switch (typeof value) {
    case 'string':
      return value;
    case 'function':
      return `[Function ${(value as { name?: string }).name || 'anonymous'}]`;
    case 'symbol':
      return (value as symbol).toString();
    case 'bigint':
      return `${String(value)}n`;
    default:
      return String(value);
  }
}

/**
 * 有上限的序列化：處理循環參照（[Circular]）、Error、DOM 節點；
 * 只讀資料屬性，不觸發網頁的 getter（以免改變網頁行為）。
 */
function stringifyBounded(root: object, max: number): string {
  const ancestors: object[] = [];
  let out = '';
  const write = (text: string): boolean => {
    out += text;
    return out.length < max;
  };

  const visit = (value: unknown, depth: number): boolean => {
    if (typeof value === 'string') return write(quoteDetached(value));
    if (typeof value !== 'object' || value === null) return write(describePrimitive(value));
    if (isErrorLike(value)) return write(`[${describeError(value)}]`);
    if (isNodeLike(value)) return write(describeNode(value));
    if (ancestors.includes(value)) return write('[Circular]');
    if (depth >= MAX_DEPTH) return write(isArray(value) ? '[Array]' : '[Object]');

    ancestors.push(value);
    try {
      if (isArray(value)) {
        if (!write('[')) return false;
        const length = Math.min(value.length, MAX_KEYS);
        for (let i = 0; i < length; i += 1) {
          if (i > 0 && !write(', ')) return false;
          const descriptor = getOwnDescriptor(value, i);
          const ok = descriptor && 'value' in descriptor ? visit(descriptor.value, depth + 1) : write('[Getter]');
          if (!ok) return false;
        }
        if (value.length > MAX_KEYS && !write(', …')) return false;
        return write(']');
      }
      if (!write('{')) return false;
      const keys = ownKeys(value);
      const count = Math.min(keys.length, MAX_KEYS);
      for (let i = 0; i < count; i += 1) {
        const key = keys[i] as string;
        if (i > 0 && !write(', ')) return false;
        if (!write(`${jsonStringify(key)}: `)) return false;
        const descriptor = getOwnDescriptor(value, key);
        const ok = descriptor && 'value' in descriptor ? visit(descriptor.value, depth + 1) : write('[Getter]');
        if (!ok) return false;
      }
      if (keys.length > MAX_KEYS && !write(', …')) return false;
      return write('}');
    } finally {
      ancestors.pop();
    }
  };

  visit(root, 0);
  return out.slice(0, max);
}

/** 把 console 參數轉成字串（單筆上限 CONSOLE_ARG_CHARS）；永不拋錯 */
export function serializeArg(value: unknown, max: number = CONSOLE_ARG_CHARS): string {
  try {
    if (typeof value === 'string') return sliceDetached(value, max);
    if (typeof value !== 'object' || value === null) return describePrimitive(value).slice(0, max);
    if (isErrorLike(value)) return describeError(value).slice(0, max);
    if (isNodeLike(value)) return describeNode(value).slice(0, max);
    return stringifyBounded(value, max);
  } catch {
    return '[Unserializable]';
  }
}

function stackOf(value: unknown): string | undefined {
  try {
    if (!isErrorLike(value)) return undefined;
    const stack = (value as { stack?: unknown }).stack;
    return typeof stack === 'string' ? truncateStack(stack) : undefined;
  } catch {
    return undefined;
  }
}

export interface ConsolePatchOptions extends EmitContext {
  console: Console;
  /** 監聽 error／unhandledrejection 的目標（window） */
  target: EventTarget;
  /** 原生 `EventTarget.prototype.addEventListener` */
  addEventListener: EventTarget['addEventListener'];
  emit(event: ConsoleEvent): void;
}

export function installConsolePatch(options: ConsolePatchOptions): void {
  const { emit } = options;
  let busy = false;

  /** 重入保護：序列化（可能碰到網頁的 Error getter）與 emit 期間再進來的記錄一律略過 */
  const guarded = (work: () => void): void => {
    if (busy) return;
    busy = true;
    try {
      work();
    } catch {
      // 記錄失敗只放棄這筆
    } finally {
      busy = false;
    }
  };

  /** 組事件並送出；只在 guarded 內呼叫 */
  const record = (level: ConsoleEvent['level'], message: string, stack: string | undefined): void => {
    const event: ConsoleEvent = {
      id: options.nextId(),
      type: 'console',
      timestamp: options.now(),
      level,
      message: message.slice(0, LIMITS.consoleMessageChars),
      count: 1,
    };
    if (stack) event.stack = stack;
    emit(event);
  };

  const recordArgs = (level: ConsoleEvent['level'], args: unknown[]): void =>
    guarded(() => {
      // 累計長度到上限就停止序列化後面的參數
      let message = '';
      let errorArg: unknown;
      for (let i = 0; i < args.length; i += 1) {
        const separator = i > 0 ? ' ' : '';
        const remaining = LIMITS.consoleMessageChars - message.length - separator.length;
        if (remaining <= 0) break;
        const arg = args[i];
        // stack 取第一個「有被序列化到」的 Error
        if (errorArg === undefined && isErrorLike(arg)) errorArg = arg;
        message += separator + serializeArg(arg, Math.min(CONSOLE_ARG_CHARS, remaining));
      }
      record(level, message, stackOf(errorArg));
    });

  for (const level of ['error', 'warn'] as const) {
    const original = options.console[level];
    if (typeof original !== 'function') continue;
    const wrapped = {
      [level](this: unknown, ...args: unknown[]): unknown {
        // 先呼叫原函式；原函式拋錯就照原樣往外拋（不記錄）
        const result = reflectApply(original, this, args);
        recordArgs(level, args);
        return result;
      },
    }[level]!;
    options.console[level] = maskAsNative(wrapped, original) as Console[typeof level];
  }

  const listen = (type: string, handler: (event: Event) => void): void => {
    reflectApply(options.addEventListener, options.target, [type, handler]);
  };

  listen('error', (raw) =>
    guarded(() => {
      const event = raw as ErrorEvent;
      const error: unknown = event.error;
      const message =
        typeof event.message === 'string' && event.message ? event.message : serializeArg(error);
      record('error', message, stackOf(error));
    }),
  );

  listen('unhandledrejection', (raw) =>
    guarded(() => {
      const reason: unknown = (raw as PromiseRejectionEvent).reason;
      record('error', `Uncaught (in promise) ${serializeArg(reason)}`, stackOf(reason));
    }),
  );
}
