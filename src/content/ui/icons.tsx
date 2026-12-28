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

/** 14×14 外開新分頁圖示（沿用設定頁 ExternalIcon 的幾何路徑，R012 第 3.1 節）；抽屜與截圖列共用 */
export function IconExternal({ className }: { className?: string }) {
  return (
    <svg {...ICON_BASE} width={14} height={14} class={className}>
      <path d="M6.5 3.5H4a1.5 1.5 0 0 0-1.5 1.5v7A1.5 1.5 0 0 0 4 13.5h7a1.5 1.5 0 0 0 1.5-1.5V9.5" />
      <path d="M9.5 2.5h4v4M13.5 2.5L7.5 8.5" />
    </svg>
  );
}

/** 12×12 放大（對角展開），疊在縮圖右下角（R030 T077 第 3 節） */
export function IconZoomIn() {
  return (
    <svg {...ICON_BASE} width={12} height={12} viewBox="0 0 12 12" stroke-width={1.4}>
      <path d="M7.5 2H10v2.5M4.5 10H2V7.5M10 2L6.8 5.2M2 10l3.2-3.2" />
    </svg>
  );
}

/** 16×16 圖片（第二步「再複製截圖」，R030 T078 第 3 節） */
export function IconImage({ className }: { className?: string }) {
  return (
    <svg {...ICON_BASE} class={className}>
      <rect x="2" y="2.5" width="12" height="11" rx="1.5" />
      <circle cx="5.5" cy="6" r="1" fill="currentColor" stroke="none" />
      <path d="M2.5 11.5L6 8l2.5 2.5L10.5 8.5l3 3" />
    </svg>
  );
}

/** 16×16 沒有圖片 */
export function IconImageOff({ className }: { className?: string }) {
  return (
    <svg {...ICON_BASE} class={className}>
      <path d="M2 2l12 12" />
      <path d="M5.2 2.5h7.3A1.5 1.5 0 0 1 14 4v6.8" />
      <path d="M10.8 13.5H3.5A1.5 1.5 0 0 1 2 12V5.2" />
      <path d="M2.5 11.5L5.5 8.5l1.5 1.5" />
    </svg>
  );
}

/** 14×14 垃圾桶（檢視層的「移除」） */
export function IconTrash() {
  return (
    <svg {...ICON_BASE} width={14} height={14} class="shrink-0">
      <path d="M2.5 4.5h11" />
      <path d="M6 4.5V3a1 1 0 0 1 1-1h2a1 1 0 0 1 1 1v1.5" />
      <path d="M4 4.5l.7 8.5a1 1 0 0 0 1 .9h4.6a1 1 0 0 0 1-.9l.7-8.5" />
      <path d="M6.75 7.5v3.5M9.25 7.5v3.5" />
    </svg>
  );
}
