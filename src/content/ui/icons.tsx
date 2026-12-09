// 抽屜與錄製條共用的圖示（T029 從 Drawer.tsx、RecBar.tsx 搬出；自繪 16×16 線條，stroke 1.5、currentColor）
// 純搬移：SVG 路徑、尺寸、class 與搬移前完全相同。只有單邊在用的圖示留在各自的檔案

/**
 * 線條圖示的共用屬性（預設 16×16）。
 * SVG 表現屬性一律寫 kebab-case：本專案用 preact（非 compat），camelCase 會原樣寫進 DOM、瀏覽器不認（T030）
 */
export const ICON_BASE = {
  width: 16,
  height: 16,
  viewBox: '0 0 16 16',
  fill: 'none',
  stroke: 'currentColor',
  'stroke-width': 1.5,
  'stroke-linecap': 'round',
  'stroke-linejoin': 'round',
  'aria-hidden': 'true',
  focusable: 'false',
} as const;

/** 關閉 ×（抽屜與錄製條都是 16×16） */
export function IconClose({ size = 16 }: { size?: number }) {
  return (
    <svg {...ICON_BASE} width={size} height={size}>
      <path d="M4 4l8 8M12 4l-8 8" />
    </svg>
  );
}

/**
 * 警示三角形。尺寸不可寫死成單一值：抽屜用 16×16（16px 圖示＋gap-2 剛好對齊下方 pl-6），
 * 錄製條用 14×14（配合 13px/18px 的緊湊提示列）。
 * T047（美術 R023 第三節）：size < 16 改用 14×14 專用座標（viewBox 0 0 14 14、stroke-width 1.3），
 * 拉開驚嘆號豎線與底點的間距，1x 下不再糊成一條；size >= 16 維持原 16×16 路徑，外觀不變
 */
export function IconAlert({ size = 16, className }: { size?: number; className?: string }) {
  const cls = className ? `shrink-0 ${className}` : 'shrink-0';
  if (size < 16) {
    return (
      <svg {...ICON_BASE} width={size} height={size} viewBox="0 0 14 14" stroke-width={1.3} class={cls}>
        <path d="M7 1.5L1.2 12.5h11.6L7 1.5z" />
        <path d="M7 5.2v2.3M7 10.4h.01" />
      </svg>
    );
  }
  return (
    <svg
      {...ICON_BASE}
      width={size}
      height={size}
      class={cls}
    >
      <path d="M8 2.5L1.8 13.5h12.4L8 2.5z" />
      <path d="M8 6.5v3.5M8 11.8h.01" />
    </svg>
  );
}
