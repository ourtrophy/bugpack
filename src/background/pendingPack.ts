// 待取回打包（T011，architecture 第 5 節、第 7 節陷阱 2、第 10 節 R1／R2）
// 手動錄製中整頁跳轉或重新載入：把跳轉前的 rec:<tabId> 轉成 pending:<packId>、徽章「1」，使用者再從圖示開 preview 分頁取回
// - 主訊號：recSync { final: true }（pagehide）後等 250ms，分頁還在（沒被關掉）就轉
// - 備援：tabs.onUpdated 的 loading，同樣等 250ms 合併；rec 還在且 ping 無回應（舊文件已不在）才轉。SPA 的 pushState ping 仍有回應，不轉
// - 只有 kind === 'navigation' 參與徽章「1」、Popup 狀態 G（T012）、同分頁覆蓋；fallback（T018）只受 TTL 清除
// - 狀態都在 storage.session；只有「final 剛到」的記號放記憶體（用來處理停止打包途中剛好 pagehide，SW 回收也只影響那一瞬間）
import {
  getPending,
  getRec,
  listPending,
  removePending,
  removeRec,
  setPending,
  type PendingKind,
  type PendingPack,
} from '../services/storage.ts';
import type { TimelineEvent } from '../types/index.ts';
import { isExpired, PENDING_TTL_MS } from '../shared/pendingTtl.ts';
import type { DiscardPackResponse, OpenPreviewMeta, RuntimeMessage } from '../types/messages.ts';
import { clearPending, setPending as setPendingBadge } from './badge.ts';
import { isExtensionPage } from './commands.ts';
import { enqueueForTab, pingTab } from './tabSerial.ts';

export type { PendingKind, PendingPack };

// TTL 判斷在 shared/pendingTtl.ts（預覽分頁也用）；這裡 re-export，既有呼叫端不用改
export { isExpired, PENDING_TTL_MS };
/** pagehide／loading 之後等多久再判斷（讓 onRemoved 先到、讓兩個訊號合併） */
export const NAVIGATION_SETTLE_MS = 250;
/** 預覽分頁（相對於擴充功能根目錄，與建置輸出路徑一致） */
export const PREVIEW_PAGE = 'src/preview/index.html';

/** 預覽分頁網址 */
export function previewUrl(packId: string): string {
  return chrome.runtime.getURL(`${PREVIEW_PAGE}?pack=${encodeURIComponent(packId)}`);
}

function newPackId(): string {
  const c = globalThis.crypto;
  if (c && typeof c.randomUUID === 'function') return c.randomUUID();
  return `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
}

/** 待取回打包清掉後恢復徽章：只在徽章還是「1」時動它（Dashcam 分頁回綠點、其他清空） */
async function restoreBadge(tabId: number): Promise<void> {
  const pong = await pingTab(tabId);
  await clearPending(tabId, pong?.dashcam === true);
}

/** 清掉過期的 pending（寫入前呼叫）；過期的是未取回的 navigation 就順便恢復徽章 */
export async function purgeExpired(now: number = Date.now()): Promise<void> {
  const packs = await listPending();
  for (const pack of packs) {
    if (!isExpired(pack, now)) continue;
    await removePending(pack.packId);
    if (pack.kind === 'navigation' && pack.retrieved !== true) {
      // 同分頁還有別的未取回 navigation（理論上不會，覆蓋會刪舊的）就保留「1」
      if (!(await hasUnretrievedNavigation(pack.tabId))) await restoreBadge(pack.tabId);
    }
  }
}

/** 分頁最新一筆、未過期的 navigation pack；沒有回 undefined */
export async function getNavigationPending(tabId: number): Promise<PendingPack | undefined> {
  const now = Date.now();
  const packs = (await listPending('navigation')).filter(
    (pack) => pack.tabId === tabId && !isExpired(pack, now),
  );
  return packs.at(-1);
}

/** 分頁有沒有還沒取回的 navigation pack（徽章該不該顯示「1」） */
export async function hasUnretrievedNavigation(tabId: number): Promise<boolean> {
  try {
    const pack = await getNavigationPending(tabId);
    return pack !== undefined && pack.retrieved !== true;
  } catch {
    return false;
  }
}

/**
 * 把 rec:<tabId> 轉成 navigation pending、刪 rec:、徽章「1」，回傳寫入的打包；沒在錄回 undefined。
 * 呼叫端要在該分頁的佇列（enqueueForTab）裡呼叫，才不會和同步、停止交錯
 */
export async function convertRecToPending(
  tabId: number,
  endedAt?: number,
): Promise<PendingPack | undefined> {
  const rec = await getRec(tabId);
  if (!rec) return undefined;
  const now = Date.now();
  // 沒有 pagehide 的到達時間（loading 備援、停止時頁面已不在）：用最後一次同步的時間，
  // 不用「現在」——判斷本身就晚了 250ms 以上，SW 被喚醒慢時更多（T029）
  const lastSyncedAt =
    typeof rec.syncedAt === 'number' && Number.isFinite(rec.syncedAt) ? rec.syncedAt : now;
  const endTime = endedAt ?? lastSyncedAt;
  await purgeExpired(now).catch(() => {});
  // 同分頁的舊 navigation pack 被新的覆蓋；fallback 不動
  const previous = (await listPending('navigation')).filter((pack) => pack.tabId === tabId);
  const written = await setPending({
    packId: newPackId(),
    tabId,
    kind: 'navigation',
    createdAt: now,
    events: rec.events,
    meta: {
      url: rec.meta.url,
      viewport: rec.meta.viewport,
      userAgent: rec.meta.userAgent,
      lateInjection: rec.meta.lateInjection,
      startedAt: rec.startedAt,
      endedAt: Math.max(rec.startedAt, endTime),
      dropped: { ...rec.dropped },
    },
  });
  for (const pack of previous) await removePending(pack.packId).catch(() => {});
  await removeRec(tabId);
  // 這一輪錄製已轉存：清掉同一輪的 final 記號（rec 已刪，記號留著只會殘留在記憶體）
  if (finals.get(tabId)?.startedAt === rec.startedAt) finals.delete(tabId);
  await setPendingBadge(tabId);
  return written;
}

// ── 主訊號：pagehide 的最後一批 ──

/** 分頁 → 最近一次收到 final 的錄製 startedAt 與收到時間 */
const finals = new Map<number, { startedAt: number; at: number }>();

/** 這一輪錄製（startedAt）有沒有收到過 pagehide 的最後一批（manualRecording 的 stop 用） */
export function finalArrived(tabId: number, startedAt: number): boolean {
  return finals.get(tabId)?.startedAt === startedAt;
}

/** final 之後 250ms：分頁還在、rec 還是同一輪 → 轉 pending */
async function settleAfterFinal(tabId: number, startedAt: number, at: number): Promise<void> {
  const rec = await getRec(tabId);
  if (!rec || rec.startedAt !== startedAt) return;
  try {
    await chrome.tabs.get(tabId);
  } catch {
    // 分頁已關閉（onRemoved 會刪 rec）：不產生 pending
    return;
  }
  await convertRecToPending(tabId, at);
}

/**
 * 預覽分頁的「確定丟掉」（T029）：只收擴充功能頁面送來的（content script 不能丟別人的打包），
 * 刪完才回 { ok: true }，預覽分頁收到才切到空狀態。回傳 true＝非同步回應、保持通道
 */
function handleDiscardPack(
  packId: unknown,
  sender: chrome.runtime.MessageSender,
  sendResponse: ((response?: unknown) => void) | undefined,
): true | undefined {
  if (!isExtensionPage(sender)) return undefined;
  if (typeof packId !== 'string' || packId === '') return undefined;
  const reply = (ok: boolean): void => {
    const response: DiscardPackResponse = { ok };
    sendResponse?.(response);
  };
  void discardPending(packId).then(
    () => reply(true),
    () => reply(false),
  );
  return true;
}

/**
 * runtime 訊息處理（SW 入口的頂層監聽呼叫）：
 * - ISOLATED 送來的 recSync { final: true }：rec 本身由 manualRecording 的 applySync 寫入（同一個佇列，排在這裡的判斷之前）
 * - 預覽分頁送來的 discardPack（T029）：回傳 true，刪完才回應
 */
export function handlePendingMessage(
  message: RuntimeMessage,
  sender: chrome.runtime.MessageSender,
  sendResponse?: (response?: unknown) => void,
): true | undefined {
  if (sender.id !== chrome.runtime.id) return undefined;
  if (message?.type === 'discardPack') {
    return handleDiscardPack(message.packId, sender, sendResponse);
  }
  if (message?.type !== 'recSync' || message.final !== true) return undefined;
  const tabId = sender.tab?.id;
  if (tabId === undefined || typeof message.startedAt !== 'number') return undefined;
  const startedAt = message.startedAt;
  const at = Date.now();
  finals.set(tabId, { startedAt, at });
  setTimeout(() => {
    void enqueueForTab(tabId, () => settleAfterFinal(tabId, startedAt, at)).catch(() => {});
  }, NAVIGATION_SETTLE_MS);
  return undefined;
}

// ── 備援：tabs.onUpdated ──

/**
 * loading 之後 250ms：rec 還在，而且舊文件已不在 → 轉 pending。
 * 舊文件不在＝ping 無回應，或回應明說「沒有進行中的錄製」（recording: false，T029：
 * Dashcam 網域重新載入後新文件很快就會回 ping，final 又遺失時 rec 會卡住）。
 * recording: true（SPA 的 pushState）不轉；沒帶 recording（舊版 content script）沿用舊判斷，有回應就不轉
 */
async function settleAfterLoading(tabId: number): Promise<void> {
  if (!(await getRec(tabId))) return;
  const pong = await pingTab(tabId);
  if (pong && pong.recording !== false) return;
  try {
    await chrome.tabs.get(tabId);
  } catch {
    // 分頁已關閉（與 settleAfterFinal 對稱；onRemoved 會刪 rec）：不產生 pending
    return;
  }
  await convertRecToPending(tabId);
}

/** 載入完成後補回徽章「1」由 badge.ts 的 handleBadgeTabUpdated 負責（T029 起這裡只看 loading） */
export function handleTabUpdated(tabId: number, changeInfo: chrome.tabs.OnUpdatedInfo): void {
  if (changeInfo.status !== 'loading') return;
  setTimeout(() => {
    void enqueueForTab(tabId, () => settleAfterLoading(tabId)).catch(() => {});
  }, NAVIGATION_SETTLE_MS);
}

/** 關分頁：忘掉 final 記號（rec 由 manualRecording 刪；pending 留到丟掉或 TTL） */
export function forgetTab(tabId: number): void {
  finals.delete(tabId);
}

// ── 複製失敗的備援（T018） ──

/**
 * 抽屜複製失敗時的最後備援：把抽屜那份原始事件存成 kind: 'fallback' 的 pending，回傳寫入的打包。
 * 不設徽章「1」、不覆蓋（也不刪）同分頁的 navigation pack；只受 TTL 清除
 */
export async function saveFallbackPack(
  tabId: number,
  events: TimelineEvent[],
  meta: OpenPreviewMeta,
): Promise<PendingPack> {
  const now = Date.now();
  await purgeExpired(now).catch(() => {});
  // preview 以 endedAt − startedAt 算秒數：倒推 startedAt，讓兩邊的 Duration 完全相同
  const durationMs = Math.max(0, Math.round(meta.durationSec)) * 1000;
  return setPending({
    packId: newPackId(),
    tabId,
    kind: 'fallback',
    createdAt: now,
    events,
    meta: {
      url: meta.url,
      viewport: meta.viewport,
      userAgent: meta.userAgent,
      lateInjection: meta.lateInjection,
      startedAt: now - durationMs,
      endedAt: now,
      dropped: { ...meta.dropped },
      note: meta.note,
      preset: meta.preset,
      mode: meta.mode,
      notCaptured: [...meta.notCaptured],
    },
  });
}

/**
 * 存 fallback pack 後開它的預覽分頁。
 * 分頁開不起來時刪掉剛存的 pack（沒人看得到、只會佔空間到過期），錯誤照樣往外丟給呼叫端回 { ok: false }
 */
export async function openFallbackPreview(
  tabId: number,
  events: TimelineEvent[],
  meta: OpenPreviewMeta,
): Promise<void> {
  const pack = await saveFallbackPack(tabId, events, meta);
  try {
    await chrome.tabs.create({ url: previewUrl(pack.packId) });
  } catch (error) {
    await removePending(pack.packId).catch(() => {});
    throw error;
  }
}

// ── 取回與丟掉 ──

/** 刪掉一筆待取回打包；是 navigation 就恢復徽章（preview 的「丟掉」也走這裡） */
export async function discardPending(packId: string): Promise<void> {
  const pack = await getPending(packId);
  await removePending(packId);
  if (pack?.kind === 'navigation' && !(await hasUnretrievedNavigation(pack.tabId))) {
    await restoreBadge(pack.tabId);
  }
}

/**
 * 開該分頁 navigation pack 的預覽分頁；標記為已取回並恢復徽章（打包保留到丟掉或 TTL）。
 * 沒有可取回的回 false
 */
export async function openPending(tabId: number): Promise<boolean> {
  const pack = await getNavigationPending(tabId);
  if (!pack) return false;
  if (pack.retrieved !== true) {
    await setPending({ ...pack, retrieved: true }).catch(() => {});
    await restoreBadge(tabId);
  }
  await chrome.tabs.create({ url: previewUrl(pack.packId) });
  return true;
}
