// MAIN ↔ ISOLATED 通道（architecture 第 4 節）
// - MAIN 只用 window.postMessage 廣播不含資料的 `ready`；事件一律走 ISOLATED transfer 過來的私有 MessagePort
// - ISOLATED 建立 MessageChannel、保留 port1；port 上收到的資料一律視為不可信，驗證＋截斷後才交出去
// - 通道不是安全邊界：網頁可以偽造 hello／ready 或往 port 塞假資料，最多汙染使用者自己的報告
import type {
  ConsoleEvent,
  NavigationEvent,
  NetworkEvent,
  NetworkFailureKind,
  TimelineEvent,
} from '../types/index.ts';
import { LIMITS } from '../types/index.ts';
import { BRIDGE_NS } from '../types/messages.ts';

// 模組載入時（document_start、網頁腳本執行前）就先抓住，避免網頁之後覆寫
const reflectApply = Reflect.apply;

/** MAIN 啟動時保存的原生方法（由 content/main/index.ts 第一行取得後傳入） */
export interface MainNatives {
  /** `window.postMessage` 原生參照 */
  windowPostMessage: Window['postMessage'];
  /** `EventTarget.prototype.addEventListener` 原生參照 */
  addEventListener: EventTarget['addEventListener'];
  /** `EventTarget.prototype.removeEventListener` 原生參照（僅 dispose 使用） */
  removeEventListener?: EventTarget['removeEventListener'];
  /** `MessagePort.prototype.postMessage` 原生參照 */
  portPostMessage: MessagePort['postMessage'];
}

export interface MainBridge {
  /** 送出事件：已握手就走 port，否則進暫存（上限 LIMITS.bridgeQueue，滿了丟最舊） */
  send(event: TimelineEvent): void;
  /** 再廣播一次 `ready`（重複注入時用來請 ISOLATED 重握手） */
  announce(): void;
  /** 移除 message 監聽（測試用） */
  dispose(): void;
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

function isBridgeMessage(data: unknown, type: 'ready' | 'hello'): boolean {
  return isObject(data) && data.ns === BRIDGE_NS && data.type === type;
}

export function createMainBridge(natives: MainNatives, target: Window = window): MainBridge {
  const queue: TimelineEvent[] = [];
  let port: MessagePort | null = null;

  const post = (message: unknown): void => {
    try {
      reflectApply(natives.windowPostMessage, target, [message, '*']);
    } catch {
      // 廣播失敗只代表這次握手延後，不影響網頁
    }
  };

  const postToPort = (activePort: MessagePort, event: TimelineEvent): boolean => {
    try {
      reflectApply(natives.portPostMessage, activePort, [{ ns: BRIDGE_NS, type: 'event', event }]);
      return true;
    } catch {
      return false;
    }
  };

  const onMessage = (raw: Event): void => {
    try {
      const event = raw as MessageEvent;
      if (event.source !== target) return;
      if (!isBridgeMessage(event.data, 'hello')) return;
      const nextPort = event.ports?.[0];
      if (!nextPort) return;
      // 重握手：直接換成新 port（擴充功能更新、晚注入）
      port = nextPort;
      const pending = queue.splice(0, queue.length);
      for (const item of pending) postToPort(nextPort, item);
    } catch {
      // 內部出錯只放棄這次握手
    }
  };

  reflectApply(natives.addEventListener, target, ['message', onMessage]);
  post({ ns: BRIDGE_NS, type: 'ready' });

  return {
    send(event) {
      if (port && postToPort(port, event)) return;
      queue.push(event);
      if (queue.length > LIMITS.bridgeQueue) queue.splice(0, queue.length - LIMITS.bridgeQueue);
    },
    announce() {
      post({ ns: BRIDGE_NS, type: 'ready' });
    },
    dispose() {
      if (natives.removeEventListener) {
        reflectApply(natives.removeEventListener, target, ['message', onMessage]);
      }
    },
  };
}

// ── ISOLATED 端 ──

export interface IsolatedBridgeOptions {
  /** 驗證、截斷後的事件 */
  onEvent(event: TimelineEvent): void;
  target?: Window;
  /** 測試可替換；預設 `new MessageChannel()` */
  createChannel?: () => MessageChannel;
}

export interface IsolatedBridge {
  dispose(): void;
}

/**
 * 保留最近幾個 port 的監聽：MAIN 先啟動時，ISOLATED 的啟動 hello 與回應 ready 的 hello
 * 會先後送達，MAIN 把暫存送進第一個 port、之後換到第二個；兩個都要聽才不會漏。
 * 上限防止網頁狂發假 ready 讓 port 無限累積。
 */
const MAX_LIVE_PORTS = 4;

export function createIsolatedBridge(options: IsolatedBridgeOptions): IsolatedBridge {
  const target = options.target ?? window;
  const createChannel = options.createChannel ?? (() => new MessageChannel());
  const livePorts: MessagePort[] = [];

  const onPortMessage = (raw: Event): void => {
    const data = (raw as MessageEvent).data as unknown;
    if (!isObject(data) || data.ns !== BRIDGE_NS || data.type !== 'event') return;
    const event = sanitizeEvent(data.event);
    if (event) options.onEvent(event);
  };

  const handshake = (): void => {
    const channel = createChannel();
    channel.port1.addEventListener('message', onPortMessage);
    channel.port1.start();
    livePorts.push(channel.port1);
    while (livePorts.length > MAX_LIVE_PORTS) livePorts.shift()?.close();
    target.postMessage({ ns: BRIDGE_NS, type: 'hello' }, '*', [channel.port2]);
  };

  const onWindowMessage = (raw: Event): void => {
    const event = raw as MessageEvent;
    if (event.source !== target) return;
    if (isBridgeMessage(event.data, 'ready')) handshake();
  };

  target.addEventListener('message', onWindowMessage);
  handshake();

  return {
    dispose() {
      target.removeEventListener('message', onWindowMessage);
      for (const port of livePorts.splice(0, livePorts.length)) port.close();
    },
  };
}

// ── 事件驗證與截斷（MAIN 來的資料一律不可信） ──

const MAX_ID_CHARS = 64;
const MAX_METHOD_CHARS = 16;
const MAX_HEADER_COUNT = 64;
const MAX_HEADER_NAME_CHARS = 256;
const MAX_NOTE_CHARS = 512;
const MAX_STACK_CHARS = 4096;
const FAILURE_KINDS: readonly NetworkFailureKind[] = ['http', 'network', 'graphql', 'trpc'];

function str(value: unknown, max: number): string | null {
  return typeof value === 'string' ? value.slice(0, max) : null;
}

function optStr(value: unknown, max: number): string | undefined {
  return typeof value === 'string' ? value.slice(0, max) : undefined;
}

/** 非空字串（trim 後長度 > 0，同 networkFailure.ts 的 isNonEmptyString）才保留；保留時不 trim 內容 */
function optNonBlankStr(value: unknown, max: number): string | undefined {
  return typeof value === 'string' && value.trim().length > 0 ? value.slice(0, max) : undefined;
}

function finiteNumber(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

/** stack：最多 LIMITS.stackLines 行 */
export function truncateStack(stack: string, maxLines: number = LIMITS.stackLines): string {
  return stack.split('\n').slice(0, maxLines).join('\n').slice(0, MAX_STACK_CHARS);
}

function sanitizeHeaders(value: unknown): Record<string, string> | undefined {
  if (!isObject(value) || Array.isArray(value)) return undefined;
  const result: Record<string, string> = {};
  let count = 0;
  for (const [name, headerValue] of Object.entries(value)) {
    if (count >= MAX_HEADER_COUNT) break;
    if (typeof headerValue !== 'string' || name.length === 0) continue;
    // defineProperty：名稱是 __proto__ 等時也只當普通欄位
    Object.defineProperty(result, name.slice(0, MAX_HEADER_NAME_CHARS), {
      value: headerValue.slice(0, LIMITS.headerValueChars),
      enumerable: true,
      writable: true,
      configurable: true,
    });
    count += 1;
  }
  return result;
}

function sanitizeBase(raw: Record<string, unknown>): { id: string; timestamp: number } | null {
  const id = str(raw.id, MAX_ID_CHARS);
  const timestamp = finiteNumber(raw.timestamp);
  if (!id || timestamp === null) return null;
  return { id, timestamp };
}

function sanitizeConsole(raw: Record<string, unknown>): ConsoleEvent | null {
  const base = sanitizeBase(raw);
  const message = str(raw.message, LIMITS.consoleMessageChars);
  if (!base || message === null) return null;
  if (raw.level !== 'error' && raw.level !== 'warn') return null;
  const count = finiteNumber(raw.count);
  const event: ConsoleEvent = {
    ...base,
    type: 'console',
    level: raw.level,
    message,
    count: count !== null && count >= 1 ? Math.floor(count) : 1,
  };
  if (typeof raw.stack === 'string') event.stack = truncateStack(raw.stack);
  return event;
}

function sanitizeNavigation(raw: Record<string, unknown>): NavigationEvent | null {
  const base = sanitizeBase(raw);
  const from = str(raw.from, LIMITS.urlChars);
  const to = str(raw.to, LIMITS.urlChars);
  if (!base || from === null || to === null) return null;
  return { ...base, type: 'navigation', from, to };
}

function sanitizeNetwork(raw: Record<string, unknown>): NetworkEvent | null {
  const base = sanitizeBase(raw);
  const method = str(raw.method, MAX_METHOD_CHARS);
  const url = str(raw.url, LIMITS.urlChars);
  const status = finiteNumber(raw.status);
  const durationMs = finiteNumber(raw.durationMs);
  if (!base || method === null || url === null || status === null || durationMs === null) {
    return null;
  }
  if (typeof raw.isFailed !== 'boolean') return null;
  const event: NetworkEvent = {
    ...base,
    type: 'network',
    method,
    url,
    status: Math.max(0, Math.min(999, Math.floor(status))),
    durationMs: Math.max(0, durationMs),
    isFailed: raw.isFailed,
  };
  if (FAILURE_KINDS.includes(raw.failureKind as NetworkFailureKind)) {
    event.failureKind = raw.failureKind as NetworkFailureKind;
  }
  // 疑似業務錯誤（architecture 第 18.3 節）：只接受 true；和 isFailed 互斥，isFailed 時三欄一律丟掉
  if (!event.isFailed && raw.suspectedBusinessError === true) {
    event.suspectedBusinessError = true;
    // 空字串或純空白不寫入
    const businessCode = optNonBlankStr(raw.businessCode, LIMITS.businessCodeChars);
    const businessMessage = optNonBlankStr(raw.businessMessage, LIMITS.businessMessageChars);
    if (businessCode !== undefined) event.businessCode = businessCode;
    if (businessMessage !== undefined) event.businessMessage = businessMessage;
  }
  // 失敗與疑似業務錯誤共用較大的 body 上限（architecture 第 18.4 節）
  const bodyLimit = event.isFailed || event.suspectedBusinessError ? LIMITS.failedBodyChars : LIMITS.okBodyChars;
  const note = optStr(raw.networkErrorNote, MAX_NOTE_CHARS);
  const headers = sanitizeHeaders(raw.requestHeaders);
  const requestBody = optStr(raw.requestBody, LIMITS.failedBodyChars);
  const skippedReason = optStr(raw.skippedReason, MAX_NOTE_CHARS);
  if (note !== undefined) event.networkErrorNote = note;
  if (headers) event.requestHeaders = headers;
  if (requestBody !== undefined) event.requestBody = requestBody;
  if (typeof raw.responseBody === 'string') {
    event.responseBody = raw.responseBody.slice(0, bodyLimit);
    if (raw.bodyTruncated === true || raw.responseBody.length > bodyLimit) {
      event.bodyTruncated = true;
    }
  } else if (raw.bodyTruncated === true) {
    event.bodyTruncated = true;
  }
  if (skippedReason !== undefined) event.skippedReason = skippedReason;
  if (raw.aborted === true) event.aborted = true;
  // 只複製上面列出的白名單欄位；其他欄位（含 MAIN 自行塞入的未知欄位）一律忽略
  return event;
}

/** 驗證 MAIN 送來的事件；只接受 console、network、navigation（click／input 由 ISOLATED 自己產生） */
export function sanitizeEvent(raw: unknown): TimelineEvent | null {
  try {
    if (!isObject(raw) || Array.isArray(raw)) return null;
    switch (raw.type) {
      case 'console':
        return sanitizeConsole(raw);
      case 'network':
        return sanitizeNetwork(raw);
      case 'navigation':
        return sanitizeNavigation(raw);
      default:
        return null;
    }
  } catch {
    return null;
  }
}
