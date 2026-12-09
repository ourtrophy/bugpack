// 網路請求失敗判定（純函式，不碰 chrome.* 與 DOM）
// 規則依據 architecture 第 7 節陷阱 8：GraphQL／tRPC 在 HTTP 200 回傳錯誤的情況
import { LIMITS, type NetworkFailureKind } from '../types/index.ts';

export interface ClassifyInput {
  /** HTTP 狀態碼；0 表示沒有回應（網路錯誤、opaque 等） */
  status: number;
  contentType?: string | null;
  /** 已讀取的 body 文字（最多 LIMITS.errorScanBytes） */
  bodyText?: string | null;
  /** bodyText 是否只讀到前段（超過上限、逾時） */
  truncated?: boolean;
  /** 請求本身失敗（fetch reject、XHR status 0 且非 abort） */
  networkError?: boolean;
  /** 由 AbortController 或 xhr.abort() 中止 */
  aborted?: boolean;
}

/** 截斷而無法解析時的 GraphQL 判定：開頭是 `{ "errors": [ {`（容忍空白） */
const TRUNCATED_GRAPHQL_RE = /^\s*\{\s*"errors"\s*:\s*\[\s*\{/;

/** 取出 MIME type（小寫、去掉參數） */
export function mimeOf(contentType: string | null | undefined): string {
  if (typeof contentType !== 'string') return '';
  return (contentType.split(';')[0] ?? '').trim().toLowerCase();
}

/** `application/json` 或 `application/*+json` */
export function isJsonContentType(contentType: string | null | undefined): boolean {
  const mime = mimeOf(contentType);
  return mime === 'application/json' || /^application\/[a-z0-9.!#$&^_-]+\+json$/.test(mime);
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** 頂層物件有非空的 `errors` 陣列 */
function isGraphqlError(value: unknown): boolean {
  return isPlainObject(value) && Array.isArray(value.errors) && value.errors.length > 0;
}

/** tRPC：`error` 是非 null 物件，且帶有數字 code 或字串 data.code（含 superjson 的 `json` 包裝） */
function isTrpcError(value: unknown): boolean {
  if (!isPlainObject(value)) return false;
  const error = value.error;
  if (!isPlainObject(error)) return false;
  const candidates: unknown[] = [error];
  if (isPlainObject(error.json)) candidates.push(error.json);
  return candidates.some((shape) => {
    if (!isPlainObject(shape)) return false;
    if (typeof shape.code === 'number') return true;
    return isPlainObject(shape.data) && typeof shape.data.code === 'string';
  });
}

function matchesBodyOrBatch(parsed: unknown, check: (value: unknown) => boolean): boolean {
  if (Array.isArray(parsed)) return parsed.some(check);
  return check(parsed);
}

/**
 * 判定請求是否失敗；成功或無法判定時回傳 null。
 * - aborted 一律不算失敗
 * - networkError → 'network'
 * - 4xx／5xx → 'http'
 * - 2xx 且 JSON 類 Content-Type：GraphQL `errors` → 'graphql'，tRPC `error` → 'trpc'
 */
export function classify(input: ClassifyInput): NetworkFailureKind | null {
  if (input.aborted) return null;
  if (input.networkError) return 'network';
  const { status } = input;
  if (status >= 400 && status <= 599) return 'http';
  if (status < 200 || status > 299) return null;
  if (!isJsonContentType(input.contentType)) return null;
  const text = input.bodyText;
  if (typeof text !== 'string' || text.length === 0) return null;

  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    // 只讀到前段時無法解析，退回正則判定 GraphQL 錯誤
    if (input.truncated && TRUNCATED_GRAPHQL_RE.test(text)) return 'graphql';
    return null;
  }
  if (matchesBodyOrBatch(parsed, isGraphqlError)) return 'graphql';
  if (matchesBodyOrBatch(parsed, isTrpcError)) return 'trpc';
  return null;
}

// ───── 疑似業務錯誤（architecture 第 18.3 節，T057）─────

/** 業務錯誤 code 回傳上限（字元），即 LIMITS.businessCodeChars（T058 起統一由 LIMITS 管理） */
export const BUSINESS_CODE_CHARS = LIMITS.businessCodeChars;
/** 業務錯誤 message 回傳上限（字元），即 LIMITS.businessMessageChars */
export const BUSINESS_MESSAGE_CHARS = LIMITS.businessMessageChars;

export interface BusinessErrorInput {
  status: number;
  contentType?: string | null;
  bodyText?: string | null;
  truncated?: boolean;
}

export interface BusinessErrorInfo {
  code?: string;
  message?: string;
}

/**
 * 規則 (e) 的 code 鍵（已轉小寫，鍵名比對大小寫不分）。
 * 有效 code：有限數字或非空白字串（空字串／純空白視為沒有）。
 * 任一有效 code 不在成功集合即符合 (e) 的 code 條件；回傳 code 時優先取第一個非成功值，沒有才取第一個有效值。
 * 鍵：code／errcode／err_code／error_code／errorcode／retcode／ret（architecture 第 18.3 節）。
 */
const BUSINESS_CODE_KEYS = ['code', 'errcode', 'err_code', 'error_code', 'errorcode', 'retcode', 'ret'] as const;
/**
 * 規則 (e) 的訊息鍵（已轉小寫，鍵名比對大小寫不分），依序取第一個非空字串。
 * 鍵：message／msg／errmsg／err_msg／error_msg／error_message／errormessage（涵蓋 errMsg、errorMessage；architecture 第 18.3 節）。
 */
const BUSINESS_MESSAGE_KEYS = [
  'message',
  'msg',
  'errmsg',
  'err_msg',
  'error_msg',
  'error_message',
  'errormessage',
] as const;
/** 規則 (c)：status 字串屬於這些值即疑似 */
const ERROR_STATUS_WORDS = new Set(['error', 'fail', 'failed', 'failure']);
/** 成功集合（code）：字串小寫去空白比對，數字轉字串 */
const SUCCESS_CODES = new Set([
  '0',
  '00',
  '000',
  '0000',
  '200',
  '20000',
  'ok',
  'success',
  'succeed',
  'succeeded',
  'true',
]);
/** 成功字樣（訊息） */
const SUCCESS_MESSAGES = new Set(['ok', 'success', 'succeeded', '成功', '操作成功', '请求成功', '請求成功']);

function normalize(value: string): string {
  return value.trim().toLowerCase();
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0;
}

/** 頂層鍵轉小寫的對照表（同名不同大小寫時取先出現者） */
type LowerKeyMap = Map<string, unknown>;

function lowerKeyMap(body: Record<string, unknown>): LowerKeyMap {
  const map: LowerKeyMap = new Map();
  for (const key of Object.keys(body)) {
    const lower = key.toLowerCase();
    if (!map.has(lower)) map.set(lower, body[key]);
  }
  return map;
}

/** 依 BUSINESS_CODE_KEYS 順序列出所有有效 code（數字有限值或非空白字串），轉成字串 */
function listCodes(keys: LowerKeyMap): string[] {
  const codes: string[] = [];
  for (const key of BUSINESS_CODE_KEYS) {
    const value = keys.get(key);
    if (typeof value === 'number' && Number.isFinite(value)) codes.push(String(value));
    // 空字串／純空白視為沒有 code，繼續找下一個別名鍵
    else if (isNonEmptyString(value)) codes.push(value);
  }
  return codes;
}

/** 第一個不在成功集合的 code */
function pickFailingCode(codes: string[]): string | undefined {
  return codes.find((code) => !SUCCESS_CODES.has(normalize(code)));
}

/** 回傳用的 code：優先取非成功值，沒有就取第一個（含成功值） */
function pickCode(keys: LowerKeyMap): string | undefined {
  const codes = listCodes(keys);
  return pickFailingCode(codes) ?? codes[0];
}

/** 取第一個非空字串的訊息鍵 */
function pickMessageKey(keys: LowerKeyMap): string | undefined {
  for (const key of BUSINESS_MESSAGE_KEYS) {
    const value = keys.get(key);
    if (isNonEmptyString(value)) return value;
  }
  return undefined;
}

/**
 * 規則 (d)：error／err 是非空字串、true、非 0 數字、非空陣列或至少一個鍵的物件。
 * （數字須為非 0 有限數字；null／0／""／false／[]／{} 不算；architecture 第 18.3 節）
 */
function hasTruthyError(error: unknown): boolean {
  if (error === true) return true;
  if (typeof error === 'number') return Number.isFinite(error) && error !== 0;
  if (isNonEmptyString(error)) return true;
  if (Array.isArray(error)) return error.length > 0;
  return isPlainObject(error) && Object.keys(error).length > 0;
}

/** error 欄位別名（小寫） */
const ERROR_FIELD_KEYS = ['error', 'err'] as const;

/** 鍵名一律不分大小寫查找（keys 為頂層小寫鍵對照表） */
function isSuspectedBusinessError(keys: LowerKeyMap): boolean {
  // (a)(b)
  if (keys.get('success') === false || keys.get('ok') === false) return true;
  // (c)
  const status = keys.get('status');
  if (typeof status === 'string' && ERROR_STATUS_WORDS.has(normalize(status))) return true;
  // (d)：error 與追加的 err
  if (ERROR_FIELD_KEYS.some((key) => hasTruthyError(keys.get(key)))) return true;
  // (e)：任一 code 類鍵為非成功值，且有非成功字樣的訊息
  if (pickFailingCode(listCodes(keys)) === undefined) return false;
  const message = pickMessageKey(keys);
  return message !== undefined && !SUCCESS_MESSAGES.has(normalize(message));
}

/**
 * 辨識「HTTP 2xx 但 body 是業務錯誤」的回應；不是或無法判定時回傳 null。
 * 只看頂層，不往 data 內層找；任何輸入都不 throw（MAIN world 內使用）。
 */
export function detectBusinessError(input: BusinessErrorInput): BusinessErrorInfo | null {
  try {
    const { status } = input;
    // 非數字（例如字串 "200"）先擋下，避免比較時被強制轉型放行；正向區間判斷也擋下 NaN
    if (typeof status !== 'number' || !(status >= 200 && status <= 299)) return null;
    const text = input.bodyText;
    if (typeof text !== 'string' || text.length === 0) return null;
    // 容忍後端以 text/html 等回 JSON：去頭空白後以 `{` 開頭也檢查
    if (!isJsonContentType(input.contentType) && !text.trimStart().startsWith('{')) return null;

    let parsed: unknown;
    try {
      parsed = JSON.parse(text);
    } catch {
      // 含截斷而無法解析
      return null;
    }
    if (!isPlainObject(parsed)) return null;
    const keys = lowerKeyMap(parsed);
    if (!isSuspectedBusinessError(keys)) return null;

    const info: BusinessErrorInfo = {};
    const code = pickCode(keys);
    if (code !== undefined) info.code = code.slice(0, BUSINESS_CODE_CHARS);

    // message 依序取訊息鍵、error／err（字串時）、error.message／err.message（物件時）
    let message = pickMessageKey(keys);
    for (const key of ERROR_FIELD_KEYS) {
      if (message !== undefined) break;
      const error = keys.get(key);
      if (isNonEmptyString(error)) message = error;
      else if (isPlainObject(error) && isNonEmptyString(error.message)) message = error.message;
    }
    if (message !== undefined) info.message = message.slice(0, BUSINESS_MESSAGE_CHARS);
    return info;
  } catch {
    return null;
  }
}
