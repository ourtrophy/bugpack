// 設定頁區塊 [2]「快捷鍵」（screens.md S2；architecture 陷阱 18）
// - chrome.commands.getAll() 顯示兩個指令的實際按鍵；空字串＝沒指派（多半是和其他程式衝突）
// - chrome://extensions/shortcuts 不能用 <a href> 開，改用 chrome.tabs.create；旁邊提供「複製網址」
// - 使用者去改完回來（visibilitychange 變 visible）時重新讀取
// 鍵帽切字與樣式沿用歡迎頁（WelcomePage.tsx），美術依據 R006 第 2 節
// T043：改成和網域表格同家族（單一外框、列間分隔線、底列中性灰底），美術依據 R020 第 1 節
import { Fragment } from 'preact';
import { useCallback, useEffect, useRef, useState } from 'preact/hooks';
import { copyText, type CopyResult } from '../content/ui/clipboard.ts';
import { t } from '../shared/i18n.ts';
import {
  CAPTURE_COMMAND,
  COPIED_MS,
  MANUAL_REC_COMMAND,
  SHORTCUTS_URL,
  loadShortcuts,
  splitShortcut,
  type ShortcutMap,
} from '../shared/shortcuts.ts';
import { SavedCheck, WarnIcon } from './optionsUi.tsx';
import { SectionCard, SectionHeader } from './settingsState.tsx';

export interface ShortcutDeps {
  loadShortcuts(): Promise<ShortcutMap>;
  openShortcutsPage(): void;
  copy(text: string): Promise<CopyResult>;
}

export const defaultShortcutDeps: ShortcutDeps = {
  loadShortcuts,
  openShortcutsPage: () => {
    try {
      void chrome.tabs.create({ url: SHORTCUTS_URL }).catch(() => {});
    } catch {
      // 不在擴充功能環境：忽略
    }
  },
  copy: copyText,
};

const ROWS = [
  { command: CAPTURE_COMMAND, label: 'optionsShortcutCapture' },
  { command: MANUAL_REC_COMMAND, label: 'optionsShortcutManual' },
] as const;

export function ShortcutSection({ deps = defaultShortcutDeps }: { deps?: ShortcutDeps }) {
  const [shortcuts, setShortcuts] = useState<ShortcutMap>(null);
  const [copied, setCopied] = useState(false);
  const copiedTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const loadSeq = useRef(0);

  const refresh = useCallback(async () => {
    const seq = ++loadSeq.current;
    const next = await deps.loadShortcuts();
    // 讀取失敗（null）時保留上一次成功的結果
    if (seq === loadSeq.current && next !== null) setShortcuts(next);
  }, [deps]);

  useEffect(() => {
    void refresh();
    const onVisibility = () => {
      if (document.visibilityState === 'visible') void refresh();
    };
    document.addEventListener('visibilitychange', onVisibility);
    return () => {
      document.removeEventListener('visibilitychange', onVisibility);
      clearTimeout(copiedTimer.current);
    };
  }, [refresh]);

  const onCopy = async () => {
    const result = await deps.copy(SHORTCUTS_URL);
    if (result !== 'ok') return;
    setCopied(true);
    clearTimeout(copiedTimer.current);
    copiedTimer.current = setTimeout(() => setCopied(false), COPIED_MS);
  };

  // 讀取中（null）不判定為未設定，避免誤導
  const anyUnset = shortcuts !== null && ROWS.some((row) => !shortcuts[row.command]);

  return (
    <SectionCard id="shortcuts" titleId="options-shortcuts-title">
      <SectionHeader titleId="options-shortcuts-title" title={t('optionsShortcutsTitle')} />

      <div class="mt-4 rounded-md border border-slate-200 bg-white overflow-hidden">
        <ul>
          {ROWS.map((row) => {
            const shortcut = shortcuts === null ? null : (shortcuts[row.command] ?? '');
            const unset = shortcut === '';
            return (
              <li
                key={row.command}
                data-testid={`options-shortcut-${row.command}`}
                data-state={shortcut === null ? 'loading' : unset ? 'unset' : 'set'}
                class={`flex flex-col items-start sm:flex-row sm:items-center sm:justify-between gap-x-4 gap-y-2 px-3.5 py-3 min-h-[48px] border-b border-slate-200 last:border-b-0 ${
                  unset ? 'bg-amber-50/40' : ''
                }`}
              >
                <span class="text-[13px] leading-[20px] font-medium text-slate-900">
                  {t(row.label)}
                </span>
                {shortcut !== null &&
                  (unset ? (
                    <span
                      data-testid="options-shortcut-unset"
                      class="inline-flex items-center gap-1.5 px-2.5 py-0.5 rounded-full border border-amber-200 bg-amber-50 text-amber-900 text-[13px] leading-[18px] font-medium whitespace-nowrap shrink-0"
                    >
                      <WarnIcon size={14} class="text-amber-700 shrink-0" />
                      <span>{t('optionsShortcutUnset')}</span>
                    </span>
                  ) : (
                    <ShortcutKeys shortcut={shortcut} />
                  ))}
              </li>
            );
          })}
        </ul>

        {/* 表格底列：固定中性灰底；有未設定時上方加原因句、主按鈕升藍色 */}
        <div
          data-testid="options-shortcut-change"
          class="px-3.5 py-3 bg-slate-50 border-t border-slate-200 space-y-2.5"
        >
          {anyUnset && (
            <p
              data-testid="options-shortcut-unset-reason"
              class="text-[13px] leading-[18px] text-slate-700"
            >
              {t('optionsShortcutUnsetReason')}
            </p>
          )}
          <div class="flex flex-wrap items-center gap-x-3 gap-y-2">
            <button
              type="button"
              data-testid="options-open-shortcuts"
              onClick={() => deps.openShortcutsPage()}
              class={`inline-flex items-center justify-center h-8 px-3 rounded-md border text-[13px] leading-[18px] font-medium whitespace-nowrap transition-colors duration-150 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-blue-600 focus-visible:ring-offset-2 ${
                anyUnset
                  ? 'border-transparent bg-blue-600 text-white hover:bg-blue-700 active:bg-blue-800'
                  : 'border-slate-300 bg-white text-slate-800 hover:bg-slate-100 active:bg-slate-200'
              }`}
            >
              {t('optionsOpenShortcuts')}
            </button>

            <button
              type="button"
              data-testid="options-copy-url"
              data-copied={copied ? 'true' : 'false'}
              title={SHORTCUTS_URL}
              onClick={() => void onCopy()}
              class={`group inline-flex items-center gap-1.5 min-h-[28px] px-1 rounded text-[13px] leading-[18px] whitespace-nowrap transition-colors duration-150 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-blue-600 focus-visible:ring-offset-1 ${
                copied ? 'text-emerald-700 font-medium' : 'text-slate-600 hover:text-slate-900 font-normal'
              }`}
            >
              {copied ? <SavedCheck /> : <CopyIcon />}
              <span
                aria-live="polite"
                class={
                  copied
                    ? ''
                    : 'underline decoration-slate-300 group-hover:decoration-slate-500 underline-offset-2'
                }
              >
                {copied ? t('optionsCopied') : t('optionsCopyUrl')}
              </span>
            </button>
          </div>
        </div>
      </div>
    </SectionCard>
  );
}

function ShortcutKeys({ shortcut }: { shortcut: string }) {
  const keys = splitShortcut(shortcut);
  return (
    <span
      data-testid="options-shortcut-keys"
      class="inline-flex flex-wrap items-center gap-1 shrink-0"
      aria-label={shortcut}
    >
      {keys.map((key, i) => (
        <Fragment key={i}>
          {i > 0 && (
            <span aria-hidden="true" class="text-[13px] leading-[18px] text-slate-400 select-none">
              +
            </span>
          )}
          <kbd class="inline-flex items-center justify-center min-w-[26px] h-[26px] px-2 rounded border border-slate-300 bg-white text-slate-800 bp-font-mono text-[13px] leading-[18px] font-medium shadow-[0_1px_0_0_#CBD5E1]">
            {key}
          </kbd>
        </Fragment>
      ))}
    </span>
  );
}

/** 14×14 原創複製圖示（同歡迎頁） */
function CopyIcon() {
  return (
    <svg
      width="14"
      height="14"
      viewBox="0 0 16 16"
      fill="none"
      stroke="currentColor"
      stroke-width="1.5"
      stroke-linejoin="round"
      aria-hidden="true"
    >
      <rect x="5.5" y="5.5" width="8" height="8" rx="1.5" />
      <path d="M10.5 5.5V3.5a1 1 0 0 0-1-1h-6a1 1 0 0 0-1 1v6a1 1 0 0 0 1 1h2" />
    </svg>
  );
}
