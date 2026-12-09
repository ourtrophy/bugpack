// Popup 的狀態判斷（screens.md S1，T012）：純函式，不碰 chrome.*，方便單元測試
// 優先順序：D（手動錄製中）→ G（有還沒取回的跳轉打包）→ F（Chrome 不讓擴充功能讀的頁面）
//           （T028／D003 第 15 項：原本 G ＞ D，改成和徽章 REC ＞ 1、快捷鍵「先看 rec」一致）
//           → 依 Dashcam 網域設定分 A（記錄中）／B（要重新整理）／E（已停用）／C（沒加入）
import { urlMatchesPattern } from '../core/matchPattern.ts';
import type { DashcamDomain } from '../types/index.ts';

export type PopupStateKind = 'A' | 'B' | 'C' | 'D' | 'E' | 'F' | 'G';

/** 狀態 F 的原因：file＝本機檔案（另附「允許存取檔案網址」說明）；restricted＝chrome://、商店、PDF 檢視器等 */
export type BlockedReason = 'file' | 'restricted';

/** 判斷用得到的待取回打包欄位（services/storage.ts 的 PendingPack 的子集） */
export interface PendingLike {
  packId: string;
  tabId: number;
  kind: 'navigation' | 'fallback';
  createdAt: number;
  retrieved?: boolean;
  meta: { startedAt: number; endedAt: number };
}

export interface PopupInput {
  tabId: number;
  /** 分頁網址；讀不到（沒有權限）為 undefined */
  url: string | undefined;
  domains: readonly DashcamDomain[];
  /** 確認過有權限（permissions.contains 為真）的 pattern */
  granted: readonly string[];
  /** 分頁 ISOLATED 對 ping 的回覆；沒回應（未注入、逾時）為 undefined */
  pong: { dashcam: boolean; bufferedSec?: number } | undefined;
  /** 手動錄製狀態（rec:<tabId>）；沒在錄為 undefined */
  rec: { startedAt: number; eventCount: number } | undefined;
  /** storage.session 裡所有的待取回打包（不限分頁、種類） */
  pending: readonly PendingLike[];
  now: number;
  /** 待取回打包的存活時間（毫秒） */
  pendingTtlMs: number;
}

export type PopupState =
  | { kind: 'A'; host: string; bufferedSec: number }
  | { kind: 'B'; host: string }
  | { kind: 'C'; host: string }
  | { kind: 'D'; host: string; startedAt: number; eventCount: number }
  | { kind: 'E'; host: string }
  | { kind: 'F'; reason: BlockedReason }
  | { kind: 'G'; packId: string; durationSec: number };

/** Dashcam 最多保留的秒數（狀態 A 顯示「最近 60 秒」的門檻） */
export const BUFFER_FULL_SEC = 60;

function parseUrl(url: string | undefined): URL | null {
  if (!url) return null;
  try {
    return new URL(url);
  } catch {
    return null;
  }
}

/** 顯示用的主機（含埠號，例如 localhost:3000）；解析不了回空字串 */
export function hostOf(url: string | undefined): string {
  return parseUrl(url)?.host ?? '';
}

/**
 * 這個網址是不是 Chrome 不讓擴充功能讀的頁面；可以用回 null。
 * - 讀不到網址、不是 http／https／file（chrome://、about:、擴充功能頁、devtools…）→ restricted
 * - Chrome 線上應用程式商店（新舊兩個網址）→ restricted
 * - 內建 PDF 檢視器：網址就是 PDF 本身，只能從副檔名判斷 → restricted
 * - file:// → file（要先到 chrome://extensions 開「允許存取檔案網址」）
 */
export function blockedReason(url: string | undefined): BlockedReason | null {
  const parsed = parseUrl(url);
  if (!parsed) return 'restricted';
  const scheme = parsed.protocol.toLowerCase();
  if (scheme === 'file:') return 'file';
  if (scheme !== 'http:' && scheme !== 'https:') return 'restricted';
  const hostname = parsed.hostname.toLowerCase();
  if (hostname === 'chromewebstore.google.com') return 'restricted';
  if (hostname === 'chrome.google.com' && /^\/webstore(\/|$)/i.test(parsed.pathname)) {
    return 'restricted';
  }
  if (/\.pdf$/i.test(parsed.pathname)) return 'restricted';
  return null;
}

/** 網址符合的 Dashcam 網域設定（不看啟用與否） */
export function matchingDomains(
  url: string | undefined,
  domains: readonly DashcamDomain[],
): DashcamDomain[] {
  if (!url) return [];
  return domains.filter((domain) => urlMatchesPattern(url, domain.pattern));
}

/**
 * 該分頁最新一筆「還沒取回、沒過期」的跳轉打包；沒有回 undefined。
 * fallback（複製失敗的備援）與已取回的不算：和徽章「1」、手動錄製快捷鍵（D003 第 11 項）同一個條件
 */
export function findNavigationPending(
  pending: readonly PendingLike[],
  tabId: number,
  now: number,
  ttlMs: number,
): PendingLike | undefined {
  const mine = pending.filter(
    (pack) =>
      pack.kind === 'navigation' &&
      pack.tabId === tabId &&
      pack.retrieved !== true &&
      now - pack.createdAt < ttlMs,
  );
  return mine.reduce<PendingLike | undefined>(
    (latest, pack) => (!latest || pack.createdAt >= latest.createdAt ? pack : latest),
    undefined,
  );
}

function clampBufferedSec(value: number | undefined): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) return 0;
  return Math.min(BUFFER_FULL_SEC, Math.max(0, Math.floor(value)));
}

export function decidePopupState(input: PopupInput): PopupState {
  const host = hostOf(input.url);

  // 錄製中最要緊：就算同時有舊的跳轉打包，也要讓使用者能停止錄製
  if (input.rec) {
    return {
      kind: 'D',
      host,
      startedAt: input.rec.startedAt,
      eventCount: input.rec.eventCount,
    };
  }

  const pack = findNavigationPending(input.pending, input.tabId, input.now, input.pendingTtlMs);
  if (pack) {
    const durationMs = Math.max(0, pack.meta.endedAt - pack.meta.startedAt);
    return { kind: 'G', packId: pack.packId, durationSec: Math.round(durationMs / 1000) };
  }

  const blocked = blockedReason(input.url);
  if (blocked) return { kind: 'F', reason: blocked };

  const matching = matchingDomains(input.url, input.domains);
  // 啟用而且真的有權限才算開著（權限被收回的自訂網域不會註冊腳本）
  const active = matching.some(
    (domain) => domain.enabled && input.granted.includes(domain.pattern),
  );
  if (active) {
    return input.pong?.dashcam === true
      ? { kind: 'A', host, bufferedSec: clampBufferedSec(input.pong.bufferedSec) }
      : { kind: 'B', host };
  }
  if (matching.some((domain) => !domain.enabled)) return { kind: 'E', host };
  return { kind: 'C', host };
}

/**
 * 「重新開啟上一次的打包結果」（T028，R010 #6）：該分頁最新一筆沒過期的跳轉打包，
 * 而且已經取回過（retrieved === true）才回傳；和 SW 的 getNavigationPending／openPending 取同一筆。
 * 最新一筆還沒取回時那是狀態 G 的事，這裡回 undefined；丟掉的打包已從 storage 刪除，自然不在清單裡
 */
export function findRetrievedNavigation(
  pending: readonly PendingLike[],
  tabId: number,
  now: number,
  ttlMs: number,
): PendingLike | undefined {
  const latest = pending
    .filter(
      (pack) => pack.kind === 'navigation' && pack.tabId === tabId && now - pack.createdAt < ttlMs,
    )
    .reduce<PendingLike | undefined>(
      (found, pack) => (!found || pack.createdAt >= found.createdAt ? pack : found),
      undefined,
    );
  return latest?.retrieved === true ? latest : undefined;
}

/**
 * 狀態 E「重新啟用」（T028）：只把第一筆符合這個網址、目前停用的網域打開（依清單順序，和設定頁一致），
 * 回傳新的清單；其他項目（包括其他符合但停用的）原樣保留，不改到傳入的陣列
 */
export function enableFirstMatchingDomain(
  url: string | undefined,
  domains: readonly DashcamDomain[],
): DashcamDomain[] {
  const index = url
    ? domains.findIndex((domain) => !domain.enabled && urlMatchesPattern(url, domain.pattern))
    : -1;
  return domains.map((domain, i) => (i === index ? { ...domain, enabled: true } : { ...domain }));
}

/**
 * 狀態 C「在 <host> 開啟 Dashcam」帶給設定頁的 ?domain= 值：
 * https 只帶主機名（設定頁預設就是 https）；http 要連協定一起帶，否則預填出來的 pattern 對不上這個分頁
 */
export function domainParamOf(url: string | undefined): string {
  const parsed = parseUrl(url);
  if (!parsed) return '';
  return parsed.protocol.toLowerCase() === 'http:' ? `http://${parsed.hostname}` : parsed.hostname;
}

/** 錄製計時 mm:ss（超過 99 分鐘照樣往上加，不折成小時） */
export function formatClock(elapsedMs: number): string {
  const totalSec = Math.max(0, Math.floor(elapsedMs / 1000));
  const min = Math.floor(totalSec / 60);
  const sec = totalSec % 60;
  return `${String(min).padStart(2, '0')}:${String(sec).padStart(2, '0')}`;
}

/** 秒數拆成分與秒（狀態 G 的「1 分 05 秒」）；sec 已補成兩位數字串 */
export function splitDuration(totalSec: number): { min: number; sec: number; secText: string } {
  const safe = Math.max(0, Math.floor(totalSec));
  const min = Math.floor(safe / 60);
  const sec = safe % 60;
  return { min, sec, secText: String(sec).padStart(2, '0') };
}
