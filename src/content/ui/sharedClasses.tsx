// 抽屜（Drawer.tsx）與截圖列（ShotPanel.tsx）共用的 class 字串
// 副檔名刻意用 .tsx：預覽頁的 Tailwind（tailwind.pages.config.ts）只掃 content/ui 的 *.tsx，
// 放在 .ts 會讓預覽頁缺樣式

export const FOCUS_RING =
  'focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-blue-600 focus-visible:ring-offset-2';
export const SECONDARY_BUTTON = `inline-flex items-center gap-1.5 h-7 px-2.5 rounded border border-slate-300 bg-white text-slate-800 text-[13px] leading-[18px] font-medium hover:bg-slate-100 hover:text-slate-900 active:bg-slate-200 ${FOCUS_RING}`;
