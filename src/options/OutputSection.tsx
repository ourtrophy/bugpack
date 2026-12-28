// 設定頁區塊 [4]「輸出」（screens.md S2；美術依據 R006 第 4 節）
// - 預設 Prompt（generic／react-next／backend，字串沿用抽屜的 drawerPreset*）
// - API 內容長度上限 2,048／5,120 字元（maxBodyChars，以 JS 字串長度計，不是位元組），膠囊式單選
// - T043：左欄標題＋說明彈性寬、右欄控制項靠右（R007 #8；美術依據 R020 第 3 節）
// - T081：第一列「打包時附上畫面截圖」開關（attachScreenshot；美術依據 R030 的 T081 段）
import { useEffect, useRef } from 'preact/hooks';
import { t } from '../shared/i18n.ts';
import type { PromptPreset } from '../types/index.ts';
import { Toggle } from './optionsUi.tsx';
import {
  ITEM_LABEL_CLASS,
  LoadFailedNotice,
  SaveFailedNotice,
  SectionCard,
  SectionHeader,
  useOptionsSettings,
} from './settingsState.tsx';

const PRESETS: { value: PromptPreset; label: string }[] = [
  { value: 'generic', label: 'drawerPresetGeneric' },
  { value: 'react-next', label: 'drawerPresetReactNext' },
  { value: 'backend', label: 'drawerPresetBackend' },
];

export const MAX_BODY_OPTIONS = [
  { value: 2048, label: 'optionsMaxBody2048' },
  { value: 5120, label: 'optionsMaxBody5120' },
] as const;

const ROW = 'flex flex-col sm:flex-row sm:items-center sm:justify-between gap-x-6 gap-y-2.5';
const HINT_CLASS = 'mt-0.5 text-[13px] leading-[18px] text-slate-600';

export function OutputSection() {
  const { settings, save, savedVisible, savedText, saveFailed, loadFailed, retry } =
    useOptionsSettings();
  const loaded = settings !== null;

  // 從抽屜「在設定關閉」帶 #output 進來（T081）：捲到本區、焦點落在截圖開關。
  // 設定載入後開關才在 DOM（effect 在該次渲染提交後執行，ref 已就緒），而且只做一次（同 #redaction）
  const screenshotToggleRef = useRef<HTMLButtonElement>(null);
  const hashFocused = useRef(false);
  useEffect(() => {
    if (!loaded || hashFocused.current) return;
    hashFocused.current = true;
    if (typeof location === 'undefined' || location.hash !== '#output') return;
    const el = screenshotToggleRef.current;
    if (!el) return;
    el.focus({ preventScroll: true });
    const reduced =
      typeof matchMedia === 'function' && matchMedia('(prefers-reduced-motion: reduce)').matches;
    el.scrollIntoView?.({ block: 'center', behavior: reduced ? 'instant' : 'smooth' });
  }, [loaded]);

  return (
    <SectionCard id="output" titleId="options-output-title">
      <SectionHeader
        titleId="options-output-title"
        title={t('optionsOutputTitle')}
        saved={{ visible: savedVisible, text: savedText, testId: 'options-output-saved' }}
      />
      {loadFailed && <LoadFailedNotice testId="options-output-load-failed" onRetry={retry} />}

      <div class="mt-4 divide-y divide-slate-200">
        {/* 不用 ROW：開關很小，窄版也和標題並排、對齊標題行（R030 T081） */}
        <div class="flex items-start sm:items-center justify-between gap-x-6 pb-4">
          <div class="min-w-0 flex-1">
            <span id="options-attach-screenshot-label" class={`block ${ITEM_LABEL_CLASS}`}>
              {t('optionsAttachScreenshot')}
            </span>
            <p id="options-attach-screenshot-hint" class={HINT_CLASS}>
              {t('optionsAttachScreenshotHint')}
            </p>
          </div>
          {/* 還不知道設定值（載入前、讀取失敗）就不顯示開關，只留同尺寸空位，文字折行才不會跳 */}
          {settings !== null ? (
            <Toggle
              buttonRef={screenshotToggleRef}
              checked={settings.attachScreenshot}
              labelledBy="options-attach-screenshot-label"
              describedBy="options-attach-screenshot-hint"
              testId="options-attach-screenshot"
              onChange={(next) => void save({ attachScreenshot: next })}
            />
          ) : (
            <span
              aria-hidden="true"
              data-testid="options-attach-screenshot-placeholder"
              class="w-9 h-5 shrink-0"
            />
          )}
        </div>

        <div class={`${ROW} py-4`}>
          <div class="min-w-0 flex-1">
            <label for="options-default-preset" class={`block ${ITEM_LABEL_CLASS}`}>
              {t('optionsDefaultPreset')}
            </label>
            <p id="options-default-preset-hint" class={HINT_CLASS}>
              {t('optionsDefaultPresetHint')}
            </p>
          </div>
          <div class="relative w-full sm:w-[220px] shrink-0">
            <select
              id="options-default-preset"
              data-testid="options-default-preset"
              aria-describedby="options-default-preset-hint"
              disabled={settings === null}
              value={settings?.defaultPromptPreset ?? 'generic'}
              onChange={(event) =>
                void save({ defaultPromptPreset: event.currentTarget.value as PromptPreset })
              }
              class="appearance-none block w-full h-9 pl-3 pr-9 rounded-md border border-slate-400 bg-white text-[13px] leading-[20px] text-slate-900 hover:border-slate-500 focus:outline-none focus:border-blue-600 focus:ring-2 focus:ring-blue-600/20 cursor-pointer disabled:bg-slate-100 disabled:text-slate-500 disabled:cursor-not-allowed"
            >
              {PRESETS.map((preset) => (
                <option key={preset.value} value={preset.value}>
                  {t(preset.label)}
                </option>
              ))}
            </select>
            <svg
              class="pointer-events-none absolute right-2.5 top-1/2 -translate-y-1/2 text-slate-500"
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
              <path d="M4 6l4 4 4-4" />
            </svg>
          </div>
        </div>

        <div class={`${ROW} pt-4`}>
          <div class="min-w-0 flex-1">
            <span id="options-max-body-label" class={`block ${ITEM_LABEL_CLASS}`}>
              {t('optionsMaxBody')}
            </span>
            <p id="options-max-body-hint" class={HINT_CLASS}>
              {t('optionsMaxBodyHint')}
            </p>
          </div>
          <div
            role="radiogroup"
            aria-labelledby="options-max-body-label"
            aria-describedby="options-max-body-hint"
            class="flex flex-wrap items-center sm:justify-end gap-2 shrink-0"
          >
            {MAX_BODY_OPTIONS.map((option) => {
              const checked = settings?.maxBodyChars === option.value;
              return (
                <label
                  key={option.value}
                  class={`inline-flex items-center gap-2 h-9 px-3 rounded-md border text-[13px] leading-[18px] whitespace-nowrap cursor-pointer select-none transition-colors duration-150 ${
                    checked
                      ? 'border-blue-600 bg-blue-50 text-blue-950 font-semibold'
                      : 'border-slate-300 bg-white text-slate-700 font-medium hover:bg-slate-50 hover:border-slate-400'
                  }`}
                >
                  <input
                    type="radio"
                    name="options-max-body"
                    value={String(option.value)}
                    data-testid={`options-max-body-${option.value}`}
                    checked={checked}
                    disabled={settings === null}
                    onChange={() => void save({ maxBodyChars: option.value })}
                    class="sr-only peer"
                  />
                  <span
                    class={`w-4 h-4 rounded-full border flex items-center justify-center shrink-0 transition-colors duration-150 peer-focus-visible:ring-2 peer-focus-visible:ring-blue-600 peer-focus-visible:ring-offset-2 ${
                      checked ? 'border-blue-600 bg-blue-600' : 'border-slate-400 bg-white'
                    }`}
                  >
                    {checked && (
                      <span class="w-1.5 h-1.5 rounded-full bg-white" aria-hidden="true" />
                    )}
                  </span>
                  <span class="tabular-nums">{t(option.label)}</span>
                </label>
              );
            })}
          </div>
        </div>
      </div>

      {saveFailed && <SaveFailedNotice testId="options-output-save-failed" />}
    </SectionCard>
  );
}
