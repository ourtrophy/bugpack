// MAIN world：fetch／XHR 攔截（architecture 第 7 節「fetch／XHR 攔截規則」）
// 首要原則：網頁看到的行為不變——
// - 網頁拿到的是原本的 Response／錯誤物件；fetch 回傳的 Promise 照原樣 resolve／reject（unhandledrejection 行為不變）
// - clone() 在把 Response 交給網頁之前同步呼叫；讀取在背景，有上限、有逾時，衍生 Promise 一律吞掉錯誤
// - 所有攔截邏輯包 try/catch，內部出錯只放棄記錄
import { classify, detectBusinessError, isJsonContentType, mimeOf } from '../../core/networkFailure.ts';
import { SENSITIVE_HEADERS, tag } from '../../core/redactionRules.ts';
import { LIMITS, type NetworkEvent } from '../../types/index.ts';
import { maskAsNative, type EmitContext } from './consolePatch.ts';

// 模組載入時（document_start、網頁腳本執行前）先抓住，避免網頁之後覆寫
const reflectApply = Reflect.apply;
const promiseThen = Promise.prototype.then;
const URLCtor = URL;
const URLSearchParamsCtor = typeof URLSearchParams === 'function' ? URLSearchParams : undefined;
const TextDecoderCtor = TextDecoder;
const isArray = Array.isArray;
const objectEntries = Object.entries;
const jsonStringify = JSON.stringify;
const objectHasOwn = Object.hasOwn;
const objectKeys = Object.keys;
const defineProperty = Object.defineProperty;
const ResponseCtor = typeof Response === 'function' ? Response : undefined;
const nativeClone = ResponseCtor?.prototype.clone;
const ReadableStreamCtor = typeof ReadableStream === 'function' ? ReadableStream : undefined;
const nativeGetReader = ReadableStreamCtor?.prototype.getReader;

/** 真的 Response 用載入時保存的原生 clone（網頁事後覆寫 Response.prototype.clone 也不影響）；其他物件（polyfill）才用自己的 */
function cloneResponse(response: Response): Response {
  if (ResponseCtor && nativeClone && response instanceof ResponseCtor) {
    return reflectApply(nativeClone, response, []) as Response;
  }
  return response.clone();
}

/** 同上：原生 ReadableStream 用保存的 getReader */
function getStreamReader(stream: ReadableStream<Uint8Array>): ReadableStreamDefaultReader<Uint8Array> {
  if (ReadableStreamCtor && nativeGetReader && stream instanceof ReadableStreamCtor) {
    return reflectApply(nativeGetReader, stream, []) as ReadableStreamDefaultReader<Uint8Array>;
  }
  return stream.getReader();
}

// 擷取時就遮蔽的 header（不分大小寫，architecture 第 5 節）：名單與標籤都用 redactionRules 的單一來源，
// 這裡不另存一份清單，擷取當下與 pipeline 第二道遮蔽的名單一致
export const REDACTED_HEADER = tag('HEADER');
const MAX_HEADER_COUNT = 64;
const MAX_NOTE_CHARS = 512;

const noop = (): void => {};

export interface NetworkPatchOptions extends EmitContext {
  emit(event: NetworkEvent): void;
  /** 原生 setTimeout／clearTimeout（測試可用 fake timers） */
  setTimeout: (handler: () => void, ms: number) => unknown;
  clearTimeout: (id: unknown) => void;
  /** 相對 URL 的基準（location.href） */
  baseUrl(): string;
  /** 原生 `EventTarget.prototype.addEventListener`（XHR 監聽 loadend／abort 用） */
  addEventListener: EventTarget['addEventListener'];
}

interface RequestContext {
  method: string;
  url: string;
  headers: Record<string, string>;
  requestBody?: string;
  start: number;
  signal?: AbortSignal | null;
}

interface Outcome {
  status: number;
  contentType?: string | null;
  bodyText?: string | null;
  truncated?: boolean;
  networkError?: boolean;
  aborted?: boolean;
  skippedReason?: string;
  note?: string;
}

// ── 共用工具 ──

/** 讀 body 的 Content-Type 白名單 */
export function isReadableContentType(contentType: string | null | undefined): boolean {
  const mime = mimeOf(contentType);
  if (!mime) return false;
  if (isJsonContentType(mime)) return true;
  if (mime === 'application/x-www-form-urlencoded') return true;
  return mime.startsWith('text/') && mime !== 'text/event-stream';
}

function resolveUrl(raw: string, base: string): string {
  let url = raw;
  try {
    url = new URLCtor(raw, base).href;
  } catch {
    // 無法解析就保留原字串
  }
  return url.slice(0, LIMITS.urlChars);
}

function addHeader(target: Record<string, string>, name: unknown, value: unknown): void {
  if (typeof name !== 'string' || name.length === 0) return;
  const key = name.toLowerCase();
  // 用 hasOwn＋defineProperty：名稱是 toString／constructor／__proto__ 時也只當普通欄位
  const exists = objectHasOwn(target, key);
  if (!exists && objectKeys(target).length >= MAX_HEADER_COUNT) return;
  const text = SENSITIVE_HEADERS.has(key) ? REDACTED_HEADER : String(value);
  const merged = exists && !SENSITIVE_HEADERS.has(key) ? `${target[key]}, ${text}` : text;
  defineProperty(target, key, {
    value: merged.slice(0, LIMITS.headerValueChars),
    enumerable: true,
    writable: true,
    configurable: true,
  });
}

/** 三種 header 形式：Headers 物件、[name, value] 陣列、純物件；名稱一律轉小寫，敏感值遮蔽 */
export function normalizeHeaders(init: unknown): Record<string, string> {
  const result: Record<string, string> = {};
  if (typeof init !== 'object' || init === null) return result;
  const headersLike = init as { forEach?: unknown; get?: unknown };
  if (typeof headersLike.forEach === 'function' && typeof headersLike.get === 'function') {
    (init as Headers).forEach((value, name) => addHeader(result, name, value));
  } else if (isArray(init)) {
    for (const pair of init) {
      if (isArray(pair) && pair.length === 2) addHeader(result, pair[0], pair[1]);
    }
  } else {
    for (const [name, value] of objectEntries(init)) addHeader(result, name, value);
  }
  return result;
}

/** request body 只保存字串（URLSearchParams 轉字串），上限 LIMITS.failedBodyChars */
function requestBodyText(body: unknown): string | undefined {
  if (typeof body === 'string') return body.slice(0, LIMITS.failedBodyChars);
  if (URLSearchParamsCtor && body instanceof URLSearchParamsCtor) {
    return body.toString().slice(0, LIMITS.failedBodyChars);
  }
  return undefined;
}

function describeError(error: unknown): string {
  try {
    if (typeof error === 'object' && error !== null) {
      const { name, message } = error as { name?: unknown; message?: unknown };
      return `${typeof name === 'string' ? name : 'Error'}: ${typeof message === 'string' ? message : ''}`.slice(
        0,
        MAX_NOTE_CHARS,
      );
    }
    return String(error).slice(0, MAX_NOTE_CHARS);
  } catch {
    return 'Error';
  }
}

function isAbortError(error: unknown): boolean {
  try {
    return typeof error === 'object' && error !== null && (error as { name?: unknown }).name === 'AbortError';
  } catch {
    return false;
  }
}

function safeCancel(reader: ReadableStreamDefaultReader<Uint8Array>): void {
  try {
    reflectApply(promiseThen, reader.cancel(), [undefined, noop]);
  } catch {
    // 取消失敗不影響網頁
  }
}

/** 依結果組出事件並送出；永不拋錯 */
function finish(ctx: RequestContext, outcome: Outcome, options: NetworkPatchOptions): void {
  try {
    const bodyText = typeof outcome.bodyText === 'string' ? outcome.bodyText : null;
    const scanText = bodyText === null ? null : bodyText.slice(0, LIMITS.errorScanBytes);
    const scanTruncated = Boolean(outcome.truncated) || (bodyText !== null && bodyText.length > LIMITS.errorScanBytes);
    const kind = classify({
      status: outcome.status,
      contentType: outcome.contentType ?? null,
      bodyText: scanText,
      truncated: scanTruncated,
      networkError: outcome.networkError,
      aborted: outcome.aborted,
    });
    const event: NetworkEvent = {
      id: options.nextId(),
      type: 'network',
      timestamp: ctx.start,
      method: ctx.method,
      url: ctx.url,
      status: outcome.status,
      durationMs: Math.max(0, options.now() - ctx.start),
      isFailed: kind !== null,
    };
    if (kind) event.failureKind = kind;
    // 疑似業務錯誤（architecture 第 18.3 節）：只在不是失敗、也不是中止時判定，和 isFailed 互斥
    if (kind === null && !outcome.aborted) {
      const business = detectBusinessError({
        status: outcome.status,
        contentType: outcome.contentType ?? null,
        bodyText: scanText,
        truncated: scanTruncated,
      });
      if (business !== null) {
        event.suspectedBusinessError = true;
        if (business.code !== undefined) event.businessCode = business.code;
        if (business.message !== undefined) event.businessMessage = business.message;
      }
    }
    if (objectKeys(ctx.headers).length > 0) event.requestHeaders = ctx.headers;
    if (ctx.requestBody !== undefined) event.requestBody = ctx.requestBody;
    if (bodyText !== null) {
      // 失敗與疑似業務錯誤共用較大的 body 上限（architecture 第 18.4 節）
      const cap = event.isFailed || event.suspectedBusinessError ? LIMITS.failedBodyChars : LIMITS.okBodyChars;
      event.responseBody = bodyText.slice(0, cap);
      if (outcome.truncated || bodyText.length > cap) event.bodyTruncated = true;
    }
    if (outcome.skippedReason) event.skippedReason = outcome.skippedReason;
    if (outcome.aborted) event.aborted = true;
    if (outcome.note) event.networkErrorNote = outcome.note;
    options.emit(event);
  } catch {
    // 放棄記錄
  }
}

// ── fetch ──

function isRequestLike(input: unknown): input is Request {
  if (typeof input !== 'object' || input === null) return false;
  const candidate = input as { url?: unknown; method?: unknown; headers?: unknown };
  return typeof candidate.url === 'string' && typeof candidate.method === 'string' && typeof candidate.headers === 'object';
}

function describeFetchRequest(input: unknown, init: unknown, options: NetworkPatchOptions): RequestContext {
  const isRequest = isRequestLike(input);
  const initObject = typeof init === 'object' && init !== null ? (init as RequestInit) : undefined;
  const rawUrl = isRequest ? input.url : String(input);
  const rawMethod = initObject?.method ?? (isRequest ? input.method : 'GET');
  // 有 init.headers 時會整個取代 Request 自己的 headers（與 new Request(req, init) 一致）
  const rawHeaders = initObject && initObject.headers !== undefined ? initObject.headers : isRequest ? input.headers : undefined;
  const ctx: RequestContext = {
    method: String(rawMethod).toUpperCase().slice(0, 16),
    url: resolveUrl(rawUrl, options.baseUrl()),
    headers: normalizeHeaders(rawHeaders),
    start: options.now(),
    signal: initObject?.signal ?? (isRequest ? input.signal : undefined),
  };
  const body = requestBodyText(initObject?.body);
  if (body !== undefined) ctx.requestBody = body;
  return ctx;
}

interface BodyReadResult {
  text: string;
  truncated: boolean;
}

/** 讀 clone 出來的 body：最多 LIMITS.errorScanBytes，逾時 LIMITS.bodyReadTimeoutMs 就 cancel */
async function readBody(copy: Response, options: NetworkPatchOptions): Promise<BodyReadResult> {
  const reader = getStreamReader(copy.body as ReadableStream<Uint8Array>);
  const decoder = new TextDecoderCtor();
  let text = '';
  let bytes = 0;
  let truncated = false;
  let timedOut = false;
  const timer = options.setTimeout(() => {
    timedOut = true;
    safeCancel(reader);
  }, LIMITS.bodyReadTimeoutMs);
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (timedOut) break;
      if (done) {
        // 正常結束：把多位元組字元的尾端 flush 出來
        text += decoder.decode();
        break;
      }
      if (!value) continue;
      const remaining = LIMITS.errorScanBytes - bytes;
      if (value.byteLength >= remaining) {
        // 只解碼剩餘額度，避免單一超大 chunk 整塊解碼卡住主執行緒
        text += decoder.decode(value.subarray(0, remaining), { stream: true });
        bytes += remaining;
        truncated = true;
        safeCancel(reader);
        break;
      }
      bytes += value.byteLength;
      text += decoder.decode(value, { stream: true });
    }
  } finally {
    options.clearTimeout(timer);
  }
  return { text, truncated: truncated || timedOut };
}

/** 同步檢查要不要讀 body；要讀就立刻 clone()（必須在把 Response 交給網頁前），讀取放背景 */
function inspectResponse(ctx: RequestContext, response: Response, options: NetworkPatchOptions): void {
  const status = response.status;
  const type = response.type;
  let contentType: string | null = null;
  let contentLength = Number.NaN;
  try {
    contentType = response.headers.get('content-type');
    contentLength = Number(response.headers.get('content-length') ?? Number.NaN);
  } catch {
    // headers 讀不到就當沒有
  }
  const skip = (skippedReason: string): void => finish(ctx, { status, contentType, skippedReason }, options);

  if (type === 'opaque' || type === 'opaqueredirect') return skip(`opaque response (${type})`);
  if (status === 204 || status === 304) return skip(`no body (status ${status})`);
  if (response.body === null) return skip('no body');
  if (Number.isFinite(contentLength) && contentLength > LIMITS.maxContentLength) return skip('body too large');
  if (!isReadableContentType(contentType)) {
    return skip(`unsupported content-type: ${mimeOf(contentType) || 'none'}`);
  }

  const copy = cloneResponse(response);
  const reading = readBody(copy, options);
  const done = reflectApply(promiseThen, reading, [
    (result: BodyReadResult) =>
      finish(ctx, { status, contentType, bodyText: result.text, truncated: result.truncated }, options),
    () => finish(ctx, { status, contentType, skippedReason: 'body read failed' }, options),
  ]) as Promise<void>;
  reflectApply(promiseThen, done, [undefined, noop]);
}

export function installFetchPatch(target: { fetch?: typeof fetch }, options: NetworkPatchOptions): void {
  const original = target.fetch;
  if (typeof original !== 'function') return;

  const patched = {
    fetch(this: unknown, ...args: unknown[]): Promise<Response> {
      let ctx: RequestContext | null = null;
      try {
        ctx = describeFetchRequest(args[0], args[1], options);
      } catch {
        ctx = null;
      }
      // 原 fetch 同步拋錯時照原樣拋出
      const result = reflectApply(original, this, args) as Promise<Response>;
      if (!ctx) return result;
      const context = ctx;
      try {
        return reflectApply(promiseThen, result, [
          (response: Response) => {
            try {
              inspectResponse(context, response, options);
            } catch {
              // 放棄記錄
            }
            // 網頁拿到的是原本的 Response 物件
            return response;
          },
          (error: unknown) => {
            try {
              let aborted = isAbortError(error);
              try {
                aborted = aborted || context.signal?.aborted === true;
              } catch {
                // signal 讀不到就只看錯誤名稱
              }
              finish(
                context,
                aborted
                  ? { status: 0, aborted: true, note: describeError(error) }
                  : { status: 0, networkError: true, note: describeError(error) },
                options,
              );
            } catch {
              // 放棄記錄
            }
            // 原樣再拋出同一個錯誤物件
            throw error;
          },
        ]) as Promise<Response>;
      } catch {
        // 原 fetch 回傳的不是原生 Promise：不攔，原樣交還
        return result;
      }
    },
  }.fetch;

  target.fetch = maskAsNative(patched, original) as typeof fetch;
}

// ── XMLHttpRequest ──

interface XhrState {
  ctx: RequestContext;
  aborted: boolean;
  /** send 之後、loadend 之前 */
  active: boolean;
  listening: boolean;
}

function readXhrBody(xhr: XMLHttpRequest, contentType: string | null): Pick<Outcome, 'bodyText' | 'skippedReason'> {
  const responseType = xhr.responseType;
  if (responseType === '' || responseType === 'text') {
    if (!isReadableContentType(contentType)) {
      return { skippedReason: `unsupported content-type: ${mimeOf(contentType) || 'none'}` };
    }
    return { bodyText: xhr.responseText };
  }
  if (responseType === 'json') {
    const response: unknown = xhr.response;
    if (response === null || response === undefined) return { skippedReason: 'empty json response' };
    return { bodyText: jsonStringify(response) };
  }
  return { skippedReason: `responseType ${responseType} not read` };
}

export function installXhrPatch(Xhr: typeof XMLHttpRequest | undefined, options: NetworkPatchOptions): void {
  if (typeof Xhr !== 'function' || !Xhr.prototype) return;
  const proto = Xhr.prototype;
  const originalOpen = proto.open;
  const originalSend = proto.send;
  const originalSetRequestHeader = proto.setRequestHeader;
  if (typeof originalOpen !== 'function' || typeof originalSend !== 'function') return;
  const states = new WeakMap<XMLHttpRequest, XhrState>();

  const finalize = (xhr: XMLHttpRequest): void => {
    try {
      const state = states.get(xhr);
      if (!state || !state.active) return;
      state.active = false;
      const { ctx } = state;
      if (state.aborted) {
        finish(ctx, { status: 0, aborted: true }, options);
        return;
      }
      const status = xhr.status;
      if (status === 0) {
        finish(ctx, { status: 0, networkError: true, note: 'XMLHttpRequest failed (status 0)' }, options);
        return;
      }
      let contentType: string | null = null;
      let contentLength = Number.NaN;
      try {
        contentType = xhr.getResponseHeader('content-type');
        contentLength = Number(xhr.getResponseHeader('content-length') ?? Number.NaN);
      } catch {
        // 讀不到就當沒有
      }
      let body: Pick<Outcome, 'bodyText' | 'skippedReason'>;
      try {
        // 先排除沒有 body 與過大的回應，避免在主執行緒讀取／JSON.stringify 大型內容卡住網頁
        if (status === 204 || status === 304) body = { skippedReason: `no body (status ${status})` };
        else if (Number.isFinite(contentLength) && contentLength > LIMITS.maxContentLength) {
          body = { skippedReason: 'body too large' };
        } else body = readXhrBody(xhr, contentType);
      } catch {
        body = { skippedReason: 'body read failed' };
      }
      finish(ctx, { status, contentType, ...body }, options);
    } catch {
      // 放棄記錄
    }
  };

  /** 每個 xhr 只掛一次：abort 標記中止、loadend 送事件（不影響網頁自己的監聽） */
  const listen = (xhr: XMLHttpRequest): void => {
    reflectApply(options.addEventListener, xhr, [
      'abort',
      () => {
        const current = states.get(xhr);
        if (current) current.aborted = true;
      },
    ]);
    reflectApply(options.addEventListener, xhr, ['loadend', () => finalize(xhr)]);
  };

  const patchedOpen = {
    open(this: XMLHttpRequest, ...args: unknown[]): void {
      reflectApply(originalOpen, this, args);
      try {
        const previous = states.get(this);
        states.set(this, {
          ctx: {
            method: String(args[0]).toUpperCase().slice(0, 16),
            url: resolveUrl(String(args[1]), options.baseUrl()),
            headers: {},
            start: options.now(),
          },
          aborted: false,
          active: false,
          listening: previous?.listening ?? false,
        });
      } catch {
        // 放棄記錄
      }
    },
  }.open;

  const patchedSetRequestHeader = {
    setRequestHeader(this: XMLHttpRequest, ...args: unknown[]): void {
      reflectApply(originalSetRequestHeader, this, args);
      try {
        const state = states.get(this);
        if (state) addHeader(state.ctx.headers, args[0], args[1]);
      } catch {
        // 放棄記錄
      }
    },
  }.setRequestHeader;

  const patchedSend = {
    send(this: XMLHttpRequest, ...args: unknown[]): void {
      try {
        const state = states.get(this);
        if (state) {
          const body = requestBodyText(args[0]);
          if (body !== undefined) state.ctx.requestBody = body;
          state.ctx.start = options.now();
          state.aborted = false;
          state.active = true;
          if (!state.listening) {
            state.listening = true;
            listen(this);
          }
        }
      } catch {
        // 放棄記錄
      }
      try {
        reflectApply(originalSend, this, args);
      } catch (error) {
        const state = states.get(this);
        if (state) state.active = false;
        throw error;
      }
    },
  }.send;

  proto.open = maskAsNative(patchedOpen, originalOpen) as XMLHttpRequest['open'];
  proto.send = maskAsNative(patchedSend, originalSend) as XMLHttpRequest['send'];
  if (typeof originalSetRequestHeader === 'function') {
    proto.setRequestHeader = maskAsNative(
      patchedSetRequestHeader,
      originalSetRequestHeader,
    ) as XMLHttpRequest['setRequestHeader'];
  }
}
