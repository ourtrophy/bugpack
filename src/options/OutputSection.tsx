// 設定頁區塊 [4]「輸出」（screens.md S2；美術依據 R006 第 4 節）
// - 預設 Prompt（generic／react-next／backend，字串沿用抽屜的 drawerPreset*）
// - API 內容長度上限 2,048／5,120 字元（maxBodyChars，以 JS 字串長度計，不是位元組），膠囊式單選
// - T043：左欄標題＋說明彈性寬、右欄控制項靠右（R007 #8；美術依據 R020 第 3 節）
import { t } from '../shared/i18n.ts';
import type { PromptPreset } from '../types/index.ts';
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

  return (
    <SectionCard id="output" titleId="options-output-title">
      <SectionHeader
        titleId="options-output-title"
        title={t('optionsOutputTitle')}
        saved={{ visible: savedVisible, text: savedText, testId: 'options-output-saved' }}
      />
      {loadFailed && <LoadFailedNotice testId="options-output-load-failed" onRetry={retry} />}

      <div class="mt-4 divide-y divide-slate-200">
        <div class={`${ROW} pb-4`}>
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
