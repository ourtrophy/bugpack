// 歡迎頁（S6）：釘選圖示 → localhost 已自動記錄（主角，T042 改寫）→ 兩個快捷鍵的實際按鍵
// 單頁、1280×800 收合狀態無捲動；美術指示見 docs/reviews/R004、R019 與 T015、T042 任務單
import { Fragment, type ComponentChildren } from 'preact';
import { useEffect, useRef, useState } from 'preact/hooks';
import { copyText, type CopyResult } from '../content/ui/clipboard.ts';
import { IconImage } from '../content/ui/icons.tsx';
import { t } from '../shared/i18n.ts';
import { PRIVACY_URL } from '../shared/links.ts';

import {
  CAPTURE_COMMAND,
  COPIED_MS,
  MANUAL_REC_COMMAND,
  SHORTCUTS_URL,
  loadShortcuts,
  splitShortcut,
  type ShortcutMap,
} from '../shared/shortcuts.ts';

export interface WelcomeDeps {
  loadShortcuts(): Promise<ShortcutMap>;
  openShortcutsPage(): void;
  openOptions(): void;
  copy(text: string): Promise<CopyResult>;
  /** 隱私權政策網址（T050）；空字串時頁尾不渲染隱私連結。省略時用 links.ts 的 PRIVACY_URL */
  privacyUrl?: string;
}

export const defaultDeps: WelcomeDeps = {
  loadShortcuts,
  openShortcutsPage: () => {
    void chrome.tabs.create({ url: SHORTCUTS_URL }).catch(() => {});
  },
  openOptions: () => {
    void chrome.runtime.openOptionsPage().catch(() => {});
  },
  copy: copyText,
  privacyUrl: PRIVACY_URL,
};

const FOCUS_RING =
  'focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-blue-600 focus-visible:ring-offset-2';
/** 琥珀底提示條內的焦點環：offset 改成琥珀色，避免冒出白邊 */
const AMBER_FOCUS_RING = `${FOCUS_RING} focus-visible:ring-offset-amber-50`;

export function WelcomePage({ deps = defaultDeps }: { deps?: WelcomeDeps }) {
  const [shortcuts, setShortcuts] = useState<ShortcutMap>(null);
  const [limitsOpen, setLimitsOpen] = useState(false);
  const privacyUrl = (deps.privacyUrl ?? PRIVACY_URL).trim();

  useEffect(() => {
    let alive = true;
    void deps.loadShortcuts().then((map) => {
      if (alive) setShortcuts(map);
    });
    return () => {
      alive = false;
    };
  }, [deps]);

  return (
    <main class="mx-auto w-full max-w-[768px] px-4 sm:px-6 py-5">
      <header class="pb-4 border-b border-slate-200">
        <div class="flex items-center gap-2.5">
          <LogoMark />
          <h1 class="text-[20px] leading-[28px] font-semibold tracking-[-0.01em] text-slate-900">
            {t('welcomeTitle')}
          </h1>
        </div>
        <p class="mt-1.5 text-[14px] leading-[20px] text-slate-600">{t('welcomeSubtitle')}</p>
      </header>

      <ol class="mt-4 space-y-2.5">
        <li
          class="rounded-lg border border-slate-200 bg-white px-4 py-3.5 flex flex-col sm:flex-row sm:items-center sm:justify-between gap-4"
          data-testid="welcome-step-1"
        >
          <div class="flex-1 min-w-0">
            <StepTitle n={1}>{t('welcomeStep1Title')}</StepTitle>
            <p class="mt-1 sm:pl-9 text-[13px] leading-[19px] text-slate-600">
              {t('welcomeStep1Body')}
            </p>
          </div>
          <PinIllustration />
        </li>

        <li
          class="rounded-lg border-2 border-blue-600 bg-blue-50 px-5 py-4 shadow-sm flex flex-col sm:flex-row sm:items-center sm:justify-between gap-4"
          data-testid="welcome-step-2"
        >
          <div class="flex-1 min-w-0">
            <div class="flex items-center gap-2.5">
              <span
                class="inline-flex items-center justify-center w-7 h-7 shrink-0 rounded-full bg-blue-600 text-white text-[14px] leading-[20px] font-semibold"
                aria-hidden="true"
              >
                2
              </span>
              <h2 class="text-[16px] leading-[22px] font-semibold text-slate-900">
                {t('welcomeStep2Title')}
              </h2>
            </div>
            {/* 內文三段（R019）：主句＋Dashcam 括號說明／已開分頁重整提示／綠點提示 */}
            <div class="mt-1.5 sm:pl-[38px] space-y-1.5">
              <p
                class="text-[13px] leading-[20px] font-medium text-slate-900"
                data-testid="welcome-step2-auto"
              >
                <AutoHosts />
              </p>
              <p class="text-[13px] leading-[19px] font-normal text-slate-700">
                {t('welcomeStep2Refresh')}
              </p>
              <p
                class="flex items-start gap-2 text-[13px] leading-[19px] font-medium text-slate-800"
                data-testid="welcome-step2-dot"
              >
                {/* 示意綠點：規格與 Popup 記錄中綠點一致；對齊槽鎖在首行垂直中心 */}
                <span
                  class="w-3.5 h-[19px] shrink-0 inline-flex items-center justify-center"
                  aria-hidden="true"
                >
                  <span class="w-2 h-2 rounded-full bg-emerald-600 ring-[3px] ring-emerald-100" />
                </span>
                <span class="min-w-0">{t('welcomeStep2Dot')}</span>
              </p>
            </div>
          </div>
          <RefreshIllustration />
        </li>

        <li
          class="rounded-lg border border-slate-200 bg-white px-4 py-3.5"
          data-testid="welcome-step-3"
        >
          <StepTitle n={3}>{t('welcomeStep3Title')}</StepTitle>
          <ShortcutRows shortcuts={shortcuts} deps={deps} />
          <ShotNote />
        </li>
      </ol>

      <footer class="mt-4 pt-3 border-t border-slate-200">
        <div class="flex flex-wrap items-center justify-between gap-2 text-[13px] leading-[18px]">
          <span class="text-slate-600">{t('welcomeOptionsHint')}</span>
          <button
            type="button"
            class={`font-medium text-blue-600 hover:text-blue-700 hover:underline rounded ${FOCUS_RING}`}
            data-testid="welcome-open-options"
            onClick={() => deps.openOptions()}
          >
            {t('welcomeOptionsLink')}
          </button>
        </div>
        {/* 第 2 列：左「已知限制」、右隱私連結（R024 §2.1：同列不加高，守住 1280×800 無捲動） */}
        <div class="mt-2 flex flex-wrap items-center justify-between gap-x-4 gap-y-1">
          <button
            type="button"
            class={`inline-flex items-center gap-1.5 h-7 text-[13px] leading-[18px] text-slate-600 hover:text-slate-900 rounded ${FOCUS_RING}`}
            aria-expanded={limitsOpen}
            aria-controls={limitsOpen ? 'welcome-limits' : undefined}
            data-testid="welcome-limits-toggle"
            onClick={() => setLimitsOpen((open) => !open)}
          >
            <svg
              width="14"
              height="14"
              viewBox="0 0 16 16"
              fill="none"
              stroke="currentColor"
              stroke-width="1.5"
              stroke-linecap="round"
              stroke-linejoin="round"
              aria-hidden="true"
              class={`transition-transform duration-150 ${limitsOpen ? 'rotate-90' : 'rotate-0'}`}
            >
              <path d="M6 4l4 4-4 4" />
            </svg>
            {t('drawerLimitsToggle')}
          </button>
          {privacyUrl && (
            <a
              href={privacyUrl}
              target="_blank"
              rel="noopener"
              data-testid="welcome-privacy-link"
              class={`inline-flex items-center gap-1 h-7 text-[13px] leading-[18px] font-normal text-slate-600 hover:text-slate-900 underline decoration-slate-300 hover:decoration-slate-500 underline-offset-2 rounded transition-colors duration-150 ${FOCUS_RING}`}
            >
              {t('welcomePrivacyLink')}
              <ExternalIcon />
            </a>
          )}
        </div>
        {limitsOpen && (
          <div
            id="welcome-limits"
            class="mt-2 p-3 rounded-md border border-slate-200 bg-white text-[13px] leading-[19px] text-slate-600"
          >
            <ul class="list-disc pl-4 space-y-1">
              {[1, 2, 3, 4, 5, 6].map((n) => (
                <li key={n}>{t(`drawerLimit${n}`)}</li>
              ))}
            </ul>
          </div>
        )}
      </footer>
    </main>
  );
}

/** 第 1、3 步的標題列：24×24 淺灰編號＋14px 標題 */
function StepTitle({ n, children }: { n: number; children: ComponentChildren }) {
  return (
    <div class="flex items-center gap-3">
      <span
        class="inline-flex items-center justify-center w-6 h-6 shrink-0 rounded-full border border-slate-300 bg-slate-100 text-slate-700 text-[13px] leading-[18px] font-semibold"
        aria-hidden="true"
      >
        {n}
      </span>
      <h2 class="text-[14px] leading-[20px] font-semibold text-slate-900">{children}</h2>
    </div>
  );
}

/** 括號說明：全形配全形、半形配半形（混用不算） */
const AUTO_HOSTS_ASIDE = /^(?:（[^（）]*）|\([^()]*\))$/;

/**
 * 把 welcomeStep2Auto 文案切成片段：主機名標記（\u0001、\u0002）、括號說明、一般文字各自成段，
 * 不留空字串。括號只認全形配全形或半形配半形。
 */
export function splitAutoHostsText(text: string): string[] {
  return text.split(/(\u0001|\u0002|（[^（）]*）|\([^()]*\))/).filter((part) => part !== '');
}

/**
 * 「localhost 和 127.0.0.1 已自動開啟 Dashcam（像行車記錄器一樣…）」：
 * 兩個主機名以 inline code 呈現；括號說明（全形或半形）包成較淡的 span，textContent 不變
 */
function AutoHosts() {
  const marks = ['\u0001', '\u0002'];
  const hosts = ['localhost', '127.0.0.1'];
  const text = t('welcomeStep2Auto', marks);
  const parts = splitAutoHostsText(text);
  return (
    <>
      {parts.map((part, i) => {
        const index = marks.indexOf(part);
        if (index >= 0) {
          return (
            <code
              key={i}
              class="px-1.5 py-0.5 rounded bg-white border border-blue-200 bp-font-mono text-[13px] leading-[18px] font-normal text-slate-900"
            >
              {hosts[index]}
            </code>
          );
        }
        if (AUTO_HOSTS_ASIDE.test(part)) {
          return (
            <span key={i} class="font-normal text-slate-600" data-testid="welcome-step2-aside">
              {part}
            </span>
          );
        }
        return part;
      })}
    </>
  );
}

function ShortcutRows({ shortcuts, deps }: { shortcuts: ShortcutMap; deps: WelcomeDeps }) {
  const rows = [
    { command: CAPTURE_COMMAND, label: t('welcomeActionCapture') },
    { command: MANUAL_REC_COMMAND, label: t('welcomeActionManual') },
  ];
  // 讀不到（null）時不判定為未設定，避免誤導
  const anyUnset = shortcuts !== null && rows.some((row) => !shortcuts[row.command]);
  return (
    <>
      <div class="mt-2.5 sm:pl-9 space-y-2">
        {rows.map((row) => (
          <div
            key={row.command}
            class="flex flex-wrap items-center justify-between gap-2 rounded-md border border-slate-200 bg-slate-50 px-3 py-1.5 min-h-[38px]"
            data-testid={`welcome-shortcut-${row.command}`}
          >
            <span class="text-[13px] leading-[18px] font-medium text-slate-700">{row.label}</span>
            {shortcuts !== null && <ShortcutKeys shortcut={shortcuts[row.command] ?? ''} />}
          </div>
        ))}
      </div>
      {anyUnset && <UnsetNotice deps={deps} />}
    </>
  );
}

/** 第 3 步的截圖說明（R031）：「圖片不會自動遮蔽」以強調樣式夾在句中 */
function ShotNote() {
  const mark = '\u0001';
  const [before, after] = t('welcomeStep3Shot', mark).split(mark);
  return (
    <p
      class="mt-2.5 sm:pl-9 flex items-start gap-1.5 text-[13px] leading-[18px] text-slate-600"
      data-testid="welcome-step3-shot"
    >
      <IconImage className="mt-[1px] shrink-0 text-slate-500" />
      <span class="min-w-0">
        {before}
        <strong class="font-medium text-amber-800">{t('welcomeStep3ShotPrivacy')}</strong>
        {after}
      </span>
    </p>
  );
}

function ShortcutKeys({ shortcut }: { shortcut: string }) {
  if (!shortcut) {
    return (
      <span
        class="inline-flex items-center gap-1 px-2 py-0.5 rounded border border-amber-200 bg-amber-50 text-amber-900 text-[13px] leading-[18px] font-medium"
        data-testid="welcome-shortcut-unset"
      >
        <svg
          width="14"
          height="14"
          viewBox="0 0 16 16"
          fill="none"
          stroke="currentColor"
          stroke-width="1.5"
          stroke-linecap="round"
          stroke-linejoin="round"
          aria-hidden="true"
          class="text-amber-700"
        >
          <path d="M8 2.5L1.8 13.5h12.4L8 2.5z" />
          <path d="M8 6.5v3.5M8 11.8h.01" />
        </svg>
        {t('welcomeShortcutUnset')}
      </span>
    );
  }
  const keys = splitShortcut(shortcut);
  return (
    <span class="flex items-center gap-1 shrink-0" aria-label={shortcut}>
      {keys.map((key, i) => (
        <Fragment key={i}>
          {i > 0 && (
            <span aria-hidden="true" class="text-[13px] text-slate-400 select-none">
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

/** 任一快捷鍵沒指派：琥珀提示條＋開啟 chrome://extensions/shortcuts＋複製網址 */
function UnsetNotice({ deps }: { deps: WelcomeDeps }) {
  const [copied, setCopied] = useState(false);
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);

  useEffect(() => () => clearTimeout(timer.current), []);

  const onCopy = async () => {
    const result = await deps.copy(SHORTCUTS_URL);
    if (result !== 'ok') return;
    setCopied(true);
    clearTimeout(timer.current);
    timer.current = setTimeout(() => setCopied(false), COPIED_MS);
  };

  return (
    <div class="mt-2.5 sm:ml-9 flex flex-col sm:flex-row sm:items-center sm:justify-between gap-x-3 gap-y-2 rounded-md border border-amber-200 bg-amber-50 px-3 py-2">
      <p class="min-w-0 sm:flex-1 text-[13px] leading-[18px] text-amber-900">
        {t('welcomeShortcutUnsetHint')}
      </p>
      <div class="flex flex-wrap items-center gap-x-3 gap-y-1.5 shrink-0">
        {/* 主要按鈕：開啟 chrome://extensions/shortcuts */}
        <button
          type="button"
          class={`shrink-0 inline-flex items-center justify-center h-7 px-3 rounded bg-blue-600 text-white text-[13px] leading-[18px] font-semibold whitespace-nowrap transition-colors duration-150 hover:bg-blue-700 active:bg-blue-800 ${AMBER_FOCUS_RING}`}
          data-testid="welcome-open-shortcuts"
          onClick={() => deps.openShortcutsPage()}
        >
          {t('welcomeOpenShortcuts')}
        </button>
        {/* 備用：複製網址（無框文字連結） */}
        <button
          type="button"
          class={`shrink-0 inline-flex items-center gap-1 h-7 rounded text-[13px] leading-[18px] font-medium whitespace-nowrap transition-colors duration-150 ${AMBER_FOCUS_RING} ${
            copied
              ? 'px-1.5 bg-emerald-50 text-emerald-800'
              : 'px-1 bg-transparent text-blue-700 hover:text-blue-800 hover:underline underline-offset-2'
          }`}
          data-testid="welcome-copy-url"
          onClick={() => void onCopy()}
        >
          {copied ? (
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
          ) : (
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
          )}
          <span aria-live="polite">{copied ? t('welcomeCopied') : t('welcomeCopyUrl')}</span>
        </button>
      </div>
    </div>
  );
}

/** 14×14 外開連結小圖示（與設定頁 ExternalIcon 同源幾何；不跨頁匯入 src/options/） */
function ExternalIcon() {
  return (
    <svg
      width="14"
      height="14"
      viewBox="0 0 16 16"
      fill="none"
      stroke="currentColor"
      stroke-width="1.5"
      stroke-linecap="round"
      stroke-linejoin="round"
      aria-hidden="true"
      class="shrink-0 opacity-80"
    >
      <path d="M6.5 3.5H4a1.5 1.5 0 0 0-1.5 1.5v7A1.5 1.5 0 0 0 4 13.5h7a1.5 1.5 0 0 0 1.5-1.5V9.5" />
      <path d="M9.5 2.5h4v4M13.5 2.5L7.5 8.5" />
    </svg>
  );
}

/** 標題旁的 24×24 原創幾何小標（時間軸打包方盒） */
function LogoMark() {
  return (
    <svg width="24" height="24" viewBox="0 0 24 24" fill="none" aria-hidden="true" class="shrink-0">
      <rect x="2" y="2" width="20" height="20" rx="5" fill="#2563EB" />
      <path
        d="M7 8.5h10M7 12h7M7 15.5h5"
        stroke="#FFFFFF"
        stroke-width="1.75"
        stroke-linecap="round"
      />
      <circle cx="16.5" cy="15.5" r="2" fill="#34D399" />
    </svg>
  );
}

/** 第 1 步：工具列＋拼圖選單＋圖釘示意（224×68，原創幾何，不仿 Chrome 官方圖示） */
function PinIllustration() {
  return (
    <svg
      width="224"
      height="68"
      viewBox="0 0 224 68"
      fill="none"
      aria-hidden="true"
      class="shrink-0"
    >
      {/* 簡化瀏覽器工具列與網址列 */}
      <rect x="1" y="2" width="222" height="24" rx="6" fill="#F1F5F9" stroke="#CBD5E1" />
      <rect x="8" y="8" width="136" height="12" rx="6" fill="#FFFFFF" stroke="#E2E8F0" />
      <rect x="15" y="12.5" width="54" height="3" rx="1.5" fill="#CBD5E1" />
      {/* 釘選後的預留槽位 */}
      <rect
        x="154"
        y="6"
        width="16"
        height="16"
        rx="4"
        fill="#EFF6FF"
        stroke="#93C5FD"
        stroke-dasharray="2 2"
      />
      <rect x="159" y="11" width="6" height="6" rx="1.5" fill="#93C5FD" />
      {/* 焦點 1：拼圖按鈕 */}
      <rect
        x="176"
        y="5"
        width="18"
        height="18"
        rx="4"
        fill="#DBEAFE"
        stroke="#2563EB"
        stroke-width="1.25"
      />
      <path
        d="M180.5 11.5h2.1a1.4 1.4 0 0 1 2.8 0h2.1v2.1a1.4 1.4 0 0 1 0 2.8v2.1h-7v-7Z"
        stroke="#2563EB"
        stroke-width="1.35"
        stroke-linejoin="round"
      />
      <circle cx="208" cy="10.5" r="1" fill="#94A3B8" />
      <circle cx="208" cy="14" r="1" fill="#94A3B8" />
      <circle cx="208" cy="17.5" r="1" fill="#94A3B8" />
      {/* 展開的擴充功能選單 */}
      <rect x="64" y="32" width="152" height="34" rx="6" fill="#FFFFFF" stroke="#CBD5E1" />
      <path d="M181 32l4-4.5 4 4.5" fill="#FFFFFF" stroke="#CBD5E1" stroke-linejoin="round" />
      <line x1="181.6" y1="32" x2="188.4" y2="32" stroke="#FFFFFF" stroke-width="1.5" />
      {/* 高亮的 BugPack 項目 */}
      <rect x="70" y="37" width="140" height="24" rx="4" fill="#EFF6FF" />
      <rect x="76" y="43" width="12" height="12" rx="3" fill="#2563EB" />
      <path d="M79 47h6M79 51h4" stroke="#FFFFFF" stroke-width="1.4" stroke-linecap="round" />
      <rect x="94" y="46.5" width="54" height="5" rx="2.5" fill="#1E293B" />
      {/* 焦點 2：圖釘按鈕 */}
      <rect
        x="184"
        y="39"
        width="20"
        height="20"
        rx="5"
        fill="#DBEAFE"
        stroke="#2563EB"
        stroke-width="1.25"
      />
      <path
        d="M192 44l-.5 4.5-2 2h9l-2-2-.5-4.5h-4Z"
        fill="#BFDBFE"
        stroke="#2563EB"
        stroke-width="1.35"
        stroke-linejoin="round"
      />
      <path d="M191 44h6M194 50.5v4" stroke="#2563EB" stroke-width="1.35" stroke-linecap="round" />
    </svg>
  );
}

/** 第 2 步：localhost 分頁已在記錄、BugPack 圖示亮綠點的示意（136×68）；重整鈕為次要 */
function RefreshIllustration() {
  return (
    <svg
      width="136"
      height="68"
      viewBox="0 0 136 68"
      fill="none"
      aria-hidden="true"
      class="shrink-0"
    >
      <rect
        x="1"
        y="4"
        width="134"
        height="60"
        rx="8"
        fill="#FFFFFF"
        stroke="#93C5FD"
        stroke-width="1.5"
      />
      <line x1="1" y1="28" x2="135" y2="28" stroke="#DBEAFE" />
      {/* 次要：淡藍重新整理按鈕＋圓弧箭頭（T042：重整已非必做） */}
      <circle cx="20" cy="16" r="9" fill="#EFF6FF" stroke="#93C5FD" stroke-width="1" />
      <path
        d="M23.2 19.2a4.5 4.5 0 1 1 0-6.4"
        stroke="#2563EB"
        stroke-width="1.6"
        stroke-linecap="round"
      />
      <path
        d="M23.2 10.1v2.7h-2.7"
        stroke="#2563EB"
        stroke-width="1.6"
        stroke-linecap="round"
        stroke-linejoin="round"
      />
      {/* localhost 網址列 */}
      <rect x="35" y="9" width="74" height="14" rx="7" fill="#F8FAFC" stroke="#CBD5E1" />
      <rect x="42" y="14.5" width="34" height="3" rx="1.5" fill="#475569" />
      <circle cx="80" cy="16" r="1.2" fill="#94A3B8" />
      <rect x="84" y="14.5" width="16" height="3" rx="1.5" fill="#94A3B8" />
      {/* 焦點：已釘選的 BugPack 圖示（與 LogoMark 同源）＋Dashcam 記錄中綠點與光暈 */}
      <rect x="113" y="9" width="14" height="14" rx="3.5" fill="#2563EB" />
      <path
        d="M116.5 13.5h7M116.5 17h4.5"
        stroke="#FFFFFF"
        stroke-width="1.4"
        stroke-linecap="round"
      />
      <circle cx="126" cy="22" r="5.5" fill="#D1FAE5" />
      <circle cx="126" cy="22" r="3.5" fill="#059669" stroke="#FFFFFF" stroke-width="1.25" />
      {/* 頁面內容骨架 */}
      <rect x="12" y="36" width="52" height="6" rx="3" fill="#E2E8F0" />
      <rect x="12" y="47" width="88" height="4" rx="2" fill="#F1F5F9" />
      <rect x="12" y="54" width="66" height="4" rx="2" fill="#F1F5F9" />
    </svg>
  );
}
