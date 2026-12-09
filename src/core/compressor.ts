// 壓縮引擎（規格模組 C；architecture 第 5 節壓縮規則、第 18.1 節網路事件全部保留）
// 純函式：不改動傳入的事件物件，一律回傳新物件
import { LIMITS } from '../types/index.ts';
import type { ConsoleEvent, NetworkEvent, TimelineEvent } from '../types/index.ts';

export interface CompressOptions {
  /** body 截斷上限（字元）；超過 LIMITS.maxBodyCharsCeiling 時以上限為準 */
  maxBodyChars: number;
}

/** 依時間排序（穩定排序，同時間保留原順序） */
function sortByTime(events: readonly TimelineEvent[]): TimelineEvent[] {
  return events
    .map((e, i) => ({ e, i }))
    .sort((a, b) => a.e.timestamp - b.e.timestamp || a.i - b.i)
    .map(({ e }) => e);
}

/** 遮蔽標籤（與 redactionRules.ts 的 TAG_PATTERN 同形）；sticky，從指定位置比對 */
const TAG_AT = /\[REDACTED_[A-Z_]+\]/y;

/**
 * 截斷點若落在 `[REDACTED_*]` 標籤中間，回傳標籤開頭；否則原樣回傳。
 * 標籤內不含 `[`，所以只要看切點前最後一個 `[` 起的那段是不是跨過切點的標籤
 */
function backOffTag(text: string, cut: number): number {
  if (cut <= 0 || cut >= text.length) return cut;
  const open = text.lastIndexOf('[', cut - 1);
  if (open === -1) return cut;
  TAG_AT.lastIndex = open;
  const match = TAG_AT.exec(text);
  if (match && open + match[0].length > cut) return open;
  return cut;
}

/** 截斷字串；避免切在代理對中間，也不切在遮蔽標籤中間（往前退到標籤開頭） */
function truncate(text: string, max: number): string {
  let cut = backOffTag(text, max);
  if (cut > 0 && cut < text.length) {
    const code = text.charCodeAt(cut - 1);
    if (code >= 0xd800 && code <= 0xdbff) cut -= 1;
  }
  return text.slice(0, cut);
}

/** 依上限截斷 request／response body，有截斷就標 bodyTruncated */
function truncateEventBodies(e: NetworkEvent, max: number): NetworkEvent {
  const out: NetworkEvent = { ...e };
  let truncated = false;
  if (out.requestBody !== undefined && out.requestBody.length > max) {
    out.requestBody = truncate(out.requestBody, max);
    truncated = true;
  }
  if (out.responseBody !== undefined && out.responseBody.length > max) {
    out.responseBody = truncate(out.responseBody, max);
    truncated = true;
  }
  if (truncated) out.bodyTruncated = true;
  return out;
}

/** Console 指紋：level＋message＋stack 第一行 */
function consoleFingerprint(e: ConsoleEvent): string {
  const firstStackLine = (e.stack ?? '').split('\n', 1)[0]?.trim() ?? '';
  return JSON.stringify([e.level, e.message, firstStackLine]);
}

/** NaN、Infinity 等非有限數改用預設值；取整數並夾在 [0, 上限] */
function clampMaxBodyChars(value: number): number {
  const requested = Number.isFinite(value) ? Math.floor(value) : LIMITS.maxBodyCharsDefault;
  return Math.max(0, Math.min(requested, LIMITS.maxBodyCharsCeiling));
}

/**
 * 依上限截斷所有網路事件的 body（遮蔽之後才呼叫，architecture 第 4 節「遮蔽順序」）。
 * 切點不會落在 `[REDACTED_*]` 標籤中間；其他事件原樣複製。
 */
export function truncateBodies(
  events: readonly TimelineEvent[],
  maxBodyChars: number,
): TimelineEvent[] {
  const max = clampMaxBodyChars(maxBodyChars);
  return events.map((e) => (e.type === 'network' ? truncateEventBodies(e, max) : { ...e }));
}

/** 受輸出預算管的事件：成功、非中止、非疑似業務錯誤（失敗、中止、疑似的 body 一律保留） */
function isBudgetedOk(e: TimelineEvent): e is NetworkEvent {
  return e.type === 'network' && !e.isFailed && !e.aborted && e.suspectedBusinessError !== true;
}

function bodyLength(e: NetworkEvent): number {
  return (e.requestBody?.length ?? 0) + (e.responseBody?.length ?? 0);
}

/**
 * 成功 API body 輸出預算（architecture 第 18.6 節；在 truncateBodies 之後呼叫）：
 * 只看成功、非中止、非疑似的網路事件，從最新往最舊累加 req＋res 長度；
 * 第一筆會讓合計超過預算的事件，以及比它更舊的這類事件，刪除 body 與 bodyTruncated、標 bodyOmitted。
 * 剛好等於預算時保留。本來就沒有 body 的事件不標（沒有東西可省略）。
 * 新舊以 timestamp 判斷，同時間時陣列中較後者較新。其他事件原樣複製；不改動輸入。
 */
export function applyOkBodyBudget(
  events: readonly TimelineEvent[],
  budgetChars: number,
): TimelineEvent[] {
  const budget = Number.isFinite(budgetChars) ? Math.max(0, budgetChars) : 0;
  const out: TimelineEvent[] = events.map((e) => ({ ...e }));
  // 受管事件的索引，由新到舊
  const order = out
    .map((e, i) => ({ e, i }))
    .filter((x): x is { e: NetworkEvent; i: number } => isBudgetedOk(x.e))
    .sort((a, b) => b.e.timestamp - a.e.timestamp || b.i - a.i);

  let used = 0;
  let exceeded = false;
  for (const { e, i } of order) {
    const len = bodyLength(e);
    if (!exceeded && used + len <= budget) {
      used += len;
      continue;
    }
    exceeded = true;
    if (len === 0) continue;
    const omitted: NetworkEvent = { ...e, bodyOmitted: true };
    delete omitted.requestBody;
    delete omitted.responseBody;
    delete omitted.bodyTruncated;
    out[i] = omitted;
  }
  return out;
}

/**
 * 壓縮事件＝selectAndMerge → truncateBodies（中間不遮蔽；遮蔽版見 pipeline.ts）
 */
export function compress(events: readonly TimelineEvent[], opts: CompressOptions): TimelineEvent[] {
  return truncateBodies(selectAndMerge(events), opts.maxBodyChars);
}

/**
 * 挑選與合併事件（不截斷）：
 * - 網路：buffer 裡的網路事件一律保留（失敗、中止、成功；architecture 第 18.1 節）。
 *   靜態資源與追蹤請求在進 buffer 前已由 noiseFilter 丟掉。舊版的 `isContext` 欄位已廢除，
 *   輸入若帶（舊資料、偽造）一律刪掉
 * - Console：同指紋合併並累加 count，時間與 id 用第一次出現
 * - 其他事件（click、input、navigation）原樣保留
 * 輸出依時間排序。
 */
export function selectAndMerge(events: readonly TimelineEvent[]): TimelineEvent[] {
  const sorted = sortByTime(events);
  const result: TimelineEvent[] = [];
  const consoleByFingerprint = new Map<string, ConsoleEvent>();

  sorted.forEach((e) => {
    if (e.type === 'network') {
      // 一律保留；刪掉已廢除的 isContext（型別上已不存在，用索引存取）
      const kept: NetworkEvent = { ...e };
      delete (kept as unknown as Record<string, unknown>)['isContext'];
      result.push(kept);
      return;
    }
    if (e.type === 'console') {
      const key = consoleFingerprint(e);
      const count = Math.max(1, e.count);
      const existing = consoleByFingerprint.get(key);
      if (existing) {
        existing.count += count;
        return;
      }
      const merged: ConsoleEvent = { ...e, count };
      consoleByFingerprint.set(key, merged);
      result.push(merged);
      return;
    }
    result.push({ ...e });
  });

  return result;
}
