// 遮蔽引擎（T007）：純函式，不讀設定、不碰 chrome.*；規則常數都在 redactionRules.ts。
// 套用順序：Layer 2（JSON／form-urlencoded）→ 1b（URL 參數）→ 1（金鑰樣式）→ 3（個資，可關）→ 4（自訂黑名單）。
// 已經是 `[REDACTED_*]` 標籤的片段一律跳過，不再遮、不重複計數。
// 所有掃描與正則都要維持線性時間（第 1 輪退件第 1 點：ReDoS）。
import type { RedactFn } from './pipeline.ts';
import type { BugPackPayload, RedactionSummary, TimelineEvent } from '../types/index.ts';
import {
  CARD_CANDIDATE_PATTERN,
  EMAIL_PATTERN,
  KEEP_LITERAL_VALUES,
  ARRAY_VALUE_FIELD,
  KEY_PATTERN_RULES,
  KNOWN_TAG_PATTERN,
  REDACTION_KINDS,
  SENSITIVE_HEADERS,
  SENSITIVE_KEY_PREFILTER,
  PARAM_PATTERN,
  TAG_PATTERN,
  TEXT_AUTH_SCHEME,
  TEXT_PARAM_VALUE,
  TEXT_VALUE_IS_KEY,
  URL_ONLY_SENSITIVE_PARAMS,
  URL_USERINFO_PATTERN,
  compileBlacklist,
  isCardNumber,
  isSensitiveKey,
  isSensitiveUrlParam,
  keepTextParamValue,
  keepsNumericValue,
  normalizeKey,
  redactsArrayValueField,
  tag,
  type KeyPatternRule,
  type RedactionKind,
} from './redactionRules.ts';

export interface RedactOptions {
  /** Layer 3（Email、信用卡）是否開啟 */
  redactPii: boolean;
  /** Layer 4 自訂黑名單 */
  customBlacklist: readonly string[];
}

/** 各種標籤新增的數量，key 為 REDACTION_KINDS */
export type RedactCounts = Record<string, number>;

/** 預先編好的設定，避免每段文字都重編黑名單正則 */
interface Compiled {
  redactPii: boolean;
  blacklist: RegExp | null;
}

function compile(opts: RedactOptions): Compiled {
  return { redactPii: opts.redactPii, blacklist: compileBlacklist(opts.customBlacklist) };
}

/** JSON 巢狀、字串內嵌 JSON 的遞迴上限；超過就退回純文字處理 */
const MAX_DEPTH = 64;

/**
 * 「解碼後再掃」的層數上限（percent-encoding 解碼、JSON 跳脫解一層共用）。
 * 第 2 輪退件第 1 點：沒有上限會指數爆炸或 stack overflow。
 */
const MAX_DECODE_DEPTH = 2;

/** 候選 JSON key 的最長長度；超過就放棄這個起點 */
const KEY_MAX_CHARS = 128;

const FULL_TAG = /^\[REDACTED_[A-Z_]+\]$/;
/** 第一個已知種類的標籤（和 countRedactionTags 一致，未知種類不算） */
const FIRST_KNOWN_TAG = new RegExp(KNOWN_TAG_PATTERN.source);

function isTag(text: string): boolean {
  return FULL_TAG.test(text);
}

/**
 * redactText 的計數（T025）：每次產生標籤時直接累加，不再用「前後標籤數相減」
 * （被取代的值本身含同種標籤時，相減會少算）。null＝不計數（createRedactor 的摘要依輸出重數）。
 */
let tally: RedactCounts | null = null;

function count(kind: string): void {
  if (tally && (REDACTION_KINDS as readonly string[]).includes(kind)) {
    tally[kind] = (tally[kind] ?? 0) + 1;
  }
}

/** 產生一個新標籤並計數 */
function emit(kind: RedactionKind): string {
  count(kind);
  return tag(kind);
}

/** 只對標籤以外的片段套用 fn，標籤原樣保留 */
function mapOutsideTags(text: string, fn: (segment: string) => string): string {
  if (!text.includes('[REDACTED_')) return fn(text);
  let out = '';
  let last = 0;
  for (const match of text.matchAll(TAG_PATTERN)) {
    out += fn(text.slice(last, match.index)) + match[0];
    last = match.index + match[0].length;
  }
  return out + fn(text.slice(last));
}

// ─── Layer 2 fallback：無法 JSON.parse 的文字（被截斷的 body、console 內嵌 JSON）──

interface StringScan {
  end: number;
  closed: boolean;
}

/** 從 `"` 開始掃到對應的結尾引號；沒有結尾（被截斷）時 end 為文字長度 */
function scanString(text: string, start: number): StringScan {
  let i = start + 1;
  while (i < text.length) {
    const ch = text.charCodeAt(i);
    if (ch === 92 /* \ */) i += 2;
    else if (ch === 34 /* " */) return { end: i + 1, closed: true };
    else i++;
  }
  return { end: text.length, closed: false };
}

/**
 * 候選 key：在 KEY_MAX_CHARS 字內遇到結尾引號、且中間沒有 `{`、`}`、換行，回傳結尾引號後一位；
 * 否則回傳 -1（放棄這個起點）。孤立的引號因此不會讓後面整段錯位（第 1 輪退件第 3 點）。
 */
function scanKeyCandidate(text: string, start: number): number {
  const limit = Math.min(text.length, start + KEY_MAX_CHARS + 2);
  let i = start + 1;
  while (i < limit) {
    const ch = text.charCodeAt(i);
    if (ch === 92 /* \ */) i += 2;
    else if (ch === 34 /* " */) return i + 1;
    else if (ch === 123 || ch === 125 || ch === 10 || ch === 13) return -1;
    else i++;
  }
  return -1;
}

/** 引號前面有奇數個反斜線＝被跳脫的引號 */
function isEscapedQuote(text: string, index: number): boolean {
  let count = 0;
  for (let i = index - 1; i >= 0 && text.charCodeAt(i) === 92; i--) count++;
  return count % 2 === 1;
}

function skipWhitespace(text: string, start: number): number {
  let i = start;
  while (i < text.length && /\s/.test(text[i] as string)) i++;
  return i;
}

/** 從 `{` 或 `[` 掃到對應的結尾括號（略過字串內容）；被截斷時回傳文字長度 */
function scanCompound(text: string, start: number): number {
  let depth = 0;
  let i = start;
  while (i < text.length) {
    const ch = text[i];
    if (ch === '"') {
      i = scanString(text, i).end;
      continue;
    }
    if (ch === '{' || ch === '[') depth++;
    else if (ch === '}' || ch === ']') {
      depth--;
      if (depth === 0) return i + 1;
    }
    i++;
  }
  return text.length;
}

/**
 * T034：從 `[` 掃到對應的結尾（略過字串內容；被截斷時到文字結尾），順便記下「陣列的直接元素是物件、
 * 該物件直接成員名為 `value`」的 key 起點（開頭引號的位置）。和 scanCompound 一樣每個字元掃一次。
 */
function collectArrayValueKeys(text: string, start: number, out: Set<number>): number {
  let depth = 0;
  // 第 2 層（陣列元素）是不是物件
  let elementIsObject = false;
  let i = start;
  while (i < text.length) {
    const ch = text[i];
    if (ch === '"') {
      const scan = scanString(text, i);
      if (
        depth === 2 &&
        elementIsObject &&
        scan.closed &&
        text.slice(i + 1, scan.end - 1) === ARRAY_VALUE_FIELD &&
        text[skipWhitespace(text, scan.end)] === ':'
      ) {
        out.add(i);
      }
      i = scan.end;
      continue;
    }
    if (ch === '{' || ch === '[') {
      depth++;
      if (depth === 2) elementIsObject = ch === '{';
    } else if (ch === '}' || ch === ']') {
      depth--;
      if (depth === 0) return i + 1;
    }
    i++;
  }
  return text.length;
}

const NUMBER_AT = /-?\d[\d.eE+-]*/y;

function decodeJsonKey(raw: string): string {
  try {
    return JSON.parse(`"${raw}"`) as string;
  } catch {
    return raw;
  }
}

const SIMPLE_ESCAPES: Readonly<Record<string, string>> = {
  '"': '"',
  '\\': '\\',
  '/': '/',
  n: '\n',
  r: '\r',
  t: '\t',
  b: '\b',
  f: '\f',
};

interface Unescaped {
  decoded: string;
  /** map[i]＝解碼後第 i 個字元在原文的位置；長度為 decoded.length + 1，最後一格是區段結尾 */
  map: number[];
}

/**
 * 解一層 JSON 字串跳脫，並記下每個字元在原文的位置（遮蔽結果要對應回原文，不重寫其他字元）。
 * - 區段「結尾」被截斷的跳脫（`\`、`\u12`）丟掉。
 * - 區段「中間」無效的跳脫（如 `C:\u12"`）原樣保留，繼續往下處理（第 2 輪退件第 2 點）。
 */
function unescapeWithMap(text: string, start: number, end: number): Unescaped {
  const parts: string[] = [];
  const map: number[] = [];
  let i = start;
  while (i < end) {
    if (text.charCodeAt(i) !== 92 /* \ */) {
      let j = text.indexOf('\\', i);
      if (j === -1 || j > end) j = end;
      parts.push(text.slice(i, j));
      for (let k = i; k < j; k++) map.push(k);
      i = j;
      continue;
    }
    if (i + 1 >= end) break; // 結尾只剩一個反斜線：被截斷
    const next = text[i + 1] as string;
    if (next === 'u') {
      const hex = text.slice(i + 2, Math.min(i + 6, end));
      if (hex.length === 4 && /^[0-9a-fA-F]{4}$/.test(hex)) {
        parts.push(String.fromCharCode(parseInt(hex, 16)));
        map.push(i);
        i += 6;
        continue;
      }
      if (i + 6 > end && /^[0-9a-fA-F]*$/.test(hex)) break; // 結尾被截斷的 \u
    } else {
      const simple = SIMPLE_ESCAPES[next];
      if (simple !== undefined) {
        parts.push(simple);
        map.push(i);
        i += 2;
        continue;
      }
    }
    // 無效的跳脫：反斜線原樣保留，下一個字元照常處理
    parts.push('\\');
    map.push(i);
    i += 1;
  }
  map.push(end);
  return { decoded: parts.join(''), map };
}

/** [start, end) 內有沒有 `\"`；只看這個區段（不可用 indexOf 往後掃到整段文字，會變平方級） */
function hasEscapedQuote(text: string, start: number, end: number): boolean {
  for (let k = start; k < end - 1; k++) {
    if (text.charCodeAt(k) === 92 && text.charCodeAt(k + 1) === 34) return true;
  }
  return false;
}

/** 一段取代：原文 [start, end) 換成 text */
interface Edit {
  start: number;
  end: number;
  text: string;
}

function applyEdits(text: string, edits: readonly Edit[]): string {
  if (edits.length === 0) return text;
  let out = '';
  let last = 0;
  for (const edit of edits) {
    out += text.slice(last, edit.start) + edit.text;
    last = edit.end;
  }
  return out + text.slice(last);
}

/**
 * 原文 [start, end) 是「跳脫過的 JSON」：解一層跳脫後再掃描，遮蔽結果依位置對應回原文
 * （取代文字補一層跳脫），其他字元原封不動。層數受 MAX_DECODE_DEPTH 限制；
 * 各區段互不重疊，每層總工作量 O(N)。
 */
function escapedEdits(text: string, start: number, end: number, depth: number): Edit[] {
  if (depth >= MAX_DECODE_DEPTH || !hasEscapedQuote(text, start, end)) return [];
  const { decoded, map } = unescapeWithMap(text, start, end);
  return jsonEdits(decoded, depth + 1).map((edit) => ({
    start: map[edit.start] as number,
    end: map[edit.end] as number,
    text: JSON.stringify(edit.text).slice(1, -1),
  }));
}

/** 若 start 處是需要遮的值，回傳 [結束位置, 取代文字]；不需要遮（null、布林、空字串、標籤）回傳 null */
function sensitiveValueSpan(text: string, start: number): [number, string] | null {
  const ch = text[start];
  const field = tag('FIELD');
  if (ch === '"') {
    const scan = scanString(text, start);
    const content = text.slice(start + 1, scan.closed ? scan.end - 1 : scan.end);
    if (content === '' || isTag(content)) return null;
    // 被截斷的字串值：保留「沒有結尾引號」的原樣，只換內容
    return [scan.end, scan.closed ? `"${field}"` : `"${field}`];
  }
  if (ch === '-' || (ch !== undefined && ch >= '0' && ch <= '9')) {
    NUMBER_AT.lastIndex = start;
    const match = NUMBER_AT.exec(text);
    if (!match) return null;
    return [start + match[0].length, `"${field}"`];
  }
  if (ch === '{' || ch === '[') return [scanCompound(text, start), `"${field}"`];
  return null;
}

/**
 * 掃描 `"key": value`，回傳依位置排序、互不重疊的取代清單：
 * - 敏感 key 的值換成 `[REDACTED_FIELD]`。
 * - 其他字串（非敏感 key 的值、陣列元素、不是 key 的字串，含被截斷的）若內嵌跳脫過的 JSON，
 *   解一層再掃（第 2 輪退件第 3 點 a）。
 * 每個字元在每一層最多被掃常數次，維持線性時間。
 */
function jsonEdits(text: string, depth: number): Edit[] {
  const edits: Edit[] = [];
  // T034：`secrets:[{…,"value":"x"}]` 這類物件陣列中要遮的 `value` key 起點，與目前已掃過的陣列範圍結尾。
  // 已在範圍內的巢狀陣列不再掃（範圍互不重疊，維持線性）。
  const arrayValueKeys = new Set<number>();
  let arrayZoneEnd = -1;
  let i = text.indexOf('"');
  while (i !== -1) {
    if (isEscapedQuote(text, i)) {
      i = text.indexOf('"', i + 1);
      continue;
    }
    const keyEnd = scanKeyCandidate(text, i);
    const colon = keyEnd === -1 ? -1 : skipWhitespace(text, keyEnd);
    if (keyEnd === -1 || text[colon] !== ':') {
      // 不是 key：當成一般字串，內含跳脫 JSON 就解一層再掃
      const scan = scanString(text, i);
      const contentEnd = scan.closed ? scan.end - 1 : scan.end;
      const inner = escapedEdits(text, i + 1, contentEnd, depth);
      if (inner.length > 0) {
        edits.push(...inner);
        i = scan.closed ? text.indexOf('"', scan.end) : -1;
        continue;
      }
      // 沒命中：太長或碰到括號／換行就放棄這個起點、從下一個引號續掃；
      // 否則結尾引號可能其實是下一個字串的開頭（孤立引號造成的錯位），從它續掃
      i = keyEnd === -1 ? text.indexOf('"', i + 1) : keyEnd - 1;
      continue;
    }
    const valueStart = skipWhitespace(text, colon + 1);
    const key = decodeJsonKey(text.slice(i + 1, keyEnd - 1));
    const sensitive = isSensitiveKey(key);
    // 複數 key 的數字值保留（`"prompt_tokens":12`）；值是 `[{` 開頭的物件陣列時往內續掃（D003 第 19 項）
    const pluralKept =
      sensitive &&
      (/[-\d]/.test(text[valueStart] ?? '') ||
        (text[valueStart] === '[' && text[skipWhitespace(text, valueStart + 1)] === '{')) &&
      keepsNumericValue(key);
    if (
      pluralKept &&
      text[valueStart] === '[' &&
      valueStart >= arrayZoneEnd &&
      redactsArrayValueField(key)
    ) {
      arrayZoneEnd = collectArrayValueKeys(text, valueStart, arrayValueKeys);
    }
    // 物件陣列元素的 `value` 只遮字串（數字、物件照常往下）
    const arrayValueField = arrayValueKeys.has(i) && text[valueStart] === '"';
    if ((sensitive && !pluralKept) || arrayValueField) {
      const span = sensitiveValueSpan(text, valueStart);
      if (span) {
        count('FIELD');
        edits.push({ start: valueStart, end: span[0], text: span[1] });
        i = text.indexOf('"', span[0]);
        continue;
      }
    }
    if (text[valueStart] === '"') {
      const scan = scanString(text, valueStart);
      const contentEnd = scan.closed ? scan.end - 1 : scan.end;
      if (!sensitive) edits.push(...escapedEdits(text, valueStart + 1, contentEnd, depth));
      i = scan.closed ? text.indexOf('"', scan.end) : -1;
      continue;
    }
    // 物件、陣列、數字、null、布林：往下續掃
    i = text.indexOf('"', valueStart);
  }
  return edits;
}

/**
 * Layer 2 fallback 入口。第一層沒有命中、但整段含 `\"` 時（不在引號裡的跳脫 JSON，
 * 例如 `{\"password\":\"x\"}`），整段解一層跳脫再掃（第 2 輪退件第 3 點 b）。
 * 解碼層數一律從 0 開始；和 JSON 巢狀深度（MAX_DEPTH）是兩回事，不可混用（第 3 輪退件）。
 */
function redactJsonLike(text: string): string {
  if (!text.includes('"')) return text;
  const edits = jsonEdits(text, 0);
  if (edits.length > 0) return applyEdits(text, edits);
  return applyEdits(text, escapedEdits(text, 0, text.length, 0));
}

// ─── Layer 2：form-urlencoded ───────────────────────────────────────

/**
 * 值不含 `;`：`sessionid=abc;csrftoken=def` 不當成單一欄位整段吞掉。
 * 第一個欄位名不可用 `[` 開頭（T025 第 3 輪）：`[token=abc]` 是 log 寫法，交給文字參數規則，結尾的 `]` 才保得住。
 */
const FORM_PATTERN =
  /^[A-Za-z0-9_.\-%+][A-Za-z0-9_.\-%+[\]]*=[^\s&;]*(?:&[A-Za-z0-9_.\-%+[\]]+=[^\s&;]*)*$/;

function decodeParamName(raw: string): string {
  try {
    return decodeURIComponent(raw.replace(/\+/g, ' '));
  } catch {
    return raw;
  }
}

function keepParamValue(value: string): boolean {
  return KEEP_LITERAL_VALUES.has(value) || isTag(value);
}

/** 某段文字直接跑 redactInline 會新增幾個標籤（不計入 tally，只用來比較） */
function inlineAddedTags(text: string, c: Compiled, decodeDepth: number): number {
  const saved = tally && { ...tally };
  const out = redactInline(text, c, decodeDepth);
  tally = saved;
  return countRedactionTags(out).totalRedacted - countRedactionTags(text).totalRedacted;
}

/**
 * percent-encoding 的參數值：解碼後跑 Layer 1b／1／3／4，有命中就把整個值換成第一個新標籤；
 * 沒編碼或沒命中回傳 null（第 1 輪退件第 4 點）。
 * 解碼層數上限 MAX_DECODE_DEPTH（第 2 輪退件第 1 點：多層編碼會指數爆炸／stack overflow）。
 * T025 第 4 輪：給了 mustBeatPlain 時（一般文字的非敏感 key），值不解碼直接掃就有標籤的話回傳 null，
 * 讓外層只遮值裡面的敏感片段、其餘文字保留；不解碼掃不到、解碼後才有，才是祕密藏在 percent-encoding 裡，整段取代。
 */
function redactEncodedValue(
  value: string,
  c: Compiled,
  plusIsSpace: boolean,
  decodeDepth: number,
  mustBeatPlain = false,
): string | null {
  if (decodeDepth >= MAX_DECODE_DEPTH) return null;
  // 沒有合法的 `%XX` 時解碼不是丟錯就是原樣，先擋掉（大量 `a=%` 時 decodeURIComponent 丟錯很貴）
  if (!/%[0-9A-Fa-f]{2}/.test(value) && !(plusIsSpace && value.includes('+'))) return null;
  let decoded: string;
  try {
    decoded = decodeURIComponent(plusIsSpace ? value.replace(/\+/g, ' ') : value);
  } catch {
    return null;
  }
  if (decoded === value) return null;
  // 不解碼直接掃就有標籤：外層會往值裡面只遮那些片段（值裡的子參數也各自做 percent 檢查），不整段取代。
  // 這次掃描用最大解碼深度（裡面不再解碼），每個值只多一趟、不遞迴，維持線性的常數。
  if (mustBeatPlain && inlineAddedTags(value, c, MAX_DECODE_DEPTH) > 0) return null;
  // 內層的標籤最後只留第一個，內層的計數丟掉，改計留下來的那一個
  const saved = tally && { ...tally };
  const inner = redactInline(decoded, c, decodeDepth + 1);
  tally = saved;
  const added = countRedactionTags(inner).totalRedacted - countRedactionTags(decoded).totalRedacted;
  if (added <= 0) return null;
  const first = inner.match(FIRST_KNOWN_TAG)?.[0];
  if (first) count(first.slice('[REDACTED_'.length, -1));
  return first ?? null;
}

/**
 * form-urlencoded 本體就是查詢字串的編碼。多欄位（含 `&`）時才套 URL 專用名單
 * （如 OAuth 換 token 的 `code`）；單一欄位的 `code=500`、`key=users` 不遮。標籤用 FIELD。
 */
function redactForm(text: string, c: Compiled): string {
  const pairs = text.split('&');
  const multi = pairs.length > 1;
  return pairs
    .map((pair) => {
      const eq = pair.indexOf('=');
      const rawName = pair.slice(0, eq);
      const value = pair.slice(eq + 1);
      if (keepParamValue(value)) return pair;
      const name = decodeParamName(rawName);
      const sensitive =
        isSensitiveKey(name) || (multi && URL_ONLY_SENSITIVE_PARAMS.has(normalizeKey(name)));
      if (sensitive) return `${rawName}=${emit('FIELD')}`;
      const encoded = redactEncodedValue(value, c, true, 0);
      return encoded ? `${rawName}=${encoded}` : pair;
    })
    .join('&');
}

// ─── Layer 1b、1、3、4 ─────────────────────────────────────────────

/**
 * URL 參數與一般文字參數用同一個正則從左到右掃（PARAM_PATTERN），
 * 同一段值只會被一個規則處理一次（T007 第 2 輪退件第 1 點：兩個正則重疊比對會讓解碼次數倍增）。
 * URL 參數連值一起比對；一般文字參數只比對「頭」，值另用 sticky 的 TEXT_PARAM_VALUE 比，
 * 只有要取代時才吃掉值，否則從頭的結尾續掃（T025 第 2 輪退件第 1 點：非敏感 key 不可吃掉後面的參數）。
 * 遞迴（percent 解碼後再跑 redactInline）會用到同一個正則物件，所以每次 exec 前都重設 lastIndex。
 */
function redactParams(segment: string, c: Compiled, decodeDepth: number): string {
  // 同一段文字裡參數名常重複，判斷結果先記下來（大量 `?a=` 時省掉重複切詞）
  const memo = new Map<string, boolean>();
  const urlParamSensitive = (prefix: string, name: string): boolean => {
    const memoKey = `${prefix === ';' ? ';' : '?'}${name}`;
    let result = memo.get(memoKey);
    if (result === undefined) {
      const decodedName = decodeParamName(name);
      // `;` 前綴不是 query 字串，只用共用判斷
      result = prefix === ';' ? isSensitiveKey(decodedName) : isSensitiveUrlParam(decodedName);
      memo.set(memoKey, result);
    }
    return result;
  };
  let out = '';
  let last = 0;
  let pos = 0;
  while (pos < segment.length) {
    PARAM_PATTERN.lastIndex = pos;
    const m = PARAM_PATTERN.exec(segment);
    if (!m) break;
    const start = m.index;
    const headEnd = start + m[0].length;
    let end = headEnd;
    let replacement: string | null = null;
    const [, urlPrefix, urlName, urlValue, plainName, , pyName] = m;
    // Python dict 的 `'name': `（T034）和一般的 `name: ` 走同一套值的處理
    const textName = plainName ?? pyName;
    if (urlPrefix !== undefined) {
      // URL 參數：連值一起處理（和 T025 之前相同）
      const name = urlName ?? '';
      const value = urlValue ?? '';
      if (!keepParamValue(value)) {
        if (urlParamSensitive(urlPrefix, name)) {
          replacement = `${urlPrefix}${name}=${emit('PARAM')}`;
        } else {
          const encoded = redactEncodedValue(value, c, false, decodeDepth);
          if (encoded) replacement = `${urlPrefix}${name}=${encoded}`;
        }
      }
    } else {
      const name = textName ?? '';
      // 一般文字不是 URL：和 `;` 前綴一樣只用共用判斷
      const sensitive = urlParamSensitive(';', name);
      // 認證方案只在敏感 key 後面才算（第 4 輪：移出頭，`Error: token = x` 的 token 不被當成方案吃掉）
      let scheme = '';
      if (sensitive) {
        TEXT_AUTH_SCHEME.lastIndex = headEnd;
        scheme = TEXT_AUTH_SCHEME.exec(segment)?.[0] ?? '';
      }
      const valueStart = headEnd + scheme.length;
      TEXT_PARAM_VALUE.lastIndex = valueStart;
      const raw = TEXT_PARAM_VALUE.exec(segment)?.[0] ?? '';
      // 不含引號的值其實是下一個 key（`Authorization: token = abc`）：不吃，讓下一輪比對那個 key
      TEXT_VALUE_IS_KEY.lastIndex = valueStart;
      const valueIsKey = TEXT_VALUE_IS_KEY.test(segment);
      // 值可能有引號：只換引號裡面，引號原樣保留；`[…]` 連括號整段換
      const quote = raw.startsWith('\\"') ? 2 : /^["'`]/.test(raw) ? 1 : 0;
      const open = raw.slice(0, quote);
      const close = raw.slice(raw.length - quote);
      const value = raw.slice(quote, raw.length - quote);
      if (!valueIsKey && !keepParamValue(value) && !keepTextParamValue(name, value)) {
        // 頭（名稱、分隔、認證方案）原樣保留；Python 寫法含名稱外的單引號
        const head = segment.slice(start, valueStart);
        if (sensitive) {
          // `Authorization: Bearer xxx` 和 Layer 1 的 Bearer 規則輸出一致（TOKEN）
          replacement = `${head}${open}${emit(/^bearer/i.test(scheme) ? 'TOKEN' : 'PARAM')}${close}`;
        } else {
          // 非敏感 key：只有祕密真的藏在 percent-encoding 裡才整段取代（第 4 輪退件第 1 點）
          const encoded = redactEncodedValue(value, c, false, decodeDepth, true);
          if (encoded) replacement = `${head}${open}${encoded}${close}`;
        }
        if (replacement !== null) end = valueStart + raw.length;
      }
    }
    if (replacement !== null) {
      out += segment.slice(last, start) + replacement;
      last = end;
    }
    pos = end > start ? end : start + 1;
  }
  return last === 0 ? segment : out + segment.slice(last);
}

function redactCard(segment: string): string {
  return segment.replace(CARD_CANDIDATE_PATTERN, (match) =>
    isCardNumber(match) ? emit('CARD') : match,
  );
}

/**
 * 快速預篩：任何一條規則要命中，文字裡一定會出現下列其中之一。都沒有就直接跳過
 * （大量短字串，例如 10 萬個 JSON key，不必每個都跑十幾個正則）。
 * 新增規則時這裡要一起補，否則會漏網；回歸樣本會抓到。
 */
const MAY_NEED_REDACTION =
  /["=@]|:\/\/|bearer|eyJ|sk[-_]|[pr]k_|AKIA|ASIA|gh[pousr]_|github_pat_|AIza|xox|-----BEGIN |ya29\.|whsec_|npm_|glpat-|hooks\.slack|\d(?:[ -]?\d){12}/i;

function mayNeedRedaction(text: string, c: Compiled): boolean {
  if (MAY_NEED_REDACTION.test(text)) return true;
  // T025：`password: hunter2` 這種冒號寫法（沒有 `=`、引號）
  if (text.includes(':') && SENSITIVE_KEY_PREFILTER.test(text)) return true;
  return c.blacklist !== null && text.search(c.blacklist) !== -1;
}

/** 依取代字串的 `$1`… 代入擷取組（KEY_PATTERN_RULES 的 replacement 用） */
function expandReplacement(replacement: string, groups: unknown[]): string {
  return replacement.replace(/\$(\d)/g, (_s, n: string) => {
    const group = groups[Number(n) - 1];
    return typeof group === 'string' ? group : '';
  });
}

const EARLY_KEY_RULES = KEY_PATTERN_RULES.filter((rule) => rule.beforeParams);
const LATE_KEY_RULES = KEY_PATTERN_RULES.filter((rule) => !rule.beforeParams);

/** URL 帳密 → 1（PEM）→ 1b → 1（其餘）→ 3 → 4（不含 JSON 掃描） */
function redactInline(text: string, c: Compiled, decodeDepth = 0): string {
  if (!mayNeedRedaction(text, c)) return text;
  // 原有標籤切開的各段彼此獨立：每段各自跑完整條規則，再接回去。結果和「每條規則都掃整段文字」相同，
  // 但標籤很多時不必每條規則都重新切一次整段（T025 第 4 輪：標籤密集的對抗輸入）。
  return mapOutsideTags(text, (segment) => redactInlineSegment(segment, c, decodeDepth));
}

/** redactInline 的單段處理（segment 內沒有原有標籤；每一步產生的新標籤，後面的步驟一律跳過） */
function redactInlineSegment(segment: string, c: Compiled, decodeDepth: number): string {
  // URL 裡的密碼是憑證，不受 redactPii 影響
  let out = segment.replace(URL_USERINFO_PATTERN, (_m, head: string) => `${head}${emit('PARAM')}@`);
  const applyRule = ({ pattern, replacement, validate, kind, hint }: KeyPatternRule): void => {
    // 效能：規則一定會出現的字樣都沒有就整條跳過（不必切段、不必跑正則）
    if (hint && !hint.test(out)) return;
    out = mapOutsideTags(out, (part) =>
      part.replace(pattern, (match: string, ...groups: unknown[]) => {
        if (validate && !validate(match)) return match;
        count(kind);
        return expandReplacement(replacement, groups);
      }),
    );
  };
  // PEM 私鑰要在參數規則之前（`private_key: -----BEGIN …` 不可先被切開）
  EARLY_KEY_RULES.forEach(applyRule);
  out = mapOutsideTags(out, (part) => redactParams(part, c, decodeDepth));
  LATE_KEY_RULES.forEach(applyRule);
  if (c.redactPii) {
    if (out.includes('@')) {
      out = mapOutsideTags(out, (part) => part.replace(EMAIL_PATTERN, () => emit('EMAIL')));
    }
    if (/\d/.test(out)) out = mapOutsideTags(out, redactCard);
  }
  const blacklist = c.blacklist;
  if (blacklist) {
    out = mapOutsideTags(out, (part) => part.replace(blacklist, () => emit('CUSTOM')));
  }
  return out;
}

/** 不是可解析 JSON 的文字：Layer 2 fallback → 1b → 1 → 3 → 4 */
function redactPlain(text: string, c: Compiled): string {
  if (!mayNeedRedaction(text, c)) return text;
  return redactInline(redactJsonLike(text), c);
}

// ─── JSON（可解析）───────────────────────────────────────────────

/** JSON.rawJSON（ES2025）：保留大整數等無法精確轉成 number 的原始寫法；不支援的環境就略過 */
const JSON_EXT = JSON as unknown as {
  rawJSON?: (source: string) => object;
  isRawJSON?: (value: unknown) => boolean;
};

function preserveNumberReviver(_key: string, value: unknown, context?: { source?: string }): unknown {
  if (
    typeof value === 'number' &&
    JSON_EXT.rawJSON &&
    context?.source !== undefined &&
    String(value) !== context.source
  ) {
    return JSON_EXT.rawJSON(context.source);
  }
  return value;
}

function tryParseJson(text: string): object | undefined {
  const trimmed = text.trim();
  const first = trimmed[0];
  const lastCh = trimmed[trimmed.length - 1];
  if (!((first === '{' && lastCh === '}') || (first === '[' && lastCh === ']'))) return undefined;
  try {
    const parsed: unknown = JSON.parse(trimmed, preserveNumberReviver);
    return typeof parsed === 'object' && parsed !== null ? parsed : undefined;
  } catch {
    // 語法錯誤，或巢狀太深造成的 RangeError
    return undefined;
  }
}

/** 超過 MAX_DEPTH 時丟出，由 redactCore 接住並退回純文字處理 */
class DepthExceeded extends Error {}

function redactSensitiveJsonValue(value: unknown): unknown {
  if (value === null || typeof value === 'boolean') return value;
  if (typeof value === 'string' && (value === '' || isTag(value))) return value;
  return emit('FIELD');
}

/**
 * 非空、且每個元素都是物件（不含陣列、null）的陣列，例如 `"tokens":[{"text":"hello"}]`（D003 第 19 項）。
 * 複數敏感 key 遇到這種值時往內逐欄判斷，字串陣列與物件仍整段遮。
 */
function isObjectArray(value: unknown): boolean {
  return (
    Array.isArray(value) &&
    value.length > 0 &&
    value.every(
      (item) =>
        typeof item === 'object' &&
        item !== null &&
        !Array.isArray(item) &&
        // JSON.rawJSON 保留的大整數也是物件，不算（第 2 輪退件第 6 點）
        JSON_EXT.isRawJSON?.(item) !== true,
    )
  );
}

/** JSON 的數字值（含 rawJSON 保留的大整數） */
function isJsonNumber(value: unknown): boolean {
  return typeof value === 'number' || JSON_EXT.isRawJSON?.(value) === true;
}

/** 數字型的卡號（含 rawJSON 保留的大整數）也要遮（第 1 輪退件第 5 點） */
function redactJsonNumber(value: unknown, c: Compiled): unknown {
  if (!c.redactPii) return value;
  const source =
    typeof value === 'number' ? String(value) : (value as { rawJSON?: unknown }).rawJSON;
  if (typeof source === 'string' && /^\d{13,19}$/.test(source) && isCardNumber(source)) {
    return emit('CARD');
  }
  return value;
}

function redactJsonValue(value: unknown, c: Compiled, depth: number): unknown {
  if (depth > MAX_DEPTH) throw new DepthExceeded();
  if (typeof value === 'string') return redactCore(value, c, depth + 1);
  if (typeof value === 'number') return redactJsonNumber(value, c);
  if (typeof value !== 'object' || value === null) return value;
  if (JSON_EXT.isRawJSON?.(value)) return redactJsonNumber(value, c);
  if (Array.isArray(value)) return value.map((item) => redactJsonValue(item, c, depth + 1));
  return redactJsonObject(value, c, depth, false);
}

/**
 * 物件逐欄處理。redactValueField（T034）：這個物件是 `secrets` 這類父 key 的物件陣列元素，
 * 名為 `value` 的字串欄位遮成 FIELD（數字、物件等照常往下）。
 */
function redactJsonObject(
  value: object,
  c: Compiled,
  depth: number,
  redactValueField: boolean,
): object {
  if (depth > MAX_DEPTH) throw new DepthExceeded();
  // Object.fromEntries 用 CreateDataProperty，`__proto__` 這種 key 也只是一般屬性
  return Object.fromEntries(
    Object.entries(value).map(([key, inner]) => {
      const name = redactPlain(key, c);
      if (redactValueField && key === ARRAY_VALUE_FIELD && typeof inner === 'string') {
        return [name, redactSensitiveJsonValue(inner)];
      }
      if (!isSensitiveKey(key)) return [name, redactJsonValue(inner, c, depth + 1)];
      // 複數 key 的數字值、物件陣列不整段遮，往內走一般檢查（卡號、內層 key）；D003 第 19 項
      if ((isJsonNumber(inner) || isObjectArray(inner)) && keepsNumericValue(key)) {
        if (Array.isArray(inner) && redactsArrayValueField(key)) {
          return [
            name,
            inner.map((item: object) => redactJsonObject(item, c, depth + 2, true)),
          ];
        }
        return [name, redactJsonValue(inner, c, depth + 1)];
      }
      return [name, redactSensitiveJsonValue(inner)];
    }),
  );
}

// ─── 對外 API ─────────────────────────────────────────────────────

const FORM_MAX_CHECK = 1024 * 1024;

function redactCore(text: string, c: Compiled, depth = 0): string {
  if (text.length === 0 || !mayNeedRedaction(text, c)) return text;
  if (depth <= MAX_DEPTH) {
    const json = tryParseJson(text);
    if (json !== undefined) {
      const saved = tally && { ...tally };
      try {
        // 成功解析：遞迴處理後輸出緊湊格式
        return JSON.stringify(redactJsonValue(json, c, depth));
      } catch (error) {
        if (!(error instanceof DepthExceeded)) throw error;
        // 巢狀太深：退回純文字處理（JSON 路徑做到一半的計數作廢）
        tally = saved;
      }
    }
  }
  const formHandled =
    text.length <= FORM_MAX_CHECK && FORM_PATTERN.test(text) ? redactForm(text, c) : text;
  return redactPlain(formHandled, c);
}

/** 數文字中所有已知種類的 `[REDACTED_<KIND>]`，給 T009 依實際輸出內容計算摘要 */
export function countRedactionTags(text: string): RedactionSummary {
  const breakdown: Record<string, number> = {};
  let totalRedacted = 0;
  for (const match of text.matchAll(KNOWN_TAG_PATTERN)) {
    const kind = match[1] as string;
    breakdown[kind] = (breakdown[kind] ?? 0) + 1;
    totalRedacted++;
  }
  return { totalRedacted, breakdown };
}

/**
 * 遮蔽一段文字；counts 只算這次新增的標籤（取代時直接累加，見 tally）。
 * 原本就有的標籤不重複計數；被整段取代的值裡原有的標籤不扣回。
 */
export function redactText(text: string, ctx: RedactOptions): { text: string; counts: RedactCounts } {
  tally = {};
  try {
    const out = redactCore(text, compile(ctx));
    // 中途可能還原過快照（tally 換成另一個物件），所以讀目前的 tally
    return { text: out, counts: tally ?? {} };
  } finally {
    tally = null;
  }
}

function redactHeadersWith(
  headers: Readonly<Record<string, string>>,
  c: Compiled | null,
): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [name, value] of Object.entries(headers)) {
    let next = value;
    if (SENSITIVE_HEADERS.has(name.trim().toLowerCase())) {
      if (value !== '' && !isTag(value)) next = tag('HEADER');
    } else if (c) {
      next = redactCore(value, c);
    }
    Object.defineProperty(out, name, { value: next, enumerable: true, writable: true, configurable: true });
  }
  return out;
}

/**
 * 依敏感 header 名單遮值（不分大小寫）。有給 ctx 時，其餘 header 的值也走 redactText
 * （例如自訂 header 裡夾 Bearer、Referer 裡夾 token 參數）。
 */
export function redactHeaders(
  headers: Readonly<Record<string, string>>,
  ctx?: RedactOptions,
): Record<string, string> {
  return redactHeadersWith(headers, ctx ? compile(ctx) : null);
}

/** 事件上要遮的字串欄位；userNote、id、type、method、status 不遮 */
const EVENT_TEXT_FIELDS = [
  'url',
  'selector',
  'text',
  'value',
  'from',
  'to',
  'message',
  'stack',
  'requestBody',
  'responseBody',
  'networkErrorNote',
  // T059：疑似業務錯誤的 code／message 會輸出到 Markdown，必須遮蔽（architecture 18.2）
  'businessCode',
  'businessMessage',
] as const;

function redactEvent(event: TimelineEvent, c: Compiled): TimelineEvent {
  const copy: Record<string, unknown> = { ...event };
  for (const field of EVENT_TEXT_FIELDS) {
    const value = copy[field];
    if (typeof value === 'string') copy[field] = redactCore(value, c);
  }
  const headers = copy['requestHeaders'];
  if (headers && typeof headers === 'object') {
    copy['requestHeaders'] = redactHeadersWith(headers as Record<string, string>, c);
  }
  return copy as unknown as TimelineEvent;
}

/** 摘要只數會輸出到 Markdown 的欄位（不含 requestHeaders、userNote） */
function summarize(payload: BugPackPayload): RedactionSummary {
  const parts: string[] = [payload.url];
  for (const event of payload.events) {
    const record = event as unknown as Record<string, unknown>;
    for (const field of EVENT_TEXT_FIELDS) {
      const value = record[field];
      if (typeof value === 'string') parts.push(value);
    }
  }
  return countRedactionTags(parts.join('\n'));
}

/** 建立遮蔽函式（型別沿用 pipeline.ts 的 RedactFn）；回傳新物件，不改動輸入 */
export function createRedactor(opts: { redactPii: boolean; customBlacklist: string[] }): RedactFn {
  const c = compile(opts);
  return (payload) => {
    const redacted: BugPackPayload = {
      ...payload,
      url: redactCore(payload.url, c),
      events: payload.events.map((event) => redactEvent(event, c)),
    };
    return { payload: redacted, summary: summarize(redacted) };
  };
}
