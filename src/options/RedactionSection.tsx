// 設定頁區塊 [3]「自動遮蔽」（screens.md S2；美術依據 R006 第 3 節）
// - 金鑰／Token／密碼／Header 一律遮蔽：只有說明，不放假的停用開關
// - redactPii 開關；自訂黑名單一行一個，失焦或停止輸入 500ms 後儲存（trim、去空行、去重）
// - 規則原始碼連結：links.ts 的 RULES_SOURCE_URL 為空時整段不顯示
// - T043：說明第二行寫比對規則；失焦後列出太短（遮蔽時會被忽略）的項目，美術依據 R020 第 2 節
import { useEffect, useRef, useState } from 'preact/hooks';
import { CUSTOM_MIN_LENGTH } from '../core/redactionRules.ts';
import { t } from '../shared/i18n.ts';
import { RULES_SOURCE_URL } from '../shared/links.ts';
import { Toggle } from './optionsUi.tsx';
import {
  ExternalIcon,
  ITEM_LABEL_CLASS,
  LoadFailedNotice,
  SaveFailedNotice,
  SectionCard,
  SectionHeader,
  useOptionsSettings,
} from './settingsState.tsx';

/** 停止輸入多久後自動儲存黑名單（毫秒） */
export const BLACKLIST_DEBOUNCE_MS = 500;

/** textarea 內容 → 黑名單：一行一個，trim、去空行、去重（保留第一次出現的順序） */
export function parseBlacklist(text: string): string[] {
  const result: string[] = [];
  for (const line of text.split(/\r?\n/)) {
    const value = line.trim();
    if (value.length > 0 && !result.includes(value)) result.push(value);
  }
  return result;
}

/** 黑名單中短於 CUSTOM_MIN_LENGTH、遮蔽時會被忽略的項目（照存，只做提示） */
export function shortBlacklistItems(items: readonly string[]): string[] {
  return items.filter((item) => item.length < CUSTOM_MIN_LENGTH);
}

/** 略過項目的連接符號：中文用「、」，其他語系用「, 」 */
function listSeparator(): string {
  return t('optionsHtmlLang').toLowerCase().startsWith('zh') ? '、' : ', ';
}

function InfoIcon() {
  return (
    <svg
      class="text-slate-500 shrink-0 mt-[2px]"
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
      <circle cx="8" cy="8" r="6" />
      <path d="M8 7.2v3.6M8 5.2h.01" />
    </svg>
  );
}

/** 黑名單存好後徽章的文字（T045、R007 #3c）：0 項回 undefined（維持「已儲存」） */
function blacklistSavedLabel(count: number): string | undefined {
  if (count === 0) return undefined;
  if (count === 1) return t('optionsSavedOneItem');
  return t('optionsSavedItems', String(count));
}

function sameList(a: readonly string[], b: readonly string[]): boolean {
  return a.length === b.length && a.every((value, i) => value === b[i]);
}

function LockIcon() {
  return (
    <svg
      class="text-slate-600 shrink-0 mt-[2px]"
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
      <rect x="3.5" y="7.5" width="9" height="6.5" rx="1.5" />
      <path d="M5.5 7.5V5.25a2.5 2.5 0 0 1 5 0V7.5" />
    </svg>
  );
}

export function RedactionSection({
  rulesSourceUrl = RULES_SOURCE_URL,
}: {
  /** 測試用；預設讀 links.ts */
  rulesSourceUrl?: string;
}) {
  const { settings, save, savedVisible, savedText, savedLabel, saveFailed, loadFailed, retry } =
    useOptionsSettings();
  const [text, setText] = useState('');
  // 失焦時算出的太短項目；下次失焦、或已顯示時別處改了黑名單（T045）才重算
  const [skipped, setSkipped] = useState<string[]>([]);
  const debounce = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  // 使用者正在編輯（有焦點或有尚未儲存的輸入）時，不拿 storage 的值蓋掉 textarea
  const editing = useRef(false);
  const dirty = useRef(false);
  const latest = useRef<string[]>([]);

  const stored = settings?.customBlacklist ?? null;
  latest.current = stored ?? [];

  useEffect(() => {
    if (stored === null || editing.current || dirty.current) return;
    setText(stored.join('\n'));
    // T045：已顯示略過提示時依新值重算（沒短項目就消失）；沒顯示就維持不顯示（失焦才提示）
    setSkipped((prev) => (prev.length > 0 ? shortBlacklistItems(stored) : prev));
  }, [stored]);

  useEffect(() => () => clearTimeout(debounce.current), []);

  // 從抽屜「發現沒遮到的？」帶 #redaction 進來（T018、R007）：焦點落在黑名單輸入框。
  // 設定載入前 textarea 是 disabled、focus 會靜默失敗，所以等 stored 載入後才做，而且只做一次
  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const hashFocused = useRef(false);
  useEffect(() => {
    if (stored === null || hashFocused.current) return;
    hashFocused.current = true;
    if (typeof location === 'undefined' || location.hash !== '#redaction') return;
    const el = textareaRef.current;
    if (!el) return;
    el.focus({ preventScroll: true });
    const reduced =
      typeof matchMedia === 'function' && matchMedia('(prefers-reduced-motion: reduce)').matches;
    el.scrollIntoView?.({ block: 'center', behavior: reduced ? 'instant' : 'smooth' });
  }, [stored]);

  const commit = (value: string) => {
    clearTimeout(debounce.current);
    // 設定還沒載入：不知道原本的黑名單，不可寫入（否則可能把既有黑名單清空）
    if (stored === null) return;
    dirty.current = false;
    const next = parseBlacklist(value);
    if (sameList(next, latest.current)) return;
    void save({ customBlacklist: next }, blacklistSavedLabel(next.length));
  };

  const onInput = (value: string) => {
    setText(value);
    dirty.current = true;
    clearTimeout(debounce.current);
    debounce.current = setTimeout(() => commit(value), BLACKLIST_DEBOUNCE_MS);
  };

  const onBlur = (value: string) => {
    editing.current = false;
    if (dirty.current) {
      commit(value);
      // 失焦後把畫面整理成實際存下的樣子
      const items = parseBlacklist(value);
      setText(items.join('\n'));
      setSkipped(shortBlacklistItems(items));
    } else if (stored !== null) {
      // 沒有改字（或已由 debounce 存完）：不寫入，畫面同步回最新已存值（期間別處可能改過）
      setText(stored.join('\n'));
      setSkipped(shortBlacklistItems(stored));
    }
  };

  const rulesUrl = rulesSourceUrl.trim();

  return (
    <SectionCard id="redaction" titleId="options-redaction-title">
      <SectionHeader
        titleId="options-redaction-title"
        title={t('optionsRedactionTitle')}
        saved={{
          visible: savedVisible,
          text: savedText,
          testId: 'options-redaction-saved',
          label: savedLabel,
        }}
      />
      {loadFailed && <LoadFailedNotice testId="options-redaction-load-failed" onRetry={retry} />}

      <div class="mt-4">
        <div
          data-testid="options-redact-always"
          class="flex items-start gap-2.5 rounded-md border border-slate-200 bg-slate-50 px-3.5 py-2.5"
        >
          <LockIcon />
          <p class="min-w-0 text-[13px] leading-[20px] font-medium text-slate-700">
            {t('optionsRedactAlways')}
          </p>
        </div>

        <div class="mt-4 flex items-center justify-between gap-4">
          <span id="options-redact-pii-label" class={ITEM_LABEL_CLASS}>
            {t('optionsRedactPii')}
          </span>
          {settings !== null && (
            <Toggle
              checked={settings.redactPii}
              labelledBy="options-redact-pii-label"
              testId="options-redact-pii"
              onChange={(next) => void save({ redactPii: next })}
            />
          )}
        </div>

        <div class="mt-4 pt-4 border-t border-slate-200">
          <label for="options-blacklist" class={`block ${ITEM_LABEL_CLASS}`}>
            {t('optionsBlacklistLabel')}
          </label>
          <div
            id="options-blacklist-hint"
            class="mt-0.5 space-y-0.5 text-[13px] leading-[18px] text-slate-600"
          >
            <p>{t('optionsBlacklistHint')}</p>
            <p data-testid="options-blacklist-rules">{t('optionsBlacklistRules')}</p>
          </div>
          <textarea
            ref={textareaRef}
            id="options-blacklist"
            data-testid="options-blacklist"
            aria-describedby="options-blacklist-hint"
            rows={4}
            disabled={stored === null}
            spellcheck={false}
            autocomplete="off"
            placeholder={t('optionsBlacklistPlaceholder')}
            value={text}
            onFocus={() => (editing.current = true)}
            onInput={(event) => onInput(event.currentTarget.value)}
            onBlur={(event) => onBlur(event.currentTarget.value)}
            class="mt-2 block w-full min-h-[104px] max-h-[280px] resize-y px-3 py-2 rounded-md border border-slate-400 bg-white bp-font-mono text-[13px] leading-[20px] text-slate-900 placeholder:bp-font-sans placeholder:text-slate-500 hover:border-slate-500 focus:outline-none focus:border-blue-600 focus:ring-2 focus:ring-blue-600/20 disabled:bg-slate-100 disabled:text-slate-500 disabled:cursor-not-allowed"
          />
          {/* 輕量狀態提示（不是錯誤）：無框灰字＋資訊圖示；沒有短項目時不渲染 */}
          {skipped.length > 0 && (
            <p
              role="status"
              aria-live="polite"
              data-testid="options-blacklist-skipped"
              class="mt-1.5 flex items-start gap-1.5 text-[13px] leading-[18px] text-slate-600"
            >
              <InfoIcon />
              <span class="min-w-0 break-words">
                {t('optionsBlacklistSkipped', skipped.join(listSeparator()))}
              </span>
            </p>
          )}
        </div>

        {rulesUrl && (
          <p data-testid="options-rules-source" class="mt-3 text-[13px] leading-[20px] text-slate-600">
            {t('optionsRulesSourcePrefix')}{' '}
            <a
              href={rulesUrl}
              target="_blank"
              rel="noopener"
              class="inline-flex items-center gap-1 font-medium text-blue-700 hover:text-blue-800 underline underline-offset-2 rounded focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-blue-600 focus-visible:ring-offset-1"
            >
              {t('optionsRulesSourceLink')}
              <ExternalIcon class="shrink-0" />
            </a>
          </p>
        )}
      </div>

      {saveFailed && <SaveFailedNotice testId="options-redaction-save-failed" />}
    </SectionCard>
  );
}
