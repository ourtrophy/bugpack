// 指令：快捷鍵 capture-dashcam 走 captureTab；toggle-manual-rec 走 onManualShortcut（T010、D003 第 11 項）
// 工具列圖示點了是開 Popup（T012，manifest 的 default_popup），不會觸發 action.onClicked；
// Popup 的按鈕以 popupCommand 訊息送到這裡，由 handlePopupCommand 分派
import { MANUAL_REC_COMMAND } from '../shared/shortcuts.ts';
import type {
  CaptureMessage,
  PopupCommandMessage,
  PopupCommandName,
  ShortcutsResponse,
} from '../types/messages.ts';
import { flashError } from './badge.ts';
import { discardManual, isManualRecording, toggleManual } from './manualRecording.ts';
import {
  discardPending,
  getNavigationPending,
  hasUnretrievedNavigation,
  isOpeningPending,
  openPending,
} from './pendingPack.ts';
import { whenIdle } from './scriptRegistry.ts';

export { MANUAL_REC_COMMAND };

/** ISOLATED 收到 capture 後的回應 */
interface CaptureResponse {
  ok?: boolean;
}

/**
 * 要求分頁的 ISOLATED 打包並開抽屜。
 * 沒有接收者（非白名單網域、尚未注入）或禁止頁面（chrome://、商店）→ 徽章閃「!」。
 */
export async function captureTab(tabId: number): Promise<void> {
  const message: CaptureMessage = { type: 'capture' };
  try {
    const response = (await chrome.tabs.sendMessage(tabId, message)) as CaptureResponse | undefined;
    if (response?.ok === true) return;
  } catch {
    // Receiving end does not exist：往下顯示錯誤
  }
  await flashError(tabId);
}

/**
 * 快捷鍵 toggle-manual-rec（D003 第 11 項）：
 * 分頁正在錄製（有 rec:）→ 直接停止（T028：先看 rec 再看待取回打包，與徽章 REC ＞ 1、Popup D ＞ G 一致）；
 * 沒在錄且該分頁有還沒取回的跳轉打包（kind === 'navigation'；fallback 不算）→ 開啟該打包，不開始新錄製
 * （錄製中整頁跳轉後錄製條消失，使用者再按快捷鍵是想「停止」，與 Popup 狀態 G 的主按鈕一致）；
 * 開不成（剛好過期）或沒有待取回的 → 照常開始／停止錄製
 */
export async function onManualShortcut(tabId: number): Promise<void> {
  // 取回要等補拍，期間打包已標記取回：連按算同一次取回，不可變成開始錄製。
  // 要在第一個 await 之前判斷，否則等待期間取回剛好結束就看不出來
  if (isOpeningPending(tabId)) {
    await openPending(tabId);
    return;
  }
  if (await isManualRecording(tabId)) {
    await toggleManual(tabId);
    return;
  }
  if ((await hasUnretrievedNavigation(tabId)) && (await openPending(tabId))) return;
  // 上面等待期間才開始的取回：打包剛被標記取回，所以查不到，一樣併入同一次
  if (isOpeningPending(tabId)) {
    await openPending(tabId);
    return;
  }
  await toggleManual(tabId);
}

/** 丟掉該分頁的跳轉打包（Popup 狀態 G 的「丟掉這次打包」）；沒有就不做事 */
async function discardPendingOfTab(tabId: number): Promise<void> {
  const pack = await getNavigationPending(tabId);
  if (pack) await discardPending(pack.packId);
}

/**
 * Popup 狀態 B 的「重新整理並開始記錄」：先等動態註冊對帳跑完（T028），
 * 避免剛啟用網域、registerContentScripts 還沒完成就重新載入，新頁面沒被注入
 */
async function reloadAndRecord(tabId: number): Promise<void> {
  await whenIdle();
  await chrome.tabs.reload(tabId);
}

const POPUP_HANDLERS: Record<PopupCommandName, (tabId: number) => Promise<unknown>> = {
  capture: (tabId) => captureTab(tabId),
  toggleManual: (tabId) => toggleManual(tabId),
  discardManual: (tabId) => discardManual(tabId),
  openPending: (tabId) => openPending(tabId),
  discardPending: (tabId) => discardPendingOfTab(tabId),
  reloadAndRecord: (tabId) => reloadAndRecord(tabId),
};

/** Popup 的按鈕（T012）：不認得的指令或不合法的分頁 id 一律不做事 */
export async function handlePopupCommand(
  message: Pick<PopupCommandMessage, 'command' | 'tabId'>,
): Promise<void> {
  const { command, tabId } = message;
  if (typeof tabId !== 'number' || !Number.isInteger(tabId)) return;
  if (typeof command !== 'string' || !Object.hasOwn(POPUP_HANDLERS, command)) return;
  await POPUP_HANDLERS[command](tabId);
}

/**
 * 訊息是不是從擴充功能自己的頁面送來的（Popup：沒有 sender.tab；E2E 把 Popup 當分頁開：sender.url 在擴充功能底下）。
 * content script 的 sender.url 是所在網頁的網址，進不來
 */
export function isExtensionPage(sender: chrome.runtime.MessageSender): boolean {
  if (sender.id !== chrome.runtime.id) return false;
  if (sender.tab === undefined) return true;
  try {
    return typeof sender.url === 'string' && sender.url.startsWith(chrome.runtime.getURL(''));
  } catch {
    return false;
  }
}

/**
 * runtime 訊息 popupCommand（由 SW 入口的頂層監聽呼叫）：只收擴充功能頁面送來的。
 * 先回 { ok: true }（Popup 收到就關閉），動作在背景跑完；回傳是否已處理
 */
export function handlePopupMessage(
  message: PopupCommandMessage,
  sender: chrome.runtime.MessageSender,
  sendResponse: (response?: unknown) => void,
): boolean {
  if (!isExtensionPage(sender)) return false;
  sendResponse({ ok: true });
  void handlePopupCommand(message).catch(() => {});
  return true;
}

/** 註冊快捷鍵指令的監聽（必須在 SW 頂層同步呼叫） */
export function registerCommands(): void {
  chrome.commands.onCommand.addListener((command, tab) => {
    if (tab?.id === undefined) return;
    if (command === 'capture-dashcam') void captureTab(tab.id);
    else if (command === MANUAL_REC_COMMAND) void onManualShortcut(tab.id).catch(() => {});
  });
}

/**
 * 查詢實際指派的快捷鍵（使用者可在 chrome://extensions/shortcuts 改；預設組合被 Chrome 保留時會是空字串）。
 * 查詢失敗回傳 manualRec: undefined，呼叫端當作「未知」。
 */
export async function getShortcuts(): Promise<ShortcutsResponse> {
  try {
    const commands = await chrome.commands.getAll();
    const manual = commands.find((command) => command.name === MANUAL_REC_COMMAND);
    return { type: 'shortcuts', manualRec: manual?.shortcut ?? '' };
  } catch {
    return { type: 'shortcuts' };
  }
}
