// AI 用 Markdown 輸出（規格 7.1）：英文、省 token；不得出現任何產品宣傳或捐款字樣
// 結構（architecture 18.5）：Prompt → `## Bug Repro Timeline` 標頭區（含疑似業務錯誤筆數）
//   → `### API Calls` 摘要表（有網路事件才輸出）→ `### Timeline` → 頁尾
import { getPromptPreset } from './promptPresets.ts';
import { LIMITS } from '../types/index.ts';
import type {
  BugPackPayload,
  ConsoleEvent,
  NetworkEvent,
  ScreenshotKind,
  TimelineEvent,
} from '../types/index.ts';

export type { ScreenshotKind };

/** status 0 且沒有更明確的說明時給 AI 的提示 */
const NETWORK_HINT =
  'Request failed before a response: possibly CORS, Mixed Content, or blocked by the browser / an extension';

const LATE_INJECTION_NOTE =
  'Note: Capture started after the page had loaded; earlier requests, or requests made via fetch references saved before capture started, may be missing.';

export interface FormatOptions {
  /** 有可用的截圖時才帶；沒帶就不輸出說明行 */
  screenshot?: ScreenshotKind;
}

/** 圖片由使用者另外貼上，這裡只說「可能會貼」，不可宣稱圖片已隨文字送出 */
const SCREENSHOT_NOTES: Record<ScreenshotKind, string> = {
  capture: 'I may paste one in a separate message (visible area at capture time).',
  afterNavigation:
    'I may paste one in a separate message (visible area after navigation, not the recorded page).',
};

/** 毫秒差轉 `[MM:SS]`；分鐘不進位成小時（61 分鐘＝`61:00`） */
export function formatOffset(ms: number): string {
  const totalSec = Math.max(0, Math.floor(ms / 1000));
  const min = Math.floor(totalSec / 60);
  const sec = totalSec % 60;
  return `[${String(min).padStart(2, '0')}:${String(sec).padStart(2, '0')}]`;
}

/** 單行化：換行改成字面 `\n`，避免破壞 Markdown 清單結構 */
function oneLine(text: string): string {
  return text.replace(/\r\n|\r|\n/g, '\\n');
}

/**
 * 安全的行內程式碼：內容含反引號時用更長的反引號圍住。
 * 空字串輸出 `(empty)`：兩個相連反引號會和同一行其他反引號錯誤配對。
 */
function code(text: string): string {
  if (text === '') return '(empty)';
  const s = oneLine(text);
  const longestRun = Math.max(0, ...(s.match(/`+/g) ?? []).map((m) => m.length));
  const fence = '`'.repeat(longestRun + 1);
  const pad = longestRun > 0 || s.startsWith(' ') || s.endsWith(' ') ? ' ' : '';
  return `${fence}${pad}${s}${pad}${fence}`;
}

/** 疑似業務錯誤：HTTP 成功但 body 像錯誤（失敗、中止優先，不重複標示） */
function isSuspected(e: NetworkEvent): boolean {
  return !e.aborted && !e.isFailed && e.suspectedBusinessError === true;
}

/** 有值才算（空字串視同沒有） */
function present(s: string | undefined): s is string {
  return typeof s === 'string' && s !== '';
}

/**
 * 疑似業務錯誤的 code／message 片段（有才列），已包行內程式碼。
 * messageMax：message 的長度上限（摘要表用；Timeline 不截）
 */
function businessParts(e: NetworkEvent, messageMax?: number): string[] {
  const parts: string[] = [];
  if (present(e.businessCode)) parts.push(`code ${code(e.businessCode)}`);
  if (present(e.businessMessage)) {
    const msg =
      messageMax === undefined ? e.businessMessage : truncateCell(e.businessMessage, messageMax);
    parts.push(`message ${code(msg)}`);
  }
  return parts;
}

/** 網路事件標籤 */
function networkLabel(e: NetworkEvent): string {
  if (e.aborted) return 'API ABORTED';
  if (e.isFailed) {
    switch (e.failureKind) {
      case 'graphql':
        return `API FAIL (${e.status}, GraphQL errors)`;
      case 'trpc':
        return `API FAIL (${e.status}, tRPC error)`;
      case 'network':
        return `API FAIL (${e.status}, network)`;
      default:
        return e.status === 0 ? 'API FAIL (0, network)' : `API FAIL (${e.status})`;
    }
  }
  if (isSuspected(e)) return `API OK (${e.status}, suspected business error)`;
  return `API OK (${e.status})`;
}

function isNetworkFailure(e: NetworkEvent): boolean {
  return !e.aborted && e.isFailed && (e.failureKind === 'network' || e.status === 0);
}

/**
 * prefix：清單項目開頭（含編號與時間）；sub：子清單縮排（等於編號標記 `N. ` 的寬度，
 * 編號到兩位數以上時子項才不會跳出成頂層清單）
 */
function formatNetwork(e: NetworkEvent, prefix: string, sub: string): string[] {
  const lines = [
    `${prefix}**${networkLabel(e)}** ${code(`${e.method.toUpperCase()} ${e.url}`)} (${Math.round(e.durationMs)}ms)`,
  ];
  if (isSuspected(e)) {
    const parts = businessParts(e);
    if (parts.length > 0) lines.push(`${sub}- Business: ${parts.join(', ')}`);
  }
  // networkErrorNote、skippedReason 為不可信輸入，一律包成行內程式碼防 Markdown 注入
  if (isNetworkFailure(e)) {
    lines.push(`${sub}- Hint: ${e.networkErrorNote ? code(e.networkErrorNote) : NETWORK_HINT}`);
  } else if (e.networkErrorNote) {
    lines.push(`${sub}- Note: ${code(e.networkErrorNote)}`);
  }
  if (e.requestBody) lines.push(`${sub}- Req: ${code(e.requestBody)}`);
  if (e.responseBody) lines.push(`${sub}- Res: ${code(e.responseBody)}`);
  if (e.bodyTruncated) lines.push(`${sub}- (body truncated)`);
  if (e.bodyOmitted) lines.push(`${sub}- (body omitted to keep output short)`);
  if (e.skippedReason) lines.push(`${sub}- Body not captured: ${code(e.skippedReason)}`);
  return lines;
}

function formatConsole(e: ConsoleEvent, prefix: string, sub: string): string[] {
  const level = e.level === 'error' ? 'Console Error' : 'Console Warn';
  const times = e.count > 1 ? ` (x${e.count})` : '';
  const lines = [`${prefix}**${level}${times}**: ${code(e.message)}`];
  const stackLines = (e.stack ?? '')
    .split(/\r\n|\r|\n/)
    .map((l) => l.trim())
    .filter((l) => l !== '');
  if (stackLines.length > 0) {
    lines.push(`${sub}- Stack:`);
    // 第二層：再縮排 `- ` 的寬度
    for (const l of stackLines) lines.push(`${sub}  - ${code(l)}`);
  }
  return lines;
}

function formatEvent(e: TimelineEvent, prefix: string, sub: string): string[] {
  switch (e.type) {
    case 'click':
      return [
        `${prefix}**Click** ${code(e.selector)}${e.text ? ` (${JSON.stringify(e.text)})` : ''}`,
      ];
    case 'input':
      return [`${prefix}**Input** ${code(e.selector)} -> ${code(JSON.stringify(e.value))}`];
    case 'navigation':
      return [`${prefix}**Navigation** ${code(e.from)} -> ${code(e.to)}`];
    case 'console':
      return formatConsole(e, prefix, sub);
    case 'network':
      return formatNetwork(e, prefix, sub);
  }
}

// ── API Calls 摘要表（architecture 18.5） ──

/** 摘要表 URL 欄上限（字元，UTF-16 code unit） */
const TABLE_URL_MAX = 120;

/** 摘要表 Note 欄 businessMessage 上限（字元；T059 審查遺留，與 URL 欄同規則截斷） */
const TABLE_NOTE_MESSAGE_MAX = 120;

/** 遮蔽標籤（與 redactionRules.ts 的 TAG_PATTERN 同形）；sticky，從指定位置比對 */
const TAG_AT = /\[REDACTED_[A-Z_]+\]/y;

/** 開頭的 `scheme://authority`（同源時要拿掉的部分） */
const ORIGIN_PREFIX = /^[a-z][a-z0-9+.-]*:\/\/[^/?#]*/i;

/**
 * 截到 max 字並加 `…`；切點不落在 `[REDACTED_*]` 標籤中間（退到標籤前），也不切開代理對。
 */
function truncateCell(text: string, max: number): string {
  if (text.length <= max) return text;
  let cut = max;
  // 退位順序與 compressor.ts 的 truncate 一致：先遮蔽標籤、再代理對
  const open = text.lastIndexOf('[', cut - 1);
  if (open !== -1) {
    TAG_AT.lastIndex = open;
    const m = TAG_AT.exec(text);
    if (m && open + m[0].length > cut) cut = open;
  }
  if (cut > 0) {
    const hi = text.charCodeAt(cut - 1);
    if (hi >= 0xd800 && hi <= 0xdbff) cut -= 1;
  }
  return `${text.slice(0, cut)}…`;
}

/** 去掉 query 與 hash（從第一個 `?` 或 `#` 起） */
function stripQueryHash(s: string): string {
  const at = s.search(/[?#]/);
  return at === -1 ? s : s.slice(0, at);
}

/**
 * 摘要表的 URL（技術長裁決：一律不列 query、hash，query 只在 Timeline 出現，
 * 避免重複佔 token 與遮蔽標籤重複計數）：
 * 與頁面同源時只列 path，否則 origin＋path；解析失敗時原字串去 query／hash。
 * 顯示用原字串切出（不用 URL 物件重組），避免百分比編碼改掉已遮蔽的內容。
 */
function tableUrl(raw: string, pageUrl: string): string {
  let target: URL;
  let page: URL;
  try {
    page = new URL(pageUrl);
    target = new URL(raw, page);
  } catch {
    return stripQueryHash(raw);
  }
  // 非 http(s)（blob:、data: 等）保留原字串前綴：blob: 的 origin 是內層網址，同源時不可被去掉 `blob:`
  if (target.protocol !== 'http:' && target.protocol !== 'https:') return stripQueryHash(raw);
  if (target.origin === 'null' || target.origin !== page.origin) return stripQueryHash(raw);
  let rest: string;
  if (ORIGIN_PREFIX.test(raw)) rest = raw.replace(ORIGIN_PREFIX, '');
  else if (raw.startsWith('//')) rest = raw.replace(/^\/\/[^/?#]*/, '');
  else if (raw.startsWith('/')) rest = raw;
  else rest = target.pathname; // 相對路徑：用解析結果
  rest = stripQueryHash(rest);
  return rest === '' ? '/' : rest;
}

/**
 * 表格儲存格：`|` 轉 `\|`。前面若有反斜線一併加倍，
 * 否則 `\|` 會變成「跳脫的反斜線＋未跳脫的 |」而多切一欄。
 */
function cell(text: string): string {
  return text.replace(/(\\*)\|/g, (_m, bs: string) => `${bs}${bs}\\|`);
}

function tableNote(e: NetworkEvent): string {
  if (e.aborted) return 'aborted';
  if (e.isFailed) return e.failureKind ? `FAIL (${e.failureKind})` : 'FAIL';
  if (isSuspected(e)) {
    return ['suspected business error', ...businessParts(e, TABLE_NOTE_MESSAGE_MAX)].join(', ');
  }
  return '';
}

/** `### API Calls` 段（沒有網路事件回空陣列）；`#` 與 Timeline 編號一致 */
function formatApiTable(payload: BugPackPayload): string[] {
  const rows: string[] = [];
  payload.events.forEach((e, i) => {
    if (e.type !== 'network') return;
    const ms = Number.isFinite(e.durationMs) ? Math.round(e.durationMs) : 0;
    const cells = [
      String(i + 1),
      code(e.method.toUpperCase()),
      code(truncateCell(tableUrl(e.url, payload.url), TABLE_URL_MAX)),
      String(e.status),
      `${ms}ms`,
      tableNote(e),
    ].map(cell);
    rows.push(`| ${cells.join(' | ')} |`);
  });
  if (rows.length === 0) return [];
  return [
    '### API Calls',
    '| # | Method | URL | Status | Time | Note |',
    '|---|---|---|---|---|---|',
    ...rows,
    '',
  ];
}

/** 把 payload 轉成給 AI 的 Markdown（遮蔽須在呼叫前完成） */
export function formatMarkdown(payload: BugPackPayload, opts?: FormatOptions): string {
  const out: string[] = [];

  out.push(getPromptPreset(payload.promptPreset), '');

  out.push('## Bug Repro Timeline');
  out.push(`- **URL**: ${code(payload.url)} | **Viewport**: ${code(payload.viewport)}`);
  out.push(`- **User Agent**: ${code(payload.userAgent)}`);
  const durationSec = Number.isFinite(payload.durationSec)
    ? Math.max(0, Math.round(payload.durationSec))
    : 0;
  out.push(`- **Mode**: ${payload.mode} | **Duration**: ${durationSec}s`);
  if (payload.userNote && payload.userNote.trim() !== '') {
    out.push(`- **User Note**: ${oneLine(payload.userNote.trim())}`);
  }
  if (opts?.screenshot) out.push(`- **Screenshot**: ${SCREENSHOT_NOTES[opts.screenshot]}`);
  out.push(
    `- **Security**: Redacted ${payload.redactionSummary.totalRedacted} items (best effort — please review before sending)`,
  );
  let suspected = 0;
  for (const e of payload.events) if (e.type === 'network' && isSuspected(e)) suspected++;
  if (suspected > 0) {
    out.push(
      `- **Suspected business errors**: ${suspected} (HTTP 2xx with an error-like body; heuristic, see API Calls)`,
    );
  }
  out.push('');

  out.push(...formatApiTable(payload));

  out.push('### Timeline');
  if (payload.events.length === 0) {
    out.push('(no events captured)');
  } else {
    // 用迴圈找最小值：事件很多時展開運算子可能超過參數上限
    let base = Infinity;
    for (const e of payload.events) if (e.timestamp < base) base = e.timestamp;
    payload.events.forEach((e, i) => {
      const marker = `${i + 1}. `;
      const prefix = `${marker}\`${formatOffset(e.timestamp - base)}\` `;
      out.push(...formatEvent(e, prefix, ' '.repeat(marker.length)));
    });
  }

  const footer: string[] = [];
  if (payload.lateInjection) footer.push(LATE_INJECTION_NOTE);
  if (payload.dropped.quota > 0) footer.push(`Older events dropped: ${payload.dropped.quota}`);
  let omitted = 0;
  for (const e of payload.events) if (e.type === 'network' && e.bodyOmitted) omitted++;
  if (omitted > 0) {
    footer.push(
      `Bodies omitted for ${omitted} older successful API calls (output budget ${LIMITS.okBodyOutputBudgetChars} chars)`,
    );
  }
  if (payload.notCaptured.length > 0) {
    // 不可信輸入：單行化，避免換行後注入標題或圍欄
    footer.push(`Not captured: ${payload.notCaptured.map(oneLine).join(', ')}`);
  }
  if (footer.length > 0) out.push('', ...footer);

  return `${out.join('\n')}\n`;
}
