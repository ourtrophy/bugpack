// 拍照服務（architecture 第 21.1～21.3 節）：ISOLATED 送 requestShot，SW 拍該分頁的可見範圍
// - 沒有權限、逾時、期間換了分頁等任何失敗都回 failed，不影響打包
// - 絕不可排進 enqueueForTab：stop() 在佇列裡等 ISOLATED 回覆，ISOLATED 這時會反過來要求拍照，排隊就死結
// - 圖片可能含敏感畫面：不寫 log，也不把錯誤往外傳
import { decodeShot } from '../content/ui/shotImage.ts';
import { LIMITS } from '../types/index.ts';
import type { RequestShotResponse, RuntimeMessage } from '../types/messages.ts';

/** 第一次拍照的 JPEG 品質（captureVisibleTab 用 0～100） */
const CAPTURE_QUALITY = 90;
/** 過大重編的 JPEG 品質（canvas 用 0～1） */
const REENCODE_QUALITY = 0.8;

const FAILED: RequestShotResponse = { status: 'failed' };

interface ShotTarget {
  windowId: number;
  origin: string;
}

/** 分頁目前可不可以拍；不在前景，或網址缺漏、無法解析（無法確認來源）都回 null */
async function readTarget(tabId: number): Promise<ShotTarget | null> {
  const { active, url, windowId } = await chrome.tabs.get(tabId);
  if (!active || !url || !URL.canParse(url)) return null;
  const { origin } = new URL(url);
  // file: 之類的不透明來源都是 'null'，彼此分不出來，改比整個網址
  return { windowId, origin: origin === 'null' ? url : origin };
}

function blobToDataUrl(blob: Blob): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(reader.result as string);
    reader.onerror = () => reject(new Error('screenshot encode failed'));
    reader.readAsDataURL(blob);
  });
}

/** 縮到長邊上限並降低品質重編一次；做不到回 null */
async function reencode(dataUrl: string): Promise<string | null> {
  const bitmap = await decodeShot(dataUrl);
  if (!bitmap) return null;
  try {
    const scale = Math.min(1, LIMITS.shotMaxEdge / Math.max(bitmap.width, bitmap.height));
    const width = Math.max(1, Math.round(bitmap.width * scale));
    const height = Math.max(1, Math.round(bitmap.height * scale));
    const canvas = new OffscreenCanvas(width, height);
    const ctx = canvas.getContext('2d');
    if (!ctx) return null;
    ctx.imageSmoothingQuality = 'high';
    ctx.drawImage(bitmap, 0, 0, width, height);
    const blob = await canvas.convertToBlob({ type: 'image/jpeg', quality: REENCODE_QUALITY });
    return await blobToDataUrl(blob);
  } finally {
    bitmap.close();
  }
}

/** 拍照本體；activatedWindows 由呼叫端的監聽持續寫入，signal 逾時後不再做剩下的工作 */
async function shoot(
  tabId: number,
  activatedWindows: ReadonlySet<number>,
  signal: AbortSignal,
): Promise<RequestShotResponse> {
  const before = await readTarget(tabId);
  if (!before || signal.aborted) return FAILED;
  const dataUrl = await chrome.tabs.captureVisibleTab(before.windowId, {
    format: 'jpeg',
    quality: CAPTURE_QUALITY,
  });
  const after = await readTarget(tabId);
  if (!after || after.windowId !== before.windowId || after.origin !== before.origin) return FAILED;
  // 前後都在前景，中間仍可能切走又切回來，拍到的就是別的分頁
  if (activatedWindows.has(before.windowId) || signal.aborted || !dataUrl) return FAILED;
  if (dataUrl.length <= LIMITS.shotMaxChars) return { status: 'ok', dataUrl };
  const smaller = await reencode(dataUrl);
  if (!smaller || smaller.length > LIMITS.shotMaxChars) return FAILED;
  return { status: 'ok', dataUrl: smaller };
}

/** 拍分頁目前的可見範圍；永不 reject，最多等 LIMITS.shotTimeoutMs，遲到的圖直接丟掉 */
export async function takeTabShot(tabId: number): Promise<RequestShotResponse> {
  const activatedWindows = new Set<number>();
  const onActivated = ({ windowId }: { windowId: number }): void => {
    activatedWindows.add(windowId);
  };
  const timeout = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    // 第一次查分頁之前就開始聽，查詢與拍照之間才沒有空窗
    chrome.tabs.onActivated.addListener(onActivated);
    return await Promise.race([
      shoot(tabId, activatedWindows, timeout.signal),
      new Promise<RequestShotResponse>((resolve) => {
        timer = setTimeout(() => {
          timeout.abort();
          resolve(FAILED);
        }, LIMITS.shotTimeoutMs);
      }),
    ]);
  } catch {
    return FAILED;
  } finally {
    clearTimeout(timer);
    chrome.tabs.onActivated.removeListener(onActivated);
  }
}

/**
 * runtime 訊息處理（SW 入口的頂層監聽呼叫）：只看 requestShot，只收自己的 content script 從最上層頁框送來的。
 * 回傳 true＝非同步回應、保持通道
 */
export function handleShotMessage(
  message: RuntimeMessage,
  sender: chrome.runtime.MessageSender,
  sendResponse: (response?: unknown) => void,
): true | undefined {
  if (message?.type !== 'requestShot' || sender.id !== chrome.runtime.id) return undefined;
  const tabId = sender.tab?.id;
  if (typeof tabId !== 'number' || sender.frameId !== 0) return undefined;
  void takeTabShot(tabId).then(sendResponse);
  return true;
}
