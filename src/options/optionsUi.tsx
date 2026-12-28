// 設定頁共用的小元件與常數（T045 從 DomainSection.tsx 逐字搬出，解 settingsState ↔ DomainSection 循環匯入）
// 規則（architecture 第 16 節）：本檔不得匯入任何 *Section.tsx，也不匯入 settingsState.tsx
// 樣式依據 R003 第 4.5 節（原創幾何 SVG）與 R006；搬移時不改 class、props、行為
import type { Ref } from 'preact';

/** 焦點環（同抽屜）；settingsState.tsx 與 DomainSection.tsx 也用這一份 */
export const FOCUS_RING =
  'focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-blue-600 focus-visible:ring-offset-2';

/** 「已儲存」顯示多久（毫秒） */
export const SAVED_VISIBLE_MS = 1000;
/** 「已儲存」淡出時間（毫秒，同徽章的 duration-[180ms]）；淡出完才清掉文字，寬度不跳 */
export const SAVED_FADE_MS = 180;

export function SavedCheck() {
  return (
    <svg
      width="14"
      height="14"
      viewBox="0 0 16 16"
      fill="none"
      stroke="currentColor"
      stroke-width="1.75"
      stroke-linecap="round"
      stroke-linejoin="round"
      aria-hidden="true"
    >
      <path d="M3.5 8.5l3 3 6-6.5" />
    </svg>
  );
}

export function WarnIcon({ class: cls, size = 16 }: { class: string; size?: number }) {
  return (
    <svg
      class={cls}
      width={size}
      height={size}
      viewBox="0 0 16 16"
      fill="none"
      stroke="currentColor"
      stroke-width="1.5"
      stroke-linecap="round"
      stroke-linejoin="round"
      aria-hidden="true"
    >
      <path d="M8 2.5L1.8 13.5h12.4L8 2.5z" />
      <path d="M8 6.5v3.5M8 11.8h.01" />
    </svg>
  );
}

/**
 * 開關（網域表格、遮蔽區的 redactPii、輸出區的截圖共用）：給 label 用 aria-label，給 labelledBy 用 aria-labelledby
 * T081：describedBy（說明文字 id）、buttonRef（要移焦點時用）都是選用
 */
export function Toggle({
  checked,
  label,
  labelledBy,
  describedBy,
  buttonRef,
  testId = 'options-domain-toggle',
  onChange,
}: {
  checked: boolean;
  label?: string;
  labelledBy?: string;
  describedBy?: string;
  buttonRef?: Ref<HTMLButtonElement>;
  testId?: string;
  onChange: (next: boolean) => void;
}) {
  return (
    <button
      ref={buttonRef}
      type="button"
      role="switch"
      aria-checked={checked}
      aria-label={label}
      aria-labelledby={labelledBy}
      aria-describedby={describedBy}
      data-testid={testId}
      onClick={() => onChange(!checked)}
      class={`relative inline-flex items-center shrink-0 w-9 h-5 rounded-full border transition-colors duration-150 cursor-pointer disabled:opacity-50 disabled:cursor-not-allowed ${FOCUS_RING} ${
        checked
          ? 'bg-blue-600 border-transparent hover:bg-blue-700'
          : 'bg-slate-300 border-slate-400 hover:bg-slate-400'
      }`}
    >
      <span
        class={`pointer-events-none inline-block w-4 h-4 rounded-full bg-white shadow-sm transition-transform duration-150 ${
          checked ? 'translate-x-[17px]' : 'translate-x-[1px]'
        }`}
      />
    </button>
  );
}
