// T014 各區塊共用：讀設定＋即時儲存＋「已儲存」徽章＋儲存失敗紅框
// 樣式全部沿用網域區塊（R003／R006 第 1.2 節），不另創；共用小元件在 optionsUi.tsx
// 規則（architecture 第 16 節）：本檔不得匯入任何 *Section.tsx
import type { ComponentChildren } from 'preact';
import { useCallback, useEffect, useRef, useState } from 'preact/hooks';
import { getSettings, onSettingsChanged, updateSettings } from '../services/storage.ts';
import { t } from '../shared/i18n.ts';
import type { UserSettings } from '../types/index.ts';
import { SAVED_FADE_MS, SAVED_VISIBLE_MS, SavedCheck, WarnIcon } from './optionsUi.tsx';

export { FOCUS_RING } from './optionsUi.tsx';
export const SECTION_CLASS = 'bg-white border border-slate-200 rounded-lg p-4 sm:p-5 scroll-mt-6';
export const SECTION_TITLE_CLASS = 'text-[16px] leading-[24px] font-semibold text-slate-900';
export const SECTION_DESC_CLASS = 'mt-1 text-[13px] leading-[20px] text-slate-600';
export const ITEM_LABEL_CLASS = 'text-[14px] leading-[20px] font-medium text-slate-900';

export type SettingsPatch = Partial<Omit<UserSettings, 'schemaVersion' | 'dashcamDomains'>>;

export interface OptionsSettingsState {
  /** null：還在讀取 */
  settings: UserSettings | null;
  /**
   * 只寫入 patch 裡的欄位（updateSettings 會與 storage 最新值合併）。
   * savedLabel：寫入成功時徽章要顯示的文字（T045「已儲存 · N 項」）；省略＝「已儲存」
   */
  save(patch: SettingsPatch, savedLabel?: string): Promise<void>;
  savedVisible: boolean;
  savedText: boolean;
  /** 最近一次成功寫入指定的徽章文字；undefined＝「已儲存」。只在下次寫入成功時才換，淡出期間不變 */
  savedLabel: string | undefined;
  saveFailed: boolean;
  /** 畫面上還沒有任何設定時讀取失敗（已有設定時讀取失敗不算，保留畫面） */
  loadFailed: boolean;
  /** 重新讀取設定（讀取失敗框的「重試」） */
  retry(): Promise<void>;
}

/**
 * 讀設定並監聽變更；save 先樂觀更新畫面，再以 updateSettings 只寫入變更的欄位。
 * 寫入成功：閃「已儲存」約 1 秒並收掉先前的儲存失敗；失敗：顯示紅框並重讀設定還原畫面。
 * 讀取失敗：只有畫面上還沒有設定時才標記 loadFailed；之後成功讀到（含 onSettingsChanged）就清掉。
 */
export function useOptionsSettings(): OptionsSettingsState {
  const [settings, setSettings] = useState<UserSettings | null>(null);
  const [savedVisible, setSavedVisible] = useState(false);
  const [savedText, setSavedText] = useState(false);
  const [savedLabel, setSavedLabel] = useState<string | undefined>(undefined);
  const [saveFailed, setSaveFailed] = useState(false);
  const [loadFailed, setLoadFailed] = useState(false);
  const savedTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const savedTextTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  // 每次本地變更或收到 onSettingsChanged 都加一；較早發出的讀取結果不可蓋掉較新的狀態
  const seq = useRef(0);
  // 畫面上是否已有設定（讀取失敗時判斷要不要提示；用 ref 避免 reload 依賴 settings）
  const hasSettings = useRef(false);

  const reload = useCallback(async () => {
    const mySeq = ++seq.current;
    try {
      const next = await getSettings();
      if (mySeq === seq.current) {
        hasSettings.current = true;
        setSettings(next);
        setLoadFailed(false);
      }
    } catch {
      // 讀取失敗：已有設定就保留畫面、不提示；還沒有設定才顯示讀取失敗框
      if (mySeq === seq.current && !hasSettings.current) setLoadFailed(true);
    }
  }, []);

  useEffect(() => {
    void reload();
    const off = onSettingsChanged((next) => {
      seq.current += 1;
      hasSettings.current = true;
      setSettings(next);
      setLoadFailed(false);
    });
    return () => {
      off();
      clearTimeout(savedTimer.current);
      clearTimeout(savedTextTimer.current);
    };
  }, [reload]);

  const flashSaved = useCallback((label: string | undefined) => {
    clearTimeout(savedTimer.current);
    clearTimeout(savedTextTimer.current);
    // 和 visible 同一批更新，徽章不會先閃舊文字
    setSavedLabel(label);
    setSavedVisible(true);
    setSavedText(true);
    savedTimer.current = setTimeout(() => setSavedVisible(false), SAVED_VISIBLE_MS);
    savedTextTimer.current = setTimeout(
      () => setSavedText(false),
      SAVED_VISIBLE_MS + SAVED_FADE_MS,
    );
  }, []);

  const save = useCallback(
    async (patch: SettingsPatch, label?: string) => {
      seq.current += 1;
      setSettings((prev) => (prev ? { ...prev, ...patch } : prev));
      try {
        await updateSettings(patch);
        setSaveFailed(false);
        flashSaved(label);
      } catch {
        setSaveFailed(true);
        await reload();
      }
    },
    [flashSaved, reload],
  );

  return {
    settings,
    save,
    savedVisible,
    savedText,
    savedLabel,
    saveFailed,
    loadFailed,
    retry: reload,
  };
}

/** 區塊標題列：左 <h2>，右「已儲存」徽章（只有遮蔽、輸出兩區有；label 有給就顯示 label） */
export function SectionHeader({
  titleId,
  title,
  saved,
}: {
  titleId: string;
  title: string;
  saved?: { visible: boolean; text: boolean; testId: string; label?: string };
}) {
  return (
    <div class="flex items-center justify-between gap-3 min-h-[24px]">
      <h2 id={titleId} class={SECTION_TITLE_CLASS}>
        {title}
      </h2>
      {saved && (
        <span
          role="status"
          aria-live="polite"
          data-testid={saved.testId}
          data-visible={saved.visible ? 'true' : 'false'}
          class={`inline-flex items-center gap-1 h-6 px-2 rounded bg-emerald-50 border border-emerald-200 text-[13px] leading-[18px] font-medium text-emerald-800 whitespace-nowrap shrink-0 transition-opacity ${
            saved.visible
              ? 'opacity-100 duration-[120ms] ease-out'
              : 'opacity-0 pointer-events-none duration-[180ms] ease-in'
          }`}
        >
          <SavedCheck />
          {saved.text ? (saved.label ?? t('optionsSaved')) : ''}
        </span>
      )}
    </div>
  );
}

/** 寫入失敗紅框（卡片底，role=alert；下次寫入成功即消失） */
export function SaveFailedNotice({ testId }: { testId: string }) {
  return (
    <div
      role="alert"
      data-testid={testId}
      class="mt-3 p-2.5 rounded-md border border-red-200 bg-red-50 flex items-start gap-2"
    >
      <WarnIcon class="text-red-700 shrink-0 mt-[1px]" />
      <p class="min-w-0 text-[13px] leading-[18px] text-red-900">{t('optionsSaveFailed')}</p>
    </div>
  );
}

/**
 * 讀取失敗紅框（卡片標題／說明正下方，role=alert；R018 第 1 節）
 * 外框、圖示、字色沿用 SaveFailedNotice；「重試」是白底灰框次要按鈕，處理中只停用＋aria-busy
 */
export function LoadFailedNotice({
  testId,
  onRetry,
}: {
  testId: string;
  onRetry: () => Promise<void>;
}) {
  const [retrying, setRetrying] = useState(false);
  // 用 ref 擋連點：同一輪渲染內連點兩下時，state 還沒更新
  const retryingRef = useRef(false);
  const mounted = useRef(true);
  useEffect(
    () => () => {
      mounted.current = false;
    },
    [],
  );

  const handleRetry = () => {
    if (retryingRef.current) return;
    retryingRef.current = true;
    setRetrying(true);
    void (async () => {
      try {
        await onRetry();
      } catch {
        // onRetry 內部已處理錯誤；這裡只確保會解鎖
      } finally {
        retryingRef.current = false;
        // 重試成功時框會被卸載，卸載後不再 setState
        if (mounted.current) setRetrying(false);
      }
    })();
  };

  return (
    <div
      role="alert"
      data-testid={testId}
      class="mt-3 p-2.5 rounded-md border border-red-200 bg-red-50 flex flex-col items-start sm:flex-row sm:items-center sm:justify-between gap-2.5 sm:gap-3"
    >
      <div class="flex items-start gap-2 min-w-0 flex-1">
        <WarnIcon class="text-red-700 shrink-0 mt-[1px]" />
        <p class="min-w-0 text-[13px] leading-[18px] text-red-900">{t('optionsLoadFailed')}</p>
      </div>
      <button
        type="button"
        data-testid={`${testId}-retry`}
        disabled={retrying}
        aria-busy={retrying ? 'true' : undefined}
        onClick={handleRetry}
        class="ml-6 sm:ml-0 shrink-0 inline-flex items-center justify-center h-7 px-2.5 rounded border border-slate-300 bg-white text-[13px] leading-[18px] font-medium text-slate-800 whitespace-nowrap transition-colors duration-150 enabled:hover:bg-slate-100 enabled:active:bg-slate-200 disabled:opacity-50 disabled:cursor-not-allowed focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-blue-600 focus-visible:ring-offset-1"
      >
        {t('optionsRetry')}
      </button>
    </div>
  );
}

/** 14×14 原創外開連結圖示（R006 第 5.2 節） */
export function ExternalIcon({ class: cls = '' }: { class?: string }) {
  return (
    <svg
      class={cls}
      width="14"
      height="14"
      viewBox="0 0 16 16"
      fill="none"
      stroke="currentColor"
      stroke-width="1.5"
      stroke-linecap="round"
      stroke-linejoin="round"
      aria-hidden="true"
    >
      <path d="M6.5 3.5H4a1.5 1.5 0 0 0-1.5 1.5v7A1.5 1.5 0 0 0 4 13.5h7a1.5 1.5 0 0 0 1.5-1.5V9.5" />
      <path d="M9.5 2.5h4v4M13.5 2.5L7.5 8.5" />
    </svg>
  );
}

/** 區塊外框 */
export function SectionCard({
  id,
  titleId,
  children,
}: {
  id: string;
  titleId: string;
  children: ComponentChildren;
}) {
  return (
    <section id={id} aria-labelledby={titleId} class={SECTION_CLASS}>
      {children}
    </section>
  );
}
