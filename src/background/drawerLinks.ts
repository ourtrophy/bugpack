// 抽屜的兩個外開連結（T018）：網頁內容腳本不能直接開擴充功能頁，經 SW 開分頁
// - openPreview：複製失敗的最後備援（R2、R8），存成 kind: 'fallback' 的 pending 後開 preview 分頁（不設徽章「1」）
// - openOptions：開設定頁並捲到指定區塊（全文底部「發現沒遮到的？」→ #redaction；截圖設定 → #output）
// 只接受自己的 content script（sender.id 相同、而且來自分頁）；內容一律視為不可信、先驗形狀
import { JPEG_PREFIX } from '../content/ui/shotImage.ts';
import { LIMITS, type PromptPreset } from '../types/index.ts';
import type {
  OpenOptionsMessage,
  OpenPreviewMeta,
  OpenPreviewResponse,
  RuntimeMessage,
} from '../types/messages.ts';
import { openFallbackPreview, type PreviewShot } from './pendingPack.ts';

/** 設定頁（相對於擴充功能根目錄，與 manifest 的 options_ui.page 一致） */
export const OPTIONS_PAGE = 'src/options/index.html';

const PRESETS: readonly PromptPreset[] = ['generic', 'react-next', 'backend'];
const OPTIONS_SECTIONS: readonly OpenOptionsMessage['section'][] = ['redaction', 'output'];

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** 筆數：有限、非負的數字（NaN、Infinity、負數都不收，T029） */
function isCount(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0;
}

/** openPreview 的 meta 形狀檢查（欄位都是 content script 自己組的；壞掉就不處理） */
export function isOpenPreviewMeta(value: unknown): value is OpenPreviewMeta {
  if (!isObject(value)) return false;
  const dropped = value.dropped;
  return (
    typeof value.url === 'string' &&
    typeof value.viewport === 'string' &&
    typeof value.userAgent === 'string' &&
    typeof value.lateInjection === 'boolean' &&
    (value.mode === 'dashcam' || value.mode === 'manual') &&
    typeof value.durationSec === 'number' &&
    Number.isFinite(value.durationSec) &&
    Array.isArray(value.notCaptured) &&
    value.notCaptured.every((item) => typeof item === 'string') &&
    isObject(dropped) &&
    isCount(dropped.quota) &&
    isCount(dropped.expired) &&
    typeof value.note === 'string' &&
    PRESETS.includes(value.preset as PromptPreset) &&
    (value.copyStep === undefined || value.copyStep === 'image')
  );
}

/** openPreview 帶的截圖；沒帶或不合格都回 undefined（當作沒有圖，文字照常處理） */
function readShot(value: unknown): PreviewShot | undefined {
  if (!isObject(value)) return undefined;
  const { dataUrl, kind } = value;
  if (typeof dataUrl !== 'string' || !dataUrl.startsWith(JPEG_PREFIX)) return undefined;
  if (dataUrl.length > LIMITS.shotMaxChars) return undefined;
  if (kind !== 'capture' && kind !== 'afterNavigation') return undefined;
  return { dataUrl, kind };
}

/** 設定頁的網址（帶區塊 hash） */
export function optionsUrl(section: OpenOptionsMessage['section']): string {
  return chrome.runtime.getURL(`${OPTIONS_PAGE}#${section}`);
}

/**
 * runtime 訊息處理（SW 入口的頂層監聽呼叫）：只看 openPreview／openOptions。
 * - openPreview：存好、分頁開了才回 { ok: true }；存不進去（例如配額不足）或開不了分頁回 { ok: false }，
 *   抽屜據此顯示簡短錯誤（T029）。回傳 true＝非同步回應、保持通道
 * - openOptions：不回覆
 */
export function handleDrawerLinkMessage(
  message: RuntimeMessage,
  sender: chrome.runtime.MessageSender,
  sendResponse?: (response?: unknown) => void,
): true | undefined {
  if (sender.id !== chrome.runtime.id) return undefined;
  const tabId = sender.tab?.id;
  if (typeof tabId !== 'number') return undefined;
  if (message?.type === 'openPreview') {
    const reply = (ok: boolean): void => {
      const response: OpenPreviewResponse = { ok };
      sendResponse?.(response);
    };
    if (!Array.isArray(message.events) || !isOpenPreviewMeta(message.meta)) {
      // 格式壞掉：不處理，但照樣回失敗，抽屜不會一直停在處理中
      reply(false);
      return undefined;
    }
    const shot = readShot(message.shot);
    void openFallbackPreview(tabId, message.events, message.meta, shot).then(
      () => reply(true),
      () => reply(false),
    );
    return true;
  }
  if (message?.type === 'openOptions') {
    if (!OPTIONS_SECTIONS.includes(message.section)) return undefined;
    void chrome.tabs.create({ url: optionsUrl(message.section) }).catch(() => {});
  }
  return undefined;
}
