// 待取回打包（T011，architecture 第 5 節、第 7 節陷阱 2、第 10 節 R1／R2）
// 手動錄製中整頁跳轉或重新載入：把跳轉前的 rec:<tabId> 轉成 pending:<packId>、徽章「1」，使用者再從圖示開 preview 分頁取回
// - 主訊號：recSync { final: true }（pagehide）後等 250ms，分頁還在（沒被關掉）就轉
// - 備援：tabs.onUpdated 的 loading，同樣等 250ms 合併；rec 還在且 ping 無回應（舊文件已不在）才轉。SPA 的 pushState ping 仍有回應，不轉
// - 只有 kind === 'navigation' 參與徽章「1」、Popup 狀態 G（T012）、同分頁覆蓋；fallback（T018）只受 TTL 清除
// - 狀態都在 storage.session；只有「final 剛到」的記號放記憶體（用來處理停止打包途中剛好 pagehide，SW 回收也只影響那一瞬間）
import {
  getPending,
  getRec,
  getSettings,
  listPending,
  purgeOrphanShots,
  removePending,
  removeRec,
  setPending,
  setShot,
  type PendingKind,
  type PendingPack,
  type ShotRecord,
} from '../services/storage.ts';
import type { TimelineEvent } from '../types/index.ts';
import { isExpired, PENDING_TTL_MS } from '../shared/pendingTtl.ts';
import type {
  DiscardPackResponse,
  OpenPreviewMessage,
  OpenPreviewMeta,
  RuntimeMessage,
  ShotUiMessage,
  ShotUiResponse,
} from '../types/messages.ts';
import { clearPending, setPending as setPendingBadge } from './badge.ts';
import { isExtensionPage } from './commands.ts';
import { takeTabShot } from './screenshot.ts';
import { enqueueForTab, pingTab } from './tabSerial.ts';

export type { PendingKind, PendingPack };

// TTL 判斷在 shared/pendingTtl.ts（預覽分頁也用）；這裡 re-export，既有呼叫端不用改
export { isExpired, PENDING_TTL_MS };
/** pagehide／loading 之後等多久再判斷（讓 onRemoved 先到、讓兩個訊號合併） */
export const NAVIGATION_SETTLE_MS = 250;
/** 預覽分頁（相對於擴充功能根目錄，與建置輸出路徑一致） */
export const PREVIEW_PAGE = 'src/preview/index.html';
/** 拍照前等網頁藏好我們的 UI 的上限 */
const SHOT_UI_TIMEOUT_MS = 250;

/** 抽屜隨 openPreview 帶來的截圖 */
export type PreviewShot = NonNullable<OpenPreviewMessage['shot']>;

/** 預覽分頁網址 */
export function previewUrl(packId: string): string {
  return chrome.runtime.getURL(`${PREVIEW_PAGE}?pack=${encodeURIComponent(packId)}`);
}

function newPackId(): string {
  const c = globalThis.crypto;
  if (c && typeof c.randomUUID === 'function') return c.randomUUID();
  return `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
}

let packChain: Promise<unknown> = Promise.resolve();

/**
 * 「標記已取回」要先讀再寫，storage 的鎖只包住寫入；和刪除排在同一條鏈上，
 * 讀與寫之間才不會插進刪除、把剛丟掉的打包寫回來。task 內只做 storage 操作，不可巢狀
 */
function serializePacks<T>(task: () => Promise<T>): Promise<T> {
  const run = packChain.then(task);
  packChain = run.catch(() => {});
  return run;
}

/** 刪掉一筆打包（連同截圖）；SW 內刪除打包一律走這裡 */
function deletePack(packId: string): Promise<void> {
  return serializePacks(() => removePending(packId));
}

/** 標記為已取回；打包已不在回 false。寫不進去不影響取回 */
function markRetrieved(packId: string): Promise<boolean> {
  return serializePacks(async () => {
    const pack = await getPending(packId);
    if (!pack) return false;
    await setPending({ ...pack, retrieved: true }).catch(() => {});
    return true;
  });
}

/** 待取回打包清掉後恢復徽章：只在徽章還是「1」時動它（Dashcam 分頁回綠點、其他清空） */
async function restoreBadge(tabId: number): Promise<void> {
  const pong = await pingTab(tabId);
  await clearPending(tabId, pong?.dashcam === true);
}

/** 清掉過期的 pending 與孤兒截圖（寫入前呼叫）；過期的是未取回的 navigation 就順便恢復徽章 */
export async function purgeExpired(now: number = Date.now()): Promise<void> {
  const packs = await listPending();
  for (const pack of packs) {
    if (!isExpired(pack, now)) continue;
    await deletePack(pack.packId);
    if (pack.kind === 'navigation' && pack.retrieved !== true) {
      // 同分頁還有別的未取回 navigation（理論上不會，覆蓋會刪舊的）就保留「1」
      if (!(await hasUnretrievedNavigation(pack.tabId))) await restoreBadge(pack.tabId);
    }
  }
  await purgeOrphanShots();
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
  for (const pack of previous) await deletePack(pack.packId).catch(() => {});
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
      ...(meta.copyStep ? { copyStep: meta.copyStep } : {}),
    },
  });
}

/**
 * 存 fallback pack（有截圖就一起存）後開它的預覽分頁。
 * 圖存不進去照樣開分頁，只是沒有圖；但使用者是為了複製截圖才開的（copyStep），沒有圖就算失敗。
 * 失敗時刪掉剛存的 pack（沒人看得到、只會佔空間到過期），錯誤照樣往外丟給呼叫端回 { ok: false }
 */
export async function openFallbackPreview(
  tabId: number,
  events: TimelineEvent[],
  meta: OpenPreviewMeta,
  shot?: PreviewShot,
): Promise<void> {
  const { packId, createdAt } = await saveFallbackPack(tabId, events, meta);
  try {
    const stored = shot && (await setShot({ packId, createdAt, status: 'ok', ...shot }));
    if (meta.copyStep === 'image' && stored?.status !== 'ok') {
      throw new Error('screenshot not stored');
    }
    await chrome.tabs.create({ url: previewUrl(packId) });
  } catch (error) {
    await deletePack(packId).catch(() => {});
    throw error;
  }
}

// ── 換頁後取回的截圖（architecture 第 21.2 節 P3） ──

/** 主機（含連接埠）；網址缺漏、無法解析或沒有主機（file: 等）回空字串 */
function hostOf(url: string | undefined): string {
  return url && URL.canParse(url) ? new URL(url).host : '';
}

/** 分頁目前網址和打包是不是同一個主機；任一邊看不出主機回 failed（無法確認就不拍） */
async function compareHost(pack: PendingPack): Promise<'same' | 'otherSite' | 'failed'> {
  const { url } = await chrome.tabs.get(pack.tabId);
  const current = hostOf(url);
  const recorded = hostOf(pack.meta.url);
  if (!current || !recorded) return 'failed';
  return current === recorded ? 'same' : 'otherSite';
}

/** 請網頁藏起我們的 UI；回傳可不可以拍。頁面沒有我們的腳本＝沒有東西要藏，可以拍 */
async function hideTabUi(tabId: number, token: string): Promise<boolean> {
  const message: ShotUiMessage = { type: 'shotUi', hidden: true, token };
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const response = await Promise.race([
      chrome.tabs.sendMessage(tabId, message) as Promise<ShotUiResponse | undefined>,
      new Promise<undefined>((resolve) => {
        timer = setTimeout(() => resolve(undefined), SHOT_UI_TIMEOUT_MS);
      }),
    ]);
    return response?.ok === true;
  } catch (error) {
    // 其他錯誤（例如等待中頁面換掉、通道關閉）無法確認藏好了沒，不拍
    return /receiving end does not exist/i.test(String(error));
  } finally {
    clearTimeout(timer);
  }
}

/** 還原網頁上我們的 UI；不等回覆，漏掉時網頁端會自動還原 */
function showTabUi(tabId: number, token: string): void {
  const message: ShotUiMessage = { type: 'shotUi', hidden: false, token };
  void chrome.tabs.sendMessage(tabId, message).catch(() => {});
}

/** 拍換頁後的新頁面；只在和錄製時同一個主機時拍，拍完再確認一次 */
async function shootAfterNavigation(
  pack: PendingPack,
): Promise<Pick<ShotRecord, 'status' | 'dataUrl'>> {
  const before = await compareHost(pack);
  if (before !== 'same') return { status: before };
  const token = newPackId();
  try {
    if (!(await hideTabUi(pack.tabId, token))) return { status: 'failed' };
    const shot = await takeTabShot(pack.tabId);
    // takeTabShot 只保證自己前後同來源；它開始之前就換了主機的話，要靠這裡擋下
    const after = await compareHost(pack);
    return after === 'same' ? shot : { status: after };
  } finally {
    showTabUi(pack.tabId, token);
  }
}

/**
 * 設定開啟時補拍並存圖；永不 reject，任何失敗都不可擋住開預覽頁。
 * 讀不到設定就不拍：不知道使用者是不是關掉了
 */
async function attachShot(pack: PendingPack): Promise<void> {
  const settings = await getSettings().catch(() => null);
  if (!settings?.attachScreenshot) return;
  const shot = await shootAfterNavigation(pack).catch(() => ({ status: 'failed' as const }));
  await setShot({
    packId: pack.packId,
    createdAt: Date.now(),
    kind: 'afterNavigation',
    ...shot,
  });
}

// ── 取回與丟掉 ──

/** 刪掉一筆待取回打包；是 navigation 就恢復徽章（preview 的「丟掉」也走這裡） */
export async function discardPending(packId: string): Promise<void> {
  const pack = await getPending(packId);
  await deletePack(packId);
  if (pack?.kind === 'navigation' && !(await hasUnretrievedNavigation(pack.tabId))) {
    await restoreBadge(pack.tabId);
  }
}

/**
 * 第一次取回：標記已取回、恢復徽章、補拍目前頁面。
 * 先標記再存圖：標記時若配額不足會清掉所有截圖，順序反過來剛拍的圖就沒了。
 * 期間打包被丟掉或被新的取代回 false
 */
async function retrieveFirstTime(pack: PendingPack): Promise<boolean> {
  if (!(await markRetrieved(pack.packId))) return false;
  await restoreBadge(pack.tabId);
  await attachShot(pack);
  return (await getPending(pack.packId)) !== undefined;
}

async function openLatestPending(tabId: number): Promise<boolean> {
  const pack = await getNavigationPending(tabId);
  if (!pack) return false;
  // 這一筆已經不在：改開取代它的那一筆，沒有就算沒有可取回的
  if (pack.retrieved !== true && !(await retrieveFirstTime(pack))) return openLatestPending(tabId);
  await chrome.tabs.create({ url: previewUrl(pack.packId) });
  return true;
}

/** 分頁 → 進行中的取回 */
const opening = new Map<number, Promise<boolean>>();

/** 分頁是不是正在取回（還沒開出預覽頁）；這時打包已標記取回，但再按仍是同一次取回 */
export function isOpeningPending(tabId: number): boolean {
  return opening.has(tabId);
}

/**
 * 開該分頁 navigation pack 的預覽分頁；標記為已取回並恢復徽章（打包保留到丟掉或 TTL）。
 * 沒有可取回的回 false。同一分頁進行中的取回共用（連按只拍一次、只開一頁），結束後再按可再開一頁。
 * 不可放進 enqueueForTab：stop() 在佇列裡呼叫它，會死結
 */
export function openPending(tabId: number): Promise<boolean> {
  const current = opening.get(tabId);
  if (current) return current;
  const run = openLatestPending(tabId).finally(() => opening.delete(tabId));
  opening.set(tabId, run);
  return run;
}
