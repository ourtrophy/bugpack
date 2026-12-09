// 手動錄製（T010）：開始／停止、注入、每秒同步的落地、徽章
// - 狀態只放 storage.session 的 rec:<tabId>（SW 被回收也不丟，architecture 第 7 節陷阱 7）
// - 打包在分頁的 ISOLATED 跑（stopManual）；SW 只搬資料
// - 同一分頁的操作以 Promise 鏈序列化（tabSerial.ts，與 pendingPack 共用同一條鏈）；鏈隨 SW 回收消失也無妨，狀態都在 storage
// - 整頁跳轉後的 rec 轉成待取回打包由 pendingPack.ts 負責（T011）
import { getRec, removeRec, setRec, type RecState } from '../services/storage.ts';
import { LIMITS } from '../types/index.ts';
import type {
  DiscardManualMessage,
  ManualAckResponse,
  PongMessage,
  RecMeta,
  RecStatusResponse,
  RecSyncMessage,
  RuntimeMessage,
  StartManualMessage,
  StopManualMessage,
} from '../types/messages.ts';
import { clearManualRecording, flashError, setManualRecording, setPending } from './badge.ts';
import {
  convertRecToPending,
  finalArrived,
  forgetTab,
  hasUnretrievedNavigation,
  openPending,
} from './pendingPack.ts';
import { DASHCAM_SCRIPTS } from './scriptRegistry.ts';
import { enqueueForTab as enqueue, pingTab as ping } from './tabSerial.ts';

// ── 與分頁溝通 ──

/**
 * 分頁對 startManual／stopManual／discardManual 的回應：
 * ok＝回 { ok: true }；refused＝有回應但不是 ok（例如打包例外、被較新的擷取取代）；
 * gone＝沒有接收者或沒回應（未注入、已跳轉、已關閉），或 stopManual 回 reason: 'notRecording'（新文件沒有這次錄製）
 */
type AckResult = 'ok' | 'refused' | 'gone';

async function sendForAckResult(
  tabId: number,
  message: StartManualMessage | StopManualMessage | DiscardManualMessage,
): Promise<AckResult> {
  try {
    const response = (await chrome.tabs.sendMessage(tabId, message)) as
      | ManualAckResponse
      | undefined;
    if (response?.ok === true) return 'ok';
    if (!response || typeof response !== 'object') return 'gone';
    // T029：stopManual 明確回「這份文件沒有進行中的錄製」＝頁面已重新載入、舊文件的 final 遺失 → 視同 gone。
    // superseded／error／沒帶 reason（舊版 content script）維持 refused
    if (message.type === 'stopManual' && response.reason === 'notRecording') return 'gone';
    return 'refused';
  } catch {
    return 'gone';
  }
}

/** 送訊息給分頁並回報對方是否回 ok；分頁沒回應（未注入、已跳轉、已關閉）回 false */
async function sendForAck(
  tabId: number,
  message: StartManualMessage | StopManualMessage | DiscardManualMessage,
): Promise<boolean> {
  return (await sendForAckResult(tabId, message)) === 'ok';
}

/**
 * 注入到分頁 ISOLATED world 執行（會被序列化，不能引用外部變數）：
 * 告訴接下來注入的 isolated-world.js「這次是手動錄製注入」，它就不跑 Dashcam、不亮綠點
 */
function markManualInjection(): void {
  (globalThis as unknown as Record<symbol, unknown>)[Symbol.for('bugpack.injectMode')] = 'manual';
}

/** 先設旗標，再依序注入 MAIN、ISOLATED；任何一步失敗都往外拋（禁止頁面、沒有權限） */
async function injectForManual(tabId: number): Promise<void> {
  await chrome.scripting.executeScript({
    target: { tabId },
    func: markManualInjection,
    world: 'ISOLATED',
    injectImmediately: true,
  });
  for (const script of DASHCAM_SCRIPTS) {
    await chrome.scripting.executeScript({
      target: { tabId },
      files: [script.file],
      world: script.world,
      injectImmediately: true,
    });
  }
}

/** SW 自己知道的環境資訊；第一次 recSync 會以頁面的實際值覆寫 */
async function knownMeta(tabId: number, pong: PongMessage | undefined): Promise<RecMeta> {
  let url = '';
  try {
    url = (await chrome.tabs.get(tabId)).url ?? '';
  } catch {
    // 讀不到網址（沒有權限或分頁剛關）：留空
  }
  return {
    url,
    viewport: '',
    userAgent: typeof navigator !== 'undefined' ? navigator.userAgent : '',
    // 臨時注入的一定是晚注入；已注入的沿用它自己回報的值
    lateInjection: pong ? pong.lateInjection === true : true,
  };
}

// ── 開始／停止 ──

async function start(tabId: number): Promise<void> {
  const pong = await ping(tabId);
  if (!pong) {
    // 已注入（Dashcam 網域）就不重注入：重注入會讓舊的一份收攤，Dashcam buffer 跟著清掉
    try {
      await injectForManual(tabId);
    } catch {
      await flashError(tabId);
      return;
    }
  }

  const startedAt = Date.now();
  const rec: RecState = {
    startedAt,
    meta: await knownMeta(tabId, pong),
    events: [],
    dropped: { quota: 0, expired: 0 },
  };
  try {
    await setRec(tabId, rec);
  } catch {
    await flashError(tabId);
    return;
  }

  if (!(await sendForAck(tabId, { type: 'startManual', startedAt }))) {
    await removeRec(tabId).catch(() => {});
    await flashError(tabId);
    return;
  }
  await setManualRecording(tabId);
}

/** 刪掉錄製狀態並恢復徽章（Dashcam 分頁回綠點、其他清空；還有未取回的跳轉打包就回「1」） */
async function finish(tabId: number): Promise<void> {
  await removeRec(tabId);
  const pong = await ping(tabId);
  await clearManualRecording(tabId, pong?.dashcam === true);
  if (await hasUnretrievedNavigation(tabId)) await setPending(tabId);
}

/**
 * 停止。依分頁回應分三種（T011）：
 * - ok：抽屜已開，刪 rec。但打包途中剛好 pagehide（final 已到）→ 不刪，交給 pendingPack 轉 pending（抽屜開在正要離開的頁面上，使用者看不到）
 * - gone（沒回應，或回 notRecording），或 rec 已是 final：頁面已跳轉 → 轉 navigation pending 並開預覽分頁（rec 不再卡住，下次快捷鍵可重新開始）
 * - refused 且 rec 不是 final：本頁仍在錄、只是打包例外或被較新的擷取取代 → 保留 rec，再按一次就重試，不轉 pending
 */
async function stop(tabId: number): Promise<void> {
  const before = await getRec(tabId);
  const result = await sendForAckResult(tabId, { type: 'stopManual' });
  // final 已經到了：applySync 排在本工作後面、250ms 後由 pendingPack 轉 pending，這裡不動
  if (before && finalArrived(tabId, before.startedAt)) return;
  if (result === 'ok') {
    await finish(tabId);
    return;
  }
  const rec = await getRec(tabId);
  if (!rec) return;
  if (result === 'gone' || rec.final === true) {
    if (await convertRecToPending(tabId)) await openPending(tabId);
  }
}

/** 分頁是否正在手動錄製（讀 storage.session，不靠記憶體） */
export async function isManualRecording(tabId: number): Promise<boolean> {
  try {
    return (await getRec(tabId)) !== undefined;
  } catch {
    return false;
  }
}

/** 快捷鍵 toggle-manual-rec：錄製中 → 停止並開抽屜；否則開始 */
export function toggleManual(tabId: number): Promise<void> {
  return enqueue(tabId, async () => {
    if (await getRec(tabId)) await stop(tabId);
    else await start(tabId);
  });
}

/**
 * Popup「放棄這次錄製」（T012）：請分頁收掉錄製條與 buffer、刪 rec、恢復徽章；不打包。
 * 分頁沒回應（已跳轉、已關閉）也照樣刪；沒在錄就不做事。
 * 排在每分頁佇列：和每秒同步、停止、跳轉轉存不會交錯（rec 刪掉後，遲到的 final 不會再轉成 pending）
 */
export function discardManual(tabId: number): Promise<void> {
  return enqueue(tabId, async () => {
    if (!(await getRec(tabId))) return;
    await sendForAck(tabId, { type: 'discardManual' });
    await finish(tabId);
  });
}

// ── 每秒同步 ──

const text = (value: unknown, max: number): string =>
  typeof value === 'string' ? value.slice(0, max) : '';

const count = (value: unknown): number =>
  typeof value === 'number' && Number.isFinite(value) && value > 0 ? Math.floor(value) : 0;

/** content script 送來的快照先整理過再存（欄位型別、長度、筆數上限） */
function toRecState(message: RecSyncMessage): RecState {
  const meta = (message.meta ?? {}) as Partial<RecMeta>;
  const dropped = (message.dropped ?? {}) as Partial<RecState['dropped']>;
  return {
    startedAt: message.startedAt,
    meta: {
      url: text(meta.url, LIMITS.urlChars),
      viewport: text(meta.viewport, 32),
      userAgent: text(meta.userAgent, 512),
      lateInjection: meta.lateInjection === true,
    },
    events: Array.isArray(message.events) ? message.events.slice(-LIMITS.bufferTotal) : [],
    dropped: { quota: count(dropped.quota), expired: count(dropped.expired) },
    ...(message.final === true ? { final: true } : {}),
    // 收到這次同步的時間：沒有 pagehide 訊號就轉 pending 時當作結束時間（T029）
    syncedAt: Date.now(),
  };
}

/**
 * 以完整快照覆寫 rec:<tabId>（冪等）。
 * 沒在錄、或 startedAt 對不上（上一輪錄製遲到的同步）就丟掉，不讓已停止的錄製復活。
 * 配額不足的處理在 setRec；還是寫不進去就保留上一份
 */
function applySync(tabId: number, message: RecSyncMessage): Promise<void> {
  return enqueue(tabId, async () => {
    const current = await getRec(tabId);
    if (!current || current.startedAt !== message.startedAt) return;
    // 已收到 pagehide 的最後一批：之後遲到的一般同步不可把 final 蓋掉
    if (current.final === true && message.final !== true) return;
    await setRec(tabId, toRecState(message));
  });
}

/** 網頁內的錄製條已自行停止或放棄（T017）：刪狀態、恢復徽章 */
function endedByPage(tabId: number): Promise<void> {
  return enqueue(tabId, () => finish(tabId));
}

export async function getRecStatus(tabId: number): Promise<RecStatusResponse> {
  try {
    const rec = await getRec(tabId);
    if (rec) return { recording: true, startedAt: rec.startedAt, eventCount: rec.events.length };
  } catch {
    // 讀不到當作沒在錄
  }
  return { recording: false };
}

/**
 * runtime 訊息處理（由 SW 入口的頂層監聽呼叫）。
 * 只認 ISOLATED → SW 與 Popup → SW 方向的 type；SW → ISOLATED 的 startManual／stopManual／discardManual 送到這裡一律不處理。
 * 回傳 true 表示會非同步回應
 */
export function handleManualMessage(
  message: RuntimeMessage,
  sender: chrome.runtime.MessageSender,
  sendResponse: (response?: unknown) => void,
): boolean | undefined {
  if (sender.id !== chrome.runtime.id) return undefined;
  const tabId = sender.tab?.id;
  switch (message?.type) {
    case 'recSync':
      if (tabId !== undefined && typeof message.startedAt === 'number') {
        void applySync(tabId, message).catch(() => {});
      }
      return undefined;
    case 'manualStoppedByPage':
    case 'manualDiscardedByPage':
      if (tabId !== undefined) void endedByPage(tabId).catch(() => {});
      return undefined;
    case 'getRecStatus':
      // 只開放給擴充功能頁面（Popup）：content script（有 sender.tab）不能查別的分頁
      if (sender.tab !== undefined || typeof message.tabId !== 'number') return undefined;
      void getRecStatus(message.tabId).then(sendResponse);
      return true;
    default:
      return undefined;
  }
}

/** 關分頁＝放棄錄製（flows F3） */
export function handleTabRemoved(tabId: number): void {
  forgetTab(tabId);
  void enqueue(tabId, () => removeRec(tabId)).catch(() => {});
}
