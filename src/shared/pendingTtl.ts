// 待取回打包的存活時間判斷（T029 從 background/pendingPack.ts 搬出）
// 純函式、不碰 chrome.*：SW 與預覽分頁共用，預覽分頁的建置產物才不會帶進 SW 的程式

/** 待取回打包的存活時間（architecture 第 5 節） */
export const PENDING_TTL_MS = 30 * 60_000;

/** 打包是否已過期（建立滿 30 分鐘） */
export function isExpired(pack: { createdAt: number }, now: number = Date.now()): boolean {
  return now - pack.createdAt >= PENDING_TTL_MS;
}
