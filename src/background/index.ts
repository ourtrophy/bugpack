// Service worker 入口（無全域狀態）：動態註冊對帳、安裝時補注入、擷取指令、徽章
// 所有監聽都在頂層同步註冊，SW 被事件喚醒時才收得到
import { getRec, onSettingsChanged, purgeOrphanShots } from '../services/storage.ts';
import type { PopupCommandName, RuntimeMessage } from '../types/messages.ts';
import { getBadge, setManualRecording, setPending, setRecording } from './badge.ts';
import {
  captureTab,
  getShortcuts,
  handlePopupCommand,
  handlePopupMessage,
  onManualShortcut,
  registerCommands,
} from './commands.ts';
import { handleDrawerLinkMessage } from './drawerLinks.ts';
import {
  getNavigationPending,
  handlePendingMessage,
  handleTabUpdated,
  hasUnretrievedNavigation,
  purgeExpired,
} from './pendingPack.ts';
import {
  handleManualMessage,
  handleTabRemoved,
  isManualRecording,
  toggleManual,
} from './manualRecording.ts';
import { handleShotMessage } from './screenshot.ts';
import { reconcile, reinjectOpenTabs, whenIdle } from './scriptRegistry.ts';

/** 首次安裝後開啟的歡迎頁（相對於擴充功能根目錄，與建置輸出路徑一致） */
const WELCOME_PAGE = 'src/welcome/index.html';

chrome.runtime.onInstalled.addListener((details) => {
  // 先對帳再補注入（兩者共用同一把鎖，依序執行）
  void reconcile().catch(() => {});
  void reinjectOpenTabs().catch(() => {});
  // 只在全新安裝時開一次歡迎頁；更新、Chrome 更新、共用模組更新都不開
  if (details?.reason === 'install') {
    void chrome.tabs.create({ url: chrome.runtime.getURL(WELCOME_PAGE) }).catch(() => {});
  }
});

chrome.runtime.onStartup.addListener(() => {
  void reconcile().catch(() => {});
});

// 使用者授予或撤銷網域權限後重新對帳
chrome.permissions.onAdded.addListener(() => {
  void reconcile().catch(() => {});
});
chrome.permissions.onRemoved.addListener(() => {
  void reconcile().catch(() => {});
});

// 只有 Dashcam 網域清單變了才重新對帳（其他設定變更不影響註冊）
onSettingsChanged((next, prev) => {
  if (prev && JSON.stringify(next.dashcamDomains) === JSON.stringify(prev.dashcamDomains)) return;
  void reconcile().catch(() => {});
});

registerCommands();

// ISOLATED 啟動並送出握手後回報 tabStatus：設定該分頁的綠點
// ISOLATED 查詢 getShortcuts：回傳實際指派的快捷鍵（抽屜提示用）
// Popup 送 popupCommand：執行按鈕對應的動作（T012）
chrome.runtime.onMessage.addListener((message: RuntimeMessage, sender, sendResponse) => {
  if (sender.id !== chrome.runtime.id) return;
  if (message?.type === 'getShortcuts') {
    void getShortcuts().then(sendResponse);
    // 回傳 true：非同步回應，訊息通道保持開啟
    return true;
  }
  // Popup 的按鈕（T012）：先回 ok、動作在背景跑（同步回應，不用保持通道）
  if (message?.type === 'popupCommand') {
    handlePopupMessage(message, sender, sendResponse);
    return;
  }
  if (message?.type !== 'tabStatus') return;
  const tabId = sender.tab?.id;
  if (tabId === undefined || !message.recording) return;
  // 分頁還有 rec:（錄製中；或整頁跳轉後、轉成 pending 之前）就維持 REC；
  // 有未取回的跳轉打包就維持「1」（T011）；都不是才顯示綠點
  void (async () => {
    if (await isManualRecording(tabId)) await setManualRecording(tabId);
    else if (await hasUnretrievedNavigation(tabId)) await setPending(tabId);
    else await setRecording(tabId);
  })().catch(() => {});
});

// 手動錄製（T010）：每秒同步 recSync、網頁內錄製條的停止／放棄、Popup 查詢狀態
// 先註冊：同一則 recSync final 由 manualRecording 寫入 rec（排進分頁佇列），再由 pendingPack 排 250ms 後的轉存判斷
chrome.runtime.onMessage.addListener(handleManualMessage);
// 待取回打包（T011）：recSync final → 250ms 後分頁仍在就轉 navigation pending；預覽分頁的 discardPack（T029）
chrome.runtime.onMessage.addListener(handlePendingMessage);

// 抽屜的外開連結（T018）：複製失敗備援開 preview（fallback pending）、開設定頁指定區塊
chrome.runtime.onMessage.addListener(handleDrawerLinkMessage);

// 拍照（T084）：直接處理，不可排進分頁佇列（會和 stop() 死結，見 screenshot.ts）
chrome.runtime.onMessage.addListener(handleShotMessage);

// 關分頁＝放棄錄製
chrome.tabs.onRemoved.addListener(handleTabRemoved);

// 整頁跳轉的備援訊號（loading 且舊文件已不在）；載入完成後補回徽章「1」由 badge.ts 自己掛的監聽負責
chrome.tabs.onUpdated.addListener(handleTabUpdated);

// SW 每次啟動都清一次過期打包與孤兒截圖（沒有 alarms 權限，不能定時清）；清不掉就等下次
void (async () => {
  await purgeExpired().catch(() => {});
  await purgeOrphanShots().catch(() => {});
})();

// E2E 鉤子：瀏覽器級快捷鍵按不到，測試直接呼叫同一個處理函式。只在 build:e2e 編入，正式版會被移除
if (import.meta.env.MODE === 'e2e') {
  (self as unknown as Record<string, unknown>).__bugpackTest = {
    capture: (tabId: number) => captureTab(tabId),
    getBadge: (tabId: number) => getBadge(tabId),
    reinjectOpenTabs: () => reinjectOpenTabs(),
    /** 直接呼叫 toggleManual（開始／停止），不經 D003 第 11 項判斷（有未取回打包時先開打包） */
    toggleManual: (tabId: number) => toggleManual(tabId),
    /** 真正的 Ctrl+Shift+E 行為（onManualShortcut，含 D003 第 11 項判斷） */
    manualShortcut: (tabId: number) => onManualShortcut(tabId),
    /** 等同按 Popup 的按鈕（直接呼叫 handlePopupCommand） */
    popupCommand: (command: PopupCommandName, tabId: number) =>
      handlePopupCommand({ command, tabId }),
    getRec: (tabId: number) => getRec(tabId),
    /** 分頁最新一筆未過期的 navigation pending（T011）；沒有回 undefined */
    getPending: (tabId: number) => getNavigationPending(tabId),
    /** 等安裝流程（reconcile、補注入）跑完，避免測試和它競速 */
    whenIdle: () => whenIdle(),
  };
}
