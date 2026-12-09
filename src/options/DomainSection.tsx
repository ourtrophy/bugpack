// 設定頁區塊 [1]「Dashcam 網域」（screens.md S2、E1～E3、空狀態；flows.md F4）
// - 加入：使用者按鈕（手勢內）→ chrome.permissions.request → 允許才寫進設定
// - 狀態對帳：開頁、permissions.onAdded/onRemoved、onSettingsChanged 時重讀設定並檢查權限
// - 內建網域只能停用，沒有移除；自訂網域可移除，權限被收回時可重新授權
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'preact/hooks';
import { normalizeDomainInput } from '../core/matchPattern.ts';
import { getSettings, onSettingsChanged, updateSettings } from '../services/storage.ts';
import { t } from '../shared/i18n.ts';
import type { DashcamDomain } from '../types/index.ts';
import {
  FOCUS_RING,
  SAVED_FADE_MS,
  SAVED_VISIBLE_MS,
  SavedCheck,
  Toggle,
  WarnIcon,
} from './optionsUi.tsx';
import { LoadFailedNotice } from './settingsState.tsx';

// T045：共用小元件搬到 optionsUi.tsx；保留時間常數的 re-export，既有測試（optionsDomains）不必改
export { SAVED_FADE_MS, SAVED_VISIBLE_MS } from './optionsUi.tsx';

// ---------- 共用樣式（焦點環在 optionsUi.tsx） ----------

const ROW_BUTTON = `inline-flex items-center justify-center h-7 px-2.5 rounded border bg-white text-[13px] leading-[18px] font-medium whitespace-nowrap disabled:opacity-50 disabled:cursor-not-allowed focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-blue-600 focus-visible:ring-offset-1`;
const REGRANT_BUTTON = `${ROW_BUTTON} border-blue-300 text-blue-700 hover:bg-blue-50 hover:border-blue-400 active:bg-blue-100`;
const REMOVE_BUTTON = `${ROW_BUTTON} border-slate-300 text-red-700 hover:bg-red-50 hover:border-red-300 active:bg-red-100`;
// 網域｜啟用（開關＋狀態徽章）｜操作（重新授權／移除）；窄版由各列自己的 grid-cols 決定（R018 第 2、3 節）
const GRID_COLUMNS = 'sm:grid-cols-[minmax(0,1fr)_160px_172px]';

// ---------- 原創幾何 SVG（R003 第 4.5 節） ----------

function CheckboxCheck() {
  return (
    <svg
      width="12"
      height="12"
      viewBox="0 0 12 12"
      fill="none"
      stroke="currentColor"
      stroke-width="2"
      stroke-linecap="round"
      stroke-linejoin="round"
      aria-hidden="true"
    >
      <path d="M2.5 6.2l2.3 2.3L9.5 3.5" />
    </svg>
  );
}

function InfoIcon({ class: cls }: { class: string }) {
  return (
    <svg
      class={cls}
      width="16"
      height="16"
      viewBox="0 0 16 16"
      fill="none"
      stroke="currentColor"
      stroke-width="1.5"
      stroke-linecap="round"
      stroke-linejoin="round"
      aria-hidden="true"
    >
      <circle cx="8" cy="8" r="6" />
      <path d="M8 7.2v3.6M8 5.2h.01" />
    </svg>
  );
}

// ---------- 小元件 ----------

type RowStatus = 'enabled' | 'disabled' | 'revoked';

// 啟用列不顯示徽章（開關本身就表達了狀態，R005 #4），所以只有停用／權限失效兩種樣式
const STATUS_STYLE: Record<
  Exclude<RowStatus, 'enabled'>,
  { badge: string; dot: string; label: string }
> = {
  disabled: {
    badge: 'bg-slate-100 border-slate-200 text-slate-600',
    dot: 'bg-slate-400',
    label: 'optionsStatusDisabled',
  },
  revoked: {
    badge: 'bg-amber-50 border-amber-200 text-amber-900',
    dot: 'bg-amber-600',
    label: 'optionsStatusRevoked',
  },
};

/**
 * 狀態徽章。啟用時回傳隱藏的空節點：保留 testid 與 data-status 給測試與對帳，
 * 但不顯示文字、不佔寬度、不觸發 flex gap（R018 第 2.2 節）
 */
function StatusBadge({ status, class: cls = '' }: { status: RowStatus; class?: string }) {
  if (status === 'enabled') {
    return <span data-testid="options-domain-status" data-status="enabled" class="hidden" />;
  }
  const style = STATUS_STYLE[status];
  return (
    <span
      data-testid="options-domain-status"
      data-status={status}
      class={`${cls} inline-flex items-center gap-1.5 w-fit px-2 py-0.5 rounded-full border text-[13px] leading-[18px] font-medium whitespace-nowrap ${style.badge}`}
    >
      <span class={`w-1.5 h-1.5 rounded-full shrink-0 ${style.dot}`} aria-hidden="true" />
      {t(style.label)}
    </span>
  );
}

// ---------- 工具 ----------

/** pattern 的主機（給 E2 訊息用），例如 https://a.example.com/* → a.example.com */
function hostOfPattern(pattern: string): string {
  return /^[^:]+:\/\/([^/]+)/.exec(pattern)?.[1] ?? pattern;
}

// 網域清單的「讀 → 改 → 寫」整段序列化。
// storage 層的 updateSettings 只序列化它自己的合併寫入；這裡先 getSettings 再算新清單，
// 兩次變更若交錯（例如連續切開關），後者會拿到舊清單而蓋掉前者（lost update），
// 所以把每次 mutateDomains 接在同一條模組級 promise chain 上，前一次寫完才讀下一次。
let mutateChain: Promise<unknown> = Promise.resolve();

/** 讀最新設定，套用變更後寫回；同一頁內的呼叫依序執行，失敗會拋給呼叫端但不卡住後續 */
function mutateDomains(fn: (rows: DashcamDomain[]) => DashcamDomain[]): Promise<void> {
  const run = mutateChain.then(async () => {
    const current = await getSettings();
    await updateSettings({ dashcamDomains: fn(current.dashcamDomains) });
  });
  mutateChain = run.catch(() => undefined);
  return run;
}

interface DomainState {
  domains: DashcamDomain[];
  /** 自訂網域中權限已被收回（permissions.contains 為假）的 pattern */
  revoked: ReadonlySet<string>;
}

/** 對帳：讀設定，並逐一檢查自訂網域的權限（內建網域在 host_permissions，不會被收回） */
async function loadDomainState(): Promise<DomainState> {
  const settings = await getSettings();
  const revoked = new Set<string>();
  await Promise.all(
    settings.dashcamDomains
      .filter((d) => !d.builtin)
      .map(async (d) => {
        let granted = false;
        try {
          granted = await chrome.permissions.contains({ origins: [d.pattern] });
        } catch {
          granted = false;
        }
        if (!granted) revoked.add(d.pattern);
      }),
  );
  return { domains: settings.dashcamDomains, revoked };
}

type Feedback =
  | { kind: 'added' }
  | { kind: 'denied'; host: string }
  | { kind: 'saveFailed' }
  | null;

// ---------- 區塊 ----------

export interface DomainSectionProps {
  /** 網址參數 ?domain= 帶入的主機（Popup 狀態 C）；只預填，不自動請求權限 */
  initialDomain?: string | null;
}

export function DomainSection({ initialDomain = null }: DomainSectionProps) {
  const [state, setState] = useState<DomainState | null>(null);
  const [input, setInput] = useState(initialDomain ?? '');
  const [includeHttp, setIncludeHttp] = useState(false);
  const [prefilled, setPrefilled] = useState(initialDomain !== null);
  const [autoFocusRing, setAutoFocusRing] = useState(false);
  const [busy, setBusy] = useState(false);
  const [feedback, setFeedback] = useState<Feedback>(null);
  const [savedVisible, setSavedVisible] = useState(false);
  // 徽章文字是否在：淡出期間保留，淡出完才清（清掉是為了下次儲存時 aria-live 會再念一次）
  const [savedText, setSavedText] = useState(false);
  // 正在「重新授權」的 pattern（處理中停用該列按鈕，防連點）
  const [regranting, setRegranting] = useState<ReadonlySet<string>>(new Set());

  const sectionRef = useRef<HTMLElement>(null);
  const addButtonRef = useRef<HTMLButtonElement>(null);
  const savedTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const savedTextTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const loadSeq = useRef(0);
  const regrantingRef = useRef(new Set<string>());

  // 讀不到設定且畫面上還沒有任何網域狀態（state === null）時才為真；之後成功對帳就清掉
  const [loadFailed, setLoadFailed] = useState(false);
  const hasState = useRef(false);

  const refresh = useCallback(async () => {
    const seq = ++loadSeq.current;
    try {
      const next = await loadDomainState();
      // 只採用最新一次對帳的結果，避免慢的舊結果蓋掉新的
      if (seq === loadSeq.current) {
        hasState.current = true;
        setState(next);
        setLoadFailed(false);
      }
    } catch {
      // 讀取失敗：已有狀態就保留畫面、下一次事件再對帳；還沒有狀態才顯示讀取失敗框
      if (seq === loadSeq.current && !hasState.current) setLoadFailed(true);
    }
  }, []);

  const flashSaved = useCallback(() => {
    clearTimeout(savedTimer.current);
    clearTimeout(savedTextTimer.current);
    setSavedVisible(true);
    setSavedText(true);
    // 先只切 opacity 淡出，文字留到淡出結束才清
    savedTimer.current = setTimeout(() => setSavedVisible(false), SAVED_VISIBLE_MS);
    savedTextTimer.current = setTimeout(
      () => setSavedText(false),
      SAVED_VISIBLE_MS + SAVED_FADE_MS,
    );
  }, []);

  const clearSaveFailed = useCallback(() => {
    setFeedback((prev) => (prev?.kind === 'saveFailed' ? null : prev));
  }, []);

  // 開頁與權限／設定變動時對帳
  useEffect(() => {
    void refresh();
    const onPermissionChange = () => void refresh();
    chrome.permissions.onAdded.addListener(onPermissionChange);
    chrome.permissions.onRemoved.addListener(onPermissionChange);
    const offSettings = onSettingsChanged(() => void refresh());
    return () => {
      chrome.permissions.onAdded.removeListener(onPermissionChange);
      chrome.permissions.onRemoved.removeListener(onPermissionChange);
      offSettings();
      clearTimeout(savedTimer.current);
      clearTimeout(savedTextTimer.current);
    };
  }, [refresh]);

  // ?domain=：捲到本區塊、焦點放在「加入並授權」（不自動請求權限）
  useLayoutEffect(() => {
    if (initialDomain === null) return;
    const reduced = window.matchMedia?.('(prefers-reduced-motion: reduce)').matches ?? false;
    sectionRef.current?.scrollIntoView?.({ behavior: reduced ? 'auto' : 'smooth', block: 'start' });
    const button = addButtonRef.current;
    if (button && !button.disabled) {
      button.focus();
      setAutoFocusRing(true);
    }
  }, [initialDomain]);

  const normalized = normalizeDomainInput(input, { includeHttp });
  const inputError = !normalized.ok && normalized.reason !== 'empty' ? normalized.reason : null;
  // 只在讀取失敗時停用；載入中（state === null）不可停用，否則 ?domain= 開頁聚焦會失效
  const canAdd = normalized.ok && !busy && !loadFailed;

  const onInput = (value: string) => {
    setInput(value);
    setPrefilled(false);
    setFeedback(null);
  };

  const onAdd = () => {
    if (!normalized.ok || busy || loadFailed) return;
    const patterns = normalized.patterns;
    setPrefilled(false);
    setBusy(true);
    // 必須在使用者手勢內同步呼叫，前面不可以有 await
    let request: Promise<boolean>;
    try {
      request = chrome.permissions.request({ origins: patterns });
    } catch {
      request = Promise.resolve(false);
    }
    void (async () => {
      let granted = false;
      try {
        granted = await request;
      } catch {
        granted = false;
      }
      try {
        if (!granted) {
          // E2：清單不新增、輸入框保留
          setFeedback({ kind: 'denied', host: hostOfPattern(patterns[0] ?? input) });
          return;
        }
        await mutateDomains((rows) => {
          const next = rows.map((row) =>
            patterns.includes(row.pattern) ? { ...row, enabled: true } : row,
          );
          for (const pattern of patterns) {
            if (!next.some((row) => row.pattern === pattern)) {
              next.push({ pattern, enabled: true, builtin: false });
            }
          }
          return next;
        });
        setInput('');
        setFeedback({ kind: 'added' });
        flashSaved();
        await refresh();
      } catch {
        // 權限已允許、但寫入設定失敗：不是 Chrome 拒絕，顯示通用的儲存失敗
        setFeedback({ kind: 'saveFailed' });
      } finally {
        setBusy(false);
      }
    })();
  };

  const onToggleBuiltin = (pattern: string, enabled: boolean) => {
    void (async () => {
      try {
        await mutateDomains((rows) =>
          rows.map((row) => (row.pattern === pattern ? { ...row, enabled } : row)),
        );
        flashSaved();
        // 寫入成功：先前的「儲存失敗」已過時，收掉
        clearSaveFailed();
      } catch {
        setFeedback({ kind: 'saveFailed' });
      } finally {
        // refresh 內部已吞錯，不會變成 unhandled rejection
        await refresh();
      }
    })();
  };

  const onRemove = (pattern: string) => {
    void (async () => {
      try {
        // 必要權限（例如 e2e 版的 http://*.test/*）收不回會丟錯，仍照樣從清單移除
        await chrome.permissions.remove({ origins: [pattern] });
      } catch {
        // 忽略
      }
      try {
        await mutateDomains((rows) => rows.filter((row) => row.builtin || row.pattern !== pattern));
        flashSaved();
        clearSaveFailed();
      } catch {
        setFeedback({ kind: 'saveFailed' });
      } finally {
        await refresh();
      }
    })();
  };

  const onRegrant = (pattern: string) => {
    // 用 ref 擋：同一輪渲染內連點兩下時，state 還沒更新
    if (regrantingRef.current.has(pattern)) return;
    regrantingRef.current.add(pattern);
    setRegranting(new Set(regrantingRef.current));
    // 同 onAdd：手勢內同步呼叫
    let request: Promise<boolean>;
    try {
      request = chrome.permissions.request({ origins: [pattern] });
    } catch {
      request = Promise.resolve(false);
    }
    void (async () => {
      try {
        let granted = false;
        try {
          granted = await request;
        } catch {
          granted = false;
        }
        // 被拒：沿用 E2 訊息
        if (!granted) setFeedback({ kind: 'denied', host: hostOfPattern(pattern) });
        // 授權成功：先前的 E2 已過時，收掉
        else setFeedback((prev) => (prev?.kind === 'denied' ? null : prev));
        await refresh();
      } finally {
        // 不論中間發生什麼都要解鎖，否則該列按鈕會一直停用
        regrantingRef.current.delete(pattern);
        setRegranting(new Set(regrantingRef.current));
      }
    })();
  };

  const domains = state?.domains ?? [];
  const onlyBuiltin = state !== null && domains.every((d) => d.builtin);
  const errorId = 'options-domain-error';

  return (
    <section
      id="domains"
      ref={sectionRef}
      aria-labelledby="options-domains-title"
      class="bg-white border border-slate-200 rounded-lg p-4 sm:p-5 scroll-mt-6"
    >
      <div class="flex items-center justify-between gap-3 min-h-[24px]">
        <h2
          id="options-domains-title"
          class="text-[16px] leading-[24px] font-semibold text-slate-900"
        >
          {t('optionsDomainsTitle')}
        </h2>
        <span
          role="status"
          aria-live="polite"
          data-testid="options-saved"
          data-visible={savedVisible ? 'true' : 'false'}
          class={`inline-flex items-center gap-1 h-6 px-2 rounded bg-emerald-50 border border-emerald-200 text-[13px] leading-[18px] font-medium text-emerald-800 transition-opacity ${
            savedVisible
              ? 'opacity-100 duration-[120ms] ease-out'
              : 'opacity-0 pointer-events-none duration-[180ms] ease-in'
          }`}
        >
          <SavedCheck />
          {savedText ? t('optionsSaved') : ''}
        </span>
      </div>
      <p class="mt-1 text-[13px] leading-[20px] text-slate-600">{t('optionsDomainsDesc')}</p>
      {loadFailed && <LoadFailedNotice testId="options-domains-load-failed" onRetry={refresh} />}

      <div class="mt-4">
        {/* 預填值不合法（例如 ?domain=*.com）時不顯示引導條，只顯示 E1 */}
        {prefilled && initialDomain !== null && normalized.ok && (
          <div
            data-testid="options-prefill-note"
            class="mb-2.5 p-2.5 rounded-md border border-blue-200 bg-blue-50 flex items-start gap-2 text-[13px] leading-[18px] text-blue-900"
          >
            <InfoIcon class="shrink-0 mt-[1px] text-blue-700" />
            <span class="min-w-0 break-words">{t('optionsPrefilled', initialDomain)}</span>
          </div>
        )}

        {/* 寬版：輸入框＋按鈕同列，「也包含 http」與「將會授權」在輸入框正下方；
            窄版：輸入框 → http／將會授權 → 按鈕（R018 第 3.2 節） */}
        <div class="grid grid-cols-1 sm:grid-cols-[minmax(0,1fr)_auto] items-stretch sm:items-center gap-x-2 gap-y-2">
          <input
            type="text"
            disabled={loadFailed}
            data-testid="options-domain-input"
            aria-label={t('optionsDomainInputLabel')}
            aria-invalid={inputError ? 'true' : undefined}
            aria-describedby={inputError ? errorId : undefined}
            placeholder={t('optionsDomainPlaceholder')}
            spellcheck={false}
            autocomplete="off"
            value={input}
            onInput={(event) => onInput(event.currentTarget.value)}
            onKeyDown={(event) => {
              // 輸入法（注音等）選字時按的 Enter 只是確認候選字，不可觸發授權
              if (event.key === 'Enter' && !event.isComposing) onAdd();
            }}
            class={`sm:col-start-1 sm:row-start-1 w-full min-w-0 h-9 px-3 rounded-md border bp-font-mono text-[13px] leading-[20px] text-slate-900 placeholder:bp-font-sans placeholder:text-slate-500 focus:outline-none focus:ring-2 disabled:bg-slate-100 disabled:text-slate-500 disabled:cursor-not-allowed disabled:border-slate-300 disabled:hover:border-slate-300 ${
              inputError
                ? 'border-red-600 bg-white focus:border-red-600 focus:ring-red-600/20'
                : prefilled
                  ? 'border-blue-500 bg-blue-50/30 hover:border-slate-500 focus:border-blue-600 focus:ring-blue-600/20'
                  : 'border-slate-400 bg-white hover:border-slate-500 focus:border-blue-600 focus:ring-blue-600/20'
            }`}
          />

          {/* 輸入框正下方靠左（gap-y-2 = 8px）：也包含 http ＋ 將會授權 */}
          <div class="sm:col-span-2 sm:row-start-2 flex flex-col sm:flex-row sm:flex-wrap items-start sm:items-center gap-x-4 gap-y-1.5 min-w-0 min-h-[24px]">
            <label
              class={`group shrink-0 inline-flex items-center gap-2 min-h-[24px] select-none text-[13px] leading-[18px] text-slate-700 ${
                loadFailed ? 'opacity-50 cursor-not-allowed' : 'cursor-pointer'
              }`}
            >
              <span class="relative inline-flex items-center justify-center w-4 h-4">
                <input
                  type="checkbox"
                  data-testid="options-include-http"
                  disabled={loadFailed}
                  checked={includeHttp}
                  onChange={(event) => setIncludeHttp(event.currentTarget.checked)}
                  class="peer sr-only"
                />
                <span class="w-4 h-4 rounded-[4px] border border-slate-400 bg-white flex items-center justify-center text-white transition-colors duration-150 group-hover:border-slate-500 peer-checked:bg-blue-600 peer-checked:border-blue-600 peer-checked:group-hover:bg-blue-700 peer-focus-visible:ring-2 peer-focus-visible:ring-blue-600 peer-focus-visible:ring-offset-2 peer-disabled:bg-slate-100 peer-disabled:border-slate-300">
                  {includeHttp && <CheckboxCheck />}
                </span>
              </span>
              <span>{t('optionsIncludeHttp')}</span>
            </label>

            {/* 網址不換行；太長以 … 截斷，完整網址放 title（R007 #9） */}
            <div
              data-testid="options-will-grant"
              class={`${normalized.ok ? 'flex' : 'hidden'} ${
                normalized.ok && normalized.patterns.length === 1 ? 'flex-nowrap' : 'flex-wrap'
              } items-center gap-1.5 min-w-0 max-w-full sm:flex-1 text-[13px] leading-[18px] text-slate-600`}
            >
              {normalized.ok && (
                <>
                  <span class="shrink-0">{t('optionsWillGrant')}</span>
                  {normalized.patterns.map((pattern) => (
                    <code
                      key={pattern}
                      title={pattern}
                      class="inline-block min-w-0 max-w-full truncate px-1.5 py-0.5 rounded bg-slate-100 border border-slate-200 bp-font-mono text-[13px] leading-[18px] text-slate-800"
                    >
                      {pattern}
                    </code>
                  ))}
                </>
              )}
            </div>
          </div>

          {/* 寬版在輸入框右側；窄版在 http／將會授權正下方 */}
          <button
            type="button"
            ref={addButtonRef}
            data-testid="options-domain-add"
            disabled={!canAdd}
            onClick={onAdd}
            onBlur={() => setAutoFocusRing(false)}
            class={`sm:col-start-2 sm:row-start-1 shrink-0 h-9 px-4 rounded-md whitespace-nowrap inline-flex items-center justify-center text-[14px] leading-[20px] font-semibold bg-blue-600 text-white hover:bg-blue-700 active:bg-blue-800 disabled:bg-slate-200 disabled:text-slate-500 disabled:cursor-not-allowed ${FOCUS_RING} ${
              autoFocusRing ? 'ring-2 ring-blue-600 ring-offset-2' : ''
            }`}
          >
            {t('optionsAddAndGrant')}
          </button>
        </div>

        {inputError ? (
          <div
            id={errorId}
            role="alert"
            data-testid="options-domain-e1"
            data-reason={inputError}
            class="mt-2.5 p-2.5 rounded-md border border-red-200 bg-red-50 flex items-start gap-2"
          >
            <WarnIcon class="text-red-700 shrink-0 mt-[1px]" />
            <div class="min-w-0">
              <p class="text-[13px] leading-[18px] text-red-900">
                {t(inputError === 'tooBroad' ? 'optionsErrTooBroad' : 'optionsErrInvalid')}
              </p>
              <p class="mt-0.5 text-[13px] leading-[18px] text-red-800">{t('optionsErrExample')}</p>
            </div>
          </div>
        ) : feedback?.kind === 'denied' ? (
          <div
            role="alert"
            data-testid="options-domain-e2"
            class="mt-2.5 p-3 rounded-md border border-red-200 bg-red-50 flex items-start gap-2"
          >
            <WarnIcon class="text-red-700 shrink-0 mt-[2px]" />
            <div class="min-w-0">
              <p class="text-[14px] leading-[20px] font-semibold text-red-900 break-words">
                {t('optionsDeniedTitle', feedback.host)}
              </p>
              <p class="mt-1 text-[13px] leading-[18px] text-red-800">{t('optionsDeniedHint')}</p>
            </div>
          </div>
        ) : feedback?.kind === 'saveFailed' ? (
          <div
            role="alert"
            data-testid="options-domain-save-failed"
            class="mt-2.5 p-2.5 rounded-md border border-red-200 bg-red-50 flex items-start gap-2"
          >
            <WarnIcon class="text-red-700 shrink-0 mt-[1px]" />
            <p class="min-w-0 text-[13px] leading-[18px] text-red-900">{t('optionsSaveFailed')}</p>
          </div>
        ) : feedback?.kind === 'added' ? (
          <div
            role="status"
            data-testid="options-domain-added"
            class="mt-2.5 p-2.5 rounded-md border border-emerald-200 bg-emerald-50 flex items-start gap-2 text-[13px] leading-[18px] text-emerald-900"
          >
            <InfoIcon class="text-emerald-700 shrink-0 mt-[1px]" />
            <span>{t('optionsAddedReload')}</span>
          </div>
        ) : null}

        {/* 讀取失敗時不畫只有表頭的空殼表格（R018 第 1.4 節） */}
        {!loadFailed && (
          <div class="mt-5 rounded-md border border-slate-200 bg-white overflow-hidden">
            {/* 表頭：網域｜啟用｜（操作欄無可見標題，只給螢幕閱讀器） */}
            <div
              class={`hidden sm:grid ${GRID_COLUMNS} sm:items-center gap-x-3 px-3.5 py-2 bg-slate-50 border-b border-slate-200 text-[13px] leading-[18px] font-semibold text-slate-600`}
            >
              <span>{t('optionsColDomain')}</span>
              <span>{t('optionsColStatus')}</span>
              <span class="sr-only">{t('optionsColActions')}</span>
            </div>
            <ul data-testid="options-domain-list">
              {domains.map((row) => {
                const revoked = !row.builtin && (state?.revoked.has(row.pattern) ?? false);
                const status: RowStatus = revoked
                  ? 'revoked'
                  : row.enabled
                    ? 'enabled'
                    : 'disabled';
                const rowBusy = regranting.has(row.pattern);
                // 窄版：兩欄（網域｜開關或移除），徽章與權限失效的按鈕各自往下排；
                // 寬版：三欄，第 2 欄容器在窄版用 contents 展開，不重複渲染節點（R018 第 3.1 節）
                return (
                  <li
                    key={row.pattern}
                    data-testid="options-domain-row"
                    data-pattern={row.pattern}
                    data-builtin={row.builtin ? 'true' : 'false'}
                    class={`grid grid-cols-[minmax(0,1fr)_auto] ${GRID_COLUMNS} items-center gap-x-3 gap-y-2 px-3.5 py-3 min-h-[48px] border-b border-slate-200 last:border-b-0 ${
                      revoked ? 'bg-amber-50/40' : ''
                    }`}
                  >
                    <div
                      class={`${
                        revoked ? 'col-span-2 sm:col-span-1' : 'col-start-1 row-start-1'
                      } sm:col-start-1 sm:row-start-1 min-w-0 flex items-center gap-1.5`}
                    >
                      <span
                        title={row.pattern}
                        class="min-w-0 truncate sm:whitespace-normal sm:break-all bp-font-mono text-[13px] leading-[20px] font-medium text-slate-900"
                      >
                        {row.pattern}
                      </span>
                      {row.builtin && (
                        <span class="shrink-0 px-1.5 py-0.5 rounded bg-slate-100 text-[13px] leading-[18px] font-normal text-slate-600">
                          {t('optionsBuiltinTag')}
                        </span>
                      )}
                    </div>
                    <div class="contents sm:flex sm:items-center sm:gap-2 sm:col-start-2 sm:row-start-1">
                      {row.builtin && (
                        <span class="col-start-2 row-start-1 justify-self-end sm:col-auto sm:row-auto sm:justify-self-auto inline-flex shrink-0">
                          <Toggle
                            checked={row.enabled}
                            label={t('optionsToggleLabel', row.pattern)}
                            onChange={(next) => onToggleBuiltin(row.pattern, next)}
                          />
                        </span>
                      )}
                      <StatusBadge
                        status={status}
                        class="col-span-2 row-start-2 justify-self-start sm:col-auto sm:row-auto sm:justify-self-auto"
                      />
                    </div>
                    {/* 第 3 欄只有自訂列渲染：內建列若放空 div，窄版會多開一行 gap */}
                    {!row.builtin && (
                      <div
                        class={`${
                          revoked
                            ? 'col-span-2 row-start-3 justify-start'
                            : 'col-start-2 row-start-1 justify-self-end'
                        } sm:col-span-1 sm:col-start-3 sm:row-start-1 sm:justify-self-auto flex flex-wrap items-center sm:justify-end gap-2`}
                      >
                        {revoked && (
                          <button
                            type="button"
                            data-testid="options-domain-regrant"
                            aria-label={t('optionsRegrantLabel', row.pattern)}
                            disabled={rowBusy}
                            onClick={() => onRegrant(row.pattern)}
                            class={REGRANT_BUTTON}
                          >
                            {t('optionsRegrant')}
                          </button>
                        )}
                        <button
                          type="button"
                          data-testid="options-domain-remove"
                          aria-label={t('optionsRemoveLabel', row.pattern)}
                          disabled={rowBusy}
                          onClick={() => onRemove(row.pattern)}
                          class={REMOVE_BUTTON}
                        >
                          {t('optionsRemove')}
                        </button>
                      </div>
                    )}
                  </li>
                );
              })}
            </ul>
            {onlyBuiltin && (
              <p
                data-testid="options-domain-empty"
                class="px-3.5 py-3 bg-slate-50 border-t border-slate-200 text-[13px] leading-[18px] text-slate-600"
              >
                {t('optionsEmpty')}
              </p>
            )}
          </div>
        )}
      </div>
    </section>
  );
}
