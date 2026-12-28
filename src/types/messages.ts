// 訊息型別：runtime（SW ↔ content script）與 bridge（MAIN ↔ ISOLATED，見 architecture 第 4 節）
import type { PromptPreset, ScreenshotKind, TimelineEvent } from './index.ts';

// ── runtime 訊息（chrome.runtime / chrome.tabs.sendMessage） ──

/** SW → ISOLATED：要求打包（快捷鍵、工具列圖示） */
export interface CaptureMessage {
  type: 'capture';
}

/** SW／Popup → ISOLATED：確認是否已注入 */
export interface PingMessage {
  type: 'ping';
  /** Popup 才帶（T012）：要求回覆附上 bufferedSec；SW 的一般 ping 不帶，回覆維持原樣 */
  withBuffer?: boolean;
}

/** ISOLATED → 回應 ping */
export interface PongMessage {
  type: 'pong';
  /** 是否為晚注入（頁面載入後才補注入） */
  lateInjection: boolean;
  /** 這份腳本有沒有在跑 Dashcam（手動錄製臨時注入的實例為 false；SW 據此決定停止後徽章回綠點或清空） */
  dashcam: boolean;
  /**
   * Dashcam buffer 實際涵蓋的秒數（0～60；T012 的 Popup 狀態 A 顯示用）。
   * 只在 ping 帶 withBuffer、而且這份腳本有跑 Dashcam 時才有
   */
  bufferedSec?: number;
  /**
   * 這份文件目前有沒有進行中的手動錄製（T029）。
   * 舊版 content script 不帶這個欄位：undefined 時 SW 沿用舊判斷（有回應就當作文件還在）
   */
  recording?: boolean;
}

/** ISOLATED → SW：握手完成、分頁正在記錄（SW 據此設徽章） */
export interface TabStatusMessage {
  type: 'tabStatus';
  recording: boolean;
}

/** SW → ISOLATED：安裝時補注入後通知（R9） */
export interface LateInjectionMessage {
  type: 'lateInjection';
}

/** ISOLATED → SW：查詢實際指派的快捷鍵（content script 不能直接呼叫 chrome.commands） */
export interface GetShortcutsMessage {
  type: 'getShortcuts';
}

/** SW → 回應 getShortcuts */
export interface ShortcutsResponse {
  type: 'shortcuts';
  /** toggle-manual-rec 的實際按鍵；空字串＝使用者未設定；undefined＝查詢失敗（未知） */
  manualRec?: string;
}

// ── 手動錄製（T010 定義齊，T011／T017 沿用）：不同方向用不同的 type，不共用 ──

/** 手動錄製的環境資訊；url 為送出當下的 location.href */
export interface RecMeta {
  url: string;
  viewport: string;
  userAgent: string;
  lateInjection: boolean;
}

/** SW → ISOLATED：開始手動錄製 */
export interface StartManualMessage {
  type: 'startManual';
  /** SW 記下的開始時間（Unix 毫秒）；之後每次 recSync 原樣帶回 */
  startedAt: number;
}

/** SW → ISOLATED：停止、打包並開抽屜 */
export interface StopManualMessage {
  type: 'stopManual';
}

/** SW → ISOLATED：放棄這次錄製（不打包） */
export interface DiscardManualMessage {
  type: 'discardManual';
}

/**
 * stopManual 回 ok: false 的原因（T029）：
 * notRecording＝這份文件沒有進行中的錄製（例如頁面重新載入過）；
 * superseded＝被較新的擷取取代，或等待中被放棄／重新開始（錄製狀態由別的流程處理）；
 * error＝打包例外（錄製照常繼續，可重試）
 */
export type ManualStopFailReason = 'notRecording' | 'superseded' | 'error';

/** ISOLATED → 回應 startManual／stopManual／discardManual */
export interface ManualAckResponse {
  ok: boolean;
  /** 只有 stopManual 回 ok: false 時才帶；舊版 content script 不帶 */
  reason?: ManualStopFailReason;
}

/** ISOLATED → SW：手動錄製的完整快照（冪等，SW 直接覆寫 rec:<tabId>） */
export interface RecSyncMessage {
  type: 'recSync';
  startedAt: number;
  meta: RecMeta;
  events: TimelineEvent[];
  dropped: { quota: number; expired: number };
  /** pagehide 時的最後一批 */
  final?: boolean;
}

/** ISOLATED → SW：使用者在網頁內的錄製條按了停止（T017 送出；頁面已自行打包開抽屜） */
export interface ManualStoppedByPageMessage {
  type: 'manualStoppedByPage';
}

/** ISOLATED → SW：使用者在網頁內的錄製條按了放棄（T017 送出） */
export interface ManualDiscardedByPageMessage {
  type: 'manualDiscardedByPage';
}

/** Popup → SW：查詢分頁的錄製狀態（T012 用） */
export interface GetRecStatusMessage {
  type: 'getRecStatus';
  tabId: number;
}

/** SW → 回應 getRecStatus */
export interface RecStatusResponse {
  recording: boolean;
  startedAt?: number;
  eventCount?: number;
}

/** Popup 按鈕對應的動作（T012） */
export type PopupCommandName =
  | 'capture'
  | 'toggleManual'
  | 'discardManual'
  | 'openPending'
  | 'discardPending'
  | 'reloadAndRecord';

/** Popup → SW：對指定分頁執行動作；SW 收到就先回 { ok: true }，Popup 隨即關閉 */
export interface PopupCommandMessage {
  type: 'popupCommand';
  command: PopupCommandName;
  tabId: number;
}

// ── 抽屜備援（T018）：網頁內容腳本不能直接開擴充功能頁，經 SW 開分頁 ──

/** openPreview 帶的環境資訊：重新打包需要的全部 meta，加上抽屜當下的備註與 Prompt 預設 */
export interface OpenPreviewMeta extends RecMeta {
  mode: 'dashcam' | 'manual';
  /** 實際錄製秒數（與抽屜的 payload.durationSec 相同） */
  durationSec: number;
  notCaptured: string[];
  dropped: { quota: number; expired: number };
  note: string;
  preset: PromptPreset;
  /** 預覽頁直接從「複製截圖」這一步開始（文字已在抽屜複製過，architecture 第 21.6 節） */
  copyStep?: 'image';
}

/**
 * ISOLATED → SW：複製失敗的最後備援，在擴充功能分頁開同一份打包（R2、R8）。
 * 一律帶原始事件（不帶已打包的 Markdown），由 preview 以同一份設定重新打包
 */
export interface OpenPreviewMessage {
  type: 'openPreview';
  events: TimelineEvent[];
  meta: OpenPreviewMeta;
  /** 抽屜目前的截圖；沒有可用的圖就不帶 */
  shot?: { dataUrl: string; kind: ScreenshotKind };
}

/** ISOLATED → SW：開設定頁並捲到指定區塊（自訂黑名單 #redaction、輸出 #output） */
export interface OpenOptionsMessage {
  type: 'openOptions';
  section: 'redaction' | 'output';
}

/** SW → 回應 openPreview（T029）：存不進去（例如配額不足）或開不了分頁回 ok: false */
export interface OpenPreviewResponse {
  ok: boolean;
}

/** 預覽分頁 → SW：丟掉一筆待取回打包（T029；只帶 packId，不帶內容） */
export interface DiscardPackMessage {
  type: 'discardPack';
  packId: string;
}

/** SW → 回應 discardPack */
export interface DiscardPackResponse {
  ok: boolean;
}

// ── 截圖（architecture 第 21.2 節） ──

/** ISOLATED → SW：拍目前分頁的可見範圍（送出前已藏好自己的 UI）；處理時不可排進 enqueueForTab */
export interface RequestShotMessage {
  type: 'requestShot';
}

/** SW → 回應 requestShot */
export type RequestShotResponse = { status: 'ok'; dataUrl: string } | { status: 'failed' };

/** SW → ISOLATED：藏起或還原自己的 UI（SW 自行拍照時用） */
export interface ShotUiMessage {
  type: 'shotUi';
  hidden: boolean;
  /** 同一次拍照的藏起與還原帶同一個值 */
  token: string;
}

/** ISOLATED → 回應 shotUi；hidden: true 時等到 2 個 rAF 才回 ok: true，等不到回 ok: false（SW 就不拍） */
export interface ShotUiResponse {
  ok: boolean;
}

export type RuntimeMessage =
  | RequestShotMessage
  | ShotUiMessage
  | DiscardPackMessage
  | OpenPreviewMessage
  | OpenOptionsMessage
  | CaptureMessage
  | PingMessage
  | PongMessage
  | TabStatusMessage
  | LateInjectionMessage
  | GetShortcutsMessage
  | StartManualMessage
  | StopManualMessage
  | DiscardManualMessage
  | RecSyncMessage
  | ManualStoppedByPageMessage
  | ManualDiscardedByPageMessage
  | GetRecStatusMessage
  | PopupCommandMessage;

// ── bridge 訊息（MAIN ↔ ISOLATED） ──

/** 共用 namespace，用來辨識自己的 window message（不是安全邊界） */
export const BRIDGE_NS = '__bugpack__';

/** MAIN → window.postMessage：廣播「我在這裡」，不含任何資料 */
export interface BridgeReadyMessage {
  ns: typeof BRIDGE_NS;
  type: 'ready';
}

/** ISOLATED → window.postMessage：附上 transfer 的 port2（在 MessageEvent.ports[0]） */
export interface BridgeHelloMessage {
  ns: typeof BRIDGE_NS;
  type: 'hello';
}

/** MAIN → port：擷取到的事件（ISOLATED 端一律視為不可信、需驗證與截斷） */
export interface BridgeEventMessage {
  ns: typeof BRIDGE_NS;
  type: 'event';
  event: TimelineEvent;
}

export type BridgeMessage = BridgeReadyMessage | BridgeHelloMessage | BridgeEventMessage;
