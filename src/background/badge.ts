// 工具列徽章（每分頁）：記錄中＝綠底「•」、擷取失敗＝紅底「!」3 秒、手動錄製＝紅底「REC」、待取回＝藍底「1」
// SW 不保存全域狀態：徽章狀態只放在 chrome.action（每分頁），3 秒後以 getBadgeText 確認仍是「!」才清除
// 選擇：先採 setBadgeText('•')＋綠底（architecture 第 6 節）；headless 無法目視工具列，顯示效果待老闆手動試用確認
// T019（D003 第 12 項）：優先順序 ! ＞ REC ＞ 1 ＞ •；「!」的到期時間放記憶體（flashUntil），
// 計時器隨 SW 回收消失，存進 storage 也救不回，放記憶體效果相同
// T028：「1」時工具列圖示的滑鼠提示改成 badgePendingTitle（R010 #1(b)），離開「1」改回 actionTitle
import { getRec, listPending } from '../services/storage.ts';
import { t } from '../shared/i18n.ts';
import { pingTab } from './tabSerial.ts';

export const RECORDING_TEXT = '•';
export const ERROR_TEXT = '!';
export const MANUAL_TEXT = 'REC';
export const PENDING_TEXT = '1';
export const ERROR_FLASH_MS = 3_000;

const RECORDING_COLOR = '#16a34a';
/** 待取回：資訊藍（與 preview 跳轉橫幅同色系） */
const PENDING_COLOR = '#2563eb';
const ERROR_COLOR = '#dc2626';
const TEXT_COLOR = '#ffffff';

/**
 * navigation pending 的存活時間：必須等於 pendingPack.PENDING_TTL_MS（兩模組不可互相 import，
 * tests/badge.test.ts 會比對兩者相等）
 */
export const NAVIGATION_PENDING_TTL_MS = 30 * 60_000;

/** 分頁 → 最後一次「!」的到期時間（Unix 毫秒） */
const flashUntil = new Map<number, number>();

/**
 * 分頁 → 閃爍代號（T039）：每次 flashError 加 1，計時器與恢復流程記住自己的代號，
 * 只有代號仍是最新的流程可以動徽章或 flashUntil（pingTab 卡超過 3 秒、同毫秒連閃都不會重複寫入）
 * 前提：Chrome 分頁 id 在同一個瀏覽器工作階段內不重用；分頁關閉時 handleBadgeTabRemoved 會刪代號
 */
const flashGen = new Map<number, number>();

/** 這個流程的代號還是不是該分頁最新的 */
function isCurrentFlash(tabId: number, gen: number): boolean {
  return flashGen.get(tabId) === gen;
}

async function setBadge(tabId: number, text: string, color: string): Promise<void> {
  try {
    await chrome.action.setBadgeBackgroundColor({ tabId, color });
    await chrome.action.setBadgeTextColor({ tabId, color: TEXT_COLOR });
    await chrome.action.setBadgeText({ tabId, text });
  } catch {
    // 分頁已關閉：不用處理
  }
}

/** 工具列圖示的滑鼠提示（每分頁）；分頁已關閉時吞掉錯誤 */
async function setTitle(tabId: number, title: string): Promise<void> {
  try {
    await chrome.action.setTitle({ tabId, title });
  } catch {
    // 分頁已關閉：不用處理
  }
}

/** 離開「1」：標題改回預設的 actionTitle */
function restoreTitle(tabId: number): Promise<void> {
  return setTitle(tabId, t('actionTitle'));
}

/** 清空徽章並把標題改回預設 */
async function clearBadge(tabId: number): Promise<void> {
  await setBadge(tabId, '', RECORDING_COLOR);
  await restoreTitle(tabId);
}

/** 分頁正在記錄：綠點 */
export async function setRecording(tabId: number): Promise<void> {
  await setBadge(tabId, RECORDING_TEXT, RECORDING_COLOR);
  await restoreTitle(tabId);
}

/** 手動錄製中：紅底「REC」 */
export async function setManualRecording(tabId: number): Promise<void> {
  await setBadge(tabId, MANUAL_TEXT, ERROR_COLOR);
  await restoreTitle(tabId);
}

/**
 * 手動錄製停止或放棄後恢復：Dashcam 分頁回綠點、其他清空。
 * 徽章已經不是「REC」（例如正在閃「!」）就不動它，避免蓋掉錯誤提示
 */
export async function clearManualRecording(tabId: number, dashcam: boolean): Promise<void> {
  try {
    const current = await chrome.action.getBadgeText({ tabId });
    if (current !== MANUAL_TEXT) return;
  } catch {
    // 分頁已關閉
    return;
  }
  if (dashcam) await setRecording(tabId);
  else await clearBadge(tabId);
}

/** 分頁有待取回的跳轉打包（T011）：藍底「1」；滑鼠提示說明為什麼有「1」（T028） */
export async function setPending(tabId: number): Promise<void> {
  await setBadge(tabId, PENDING_TEXT, PENDING_COLOR);
  await setTitle(tabId, t('badgePendingTitle'));
}

/**
 * 待取回打包被取回或丟掉後恢復：Dashcam 分頁回綠點、其他清空。
 * 徽章已經不是「1」（例如又開始錄製顯示 REC）就不動它
 */
export async function clearPending(tabId: number, dashcam: boolean): Promise<void> {
  try {
    const current = await chrome.action.getBadgeText({ tabId });
    if (current !== PENDING_TEXT) return;
  } catch {
    // 分頁已關閉
    return;
  }
  if (dashcam) await setRecording(tabId);
  else await clearBadge(tabId);
}

/** 分頁有沒有手動錄製中的 rec: */
async function hasRec(tabId: number): Promise<boolean> {
  try {
    return (await getRec(tabId)) !== undefined;
  } catch {
    return false;
  }
}

/**
 * 分頁有沒有未取回、未過期的 navigation pending（fallback 不算）。
 * 判斷與 pendingPack.hasUnretrievedNavigation 相同；兩模組不可互相 import，所以直接讀 storage
 */
async function hasNavigationPending(tabId: number): Promise<boolean> {
  try {
    const now = Date.now();
    const packs = await listPending('navigation');
    const latest = packs
      .filter((pack) => pack.tabId === tabId && now - pack.createdAt < NAVIGATION_PENDING_TTL_MS)
      .at(-1);
    return latest !== undefined && latest.retrieved !== true;
  } catch {
    return false;
  }
}

/**
 * 「!」到期後的恢復：錄製中 → REC；有待取回 → 「1」；Dashcam 分頁 → 綠點；其餘清空。
 * T028：恢復期間又閃了一次「!」（例如 pingTab 等待中），這次恢復不可寫入。
 * T039：改用代號判斷（取代原本的 flashedAgain()＝flashUntil.has）：每個 await 之後代號過期就不寫，
 * 新的「!」不論是否已到期、舊流程卡多久都一樣
 */
async function restoreAfterFlash(tabId: number, gen: number): Promise<void> {
  const recording = await hasRec(tabId);
  if (!isCurrentFlash(tabId, gen)) return;
  if (recording) {
    await setManualRecording(tabId);
    return;
  }
  const pending = await hasNavigationPending(tabId);
  if (!isCurrentFlash(tabId, gen)) return;
  if (pending) {
    await setPending(tabId);
    return;
  }
  const dashcam = (await pingTab(tabId))?.dashcam === true;
  if (!isCurrentFlash(tabId, gen)) return;
  if (dashcam) await setRecording(tabId);
  else await clearBadge(tabId);
}

/**
 * 擷取失敗（沒有接收者、禁止頁面）：「!」顯示 3 秒後依狀態恢復（T019 修正 1）。
 * 3 秒內連按兩次：以最後一次為準，第二個「!」完整顯示 3 秒（T019 修正 2）。
 * T039：以代號判斷「最後一次」（原本比 flashUntil 時間，同毫秒連閃會兩個計時器都恢復）
 */
export async function flashError(tabId: number): Promise<void> {
  const gen = (flashGen.get(tabId) ?? 0) + 1;
  flashGen.set(tabId, gen);
  flashUntil.set(tabId, Date.now() + ERROR_FLASH_MS);
  await setBadge(tabId, ERROR_TEXT, ERROR_COLOR);
  // setBadge 期間又閃了一次：後來那次會排自己的計時器，這裡不必再排一個註定作廢的
  if (!isCurrentFlash(tabId, gen)) return;
  setTimeout(() => {
    void (async () => {
      try {
        // 後來又閃了一次：交給那一次的計時器（不刪 flashUntil，那是新的那次的）
        if (!isCurrentFlash(tabId, gen)) return;
        flashUntil.delete(tabId);
        // 這 3 秒內徽章被改成別的（例如重新整理後變綠點、開始錄製變 REC）就不動它
        const current = await chrome.action.getBadgeText({ tabId });
        if (!isCurrentFlash(tabId, gen)) return;
        if (current !== ERROR_TEXT) return;
        await restoreAfterFlash(tabId, gen);
      } catch {
        // 分頁已關閉
      }
    })();
  }, ERROR_FLASH_MS);
}

// ── 分頁事件（T019：本模組自己掛，不經 background/index.ts） ──

/**
 * 頁面載入完成：Chrome 跳轉時會清掉每分頁徽章。徽章是空的、沒在錄、有未取回的 navigation pending → 補回「1」
 * （綠點交給新頁面的 tabStatus；REC 交給 index.ts 的 tabStatus 判斷）
 */
export async function handleBadgeTabUpdated(
  tabId: number,
  changeInfo: chrome.tabs.OnUpdatedInfo,
): Promise<void> {
  if (changeInfo.status !== 'complete') return;
  try {
    if ((await chrome.action.getBadgeText({ tabId })) !== '') return;
  } catch {
    // 分頁已關閉
    return;
  }
  if (await hasRec(tabId)) return;
  if (await hasNavigationPending(tabId)) await setPending(tabId);
}

/** 關分頁：清掉記憶體裡的閃爍記號與代號（T039） */
export function handleBadgeTabRemoved(tabId: number): void {
  flashUntil.delete(tabId);
  flashGen.delete(tabId);
}

/** 測試用：分頁目前記著的「!」到期時間 */
export function getFlashUntil(tabId: number): number | undefined {
  return flashUntil.get(tabId);
}

// 頂層同步註冊（background/index.ts 已 import 本模組，SW 被事件喚醒時就收得到）。
// 單元測試多半在 import 之後才裝假 chrome：沒有 chrome.tabs 事件就略過
const tabsApi = (globalThis as { chrome?: { tabs?: Partial<typeof chrome.tabs> } }).chrome?.tabs;
if (tabsApi?.onUpdated && tabsApi.onRemoved) {
  tabsApi.onUpdated.addListener((tabId, changeInfo) => {
    void handleBadgeTabUpdated(tabId, changeInfo).catch(() => {});
  });
  tabsApi.onRemoved.addListener((tabId) => {
    handleBadgeTabRemoved(tabId);
  });
}

/** 讀取分頁徽章文字（E2E 鉤子用） */
export async function getBadge(tabId: number): Promise<string> {
  return chrome.action.getBadgeText({ tabId });
}
