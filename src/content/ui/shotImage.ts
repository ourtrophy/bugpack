// 截圖圖片工具（architecture 第 21.3 節）：dataURL → Blob → ImageBitmap → PNG，抽屜與預覽頁共用
// - 不用 fetch（ESLint 禁）也不用 <img>（會受網站 CSP img-src 影響）
// - 截圖可能含敏感畫面：錯誤訊息與 log 一律不可帶 dataURL 內容

/** 截圖 dataURL 唯一接受的開頭 */
export const JPEG_PREFIX = 'data:image/jpeg;base64,';

/** 剪貼簿 PNG 的長邊上限（px） */
const DEFAULT_MAX_EDGE_PX = 2560;

/** 只接受 JPEG 的 base64 dataURL；格式錯誤、內容是空的都回 null */
export function dataUrlToBlob(dataUrl: string): Blob | null {
  if (!dataUrl.startsWith(JPEG_PREFIX)) return null;
  let binary: string;
  try {
    binary = atob(dataUrl.slice(JPEG_PREFIX.length));
  } catch {
    return null;
  }
  if (binary === '') return null;
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return new Blob([bytes], { type: 'image/jpeg' });
}

/** 解碼成 ImageBitmap；用完由呼叫端 close()。格式錯誤或圖片損毀回 null */
export async function decodeShot(dataUrl: string): Promise<ImageBitmap | null> {
  const blob = dataUrlToBlob(dataUrl);
  if (!blob) return null;
  try {
    return await createImageBitmap(blob);
  } catch {
    return null;
  }
}

/** 轉成剪貼簿能收的 PNG；長邊超過 maxEdgePx 時等比例縮小（不放大）。失敗時 reject */
export async function shotToPng(
  dataUrl: string,
  maxEdgePx: number = DEFAULT_MAX_EDGE_PX,
): Promise<Blob> {
  const bitmap = await decodeShot(dataUrl);
  if (!bitmap) throw new Error('screenshot decode failed');
  try {
    const scale = Math.min(1, maxEdgePx / Math.max(bitmap.width, bitmap.height));
    // 極端長寬比時短邊可能四捨五入成 0，至少留 1px
    const width = Math.max(1, Math.round(bitmap.width * scale));
    const height = Math.max(1, Math.round(bitmap.height * scale));
    const canvas = new OffscreenCanvas(width, height);
    const ctx = canvas.getContext('2d');
    if (!ctx) throw new Error('canvas 2d unavailable');
    ctx.imageSmoothingQuality = 'high';
    ctx.drawImage(bitmap, 0, 0, width, height);
    return await canvas.convertToBlob({ type: 'image/png' });
  } finally {
    bitmap.close();
  }
}
