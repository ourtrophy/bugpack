// 設定頁（S2）入口：單欄版型＋五個區塊（網域 → 快捷鍵 → 自動遮蔽 → 輸出 → 關於）
// 每個設定變更由各區塊即時以 updateSettings 儲存，不放「儲存」按鈕
import { render } from 'preact';
import './options.css';
import { t } from '../shared/i18n.ts';
import { AboutSection } from './AboutSection.tsx';
import { DomainSection } from './DomainSection.tsx';
import { OutputSection } from './OutputSection.tsx';
import { RedactionSection } from './RedactionSection.tsx';
import { ShortcutSection } from './ShortcutSection.tsx';

/** 版本號：不在擴充功能環境時回空字串 */
function readVersion(): string {
  try {
    return chrome.runtime.getManifest().version;
  } catch {
    return '';
  }
}

/** 網址參數 ?domain=<host>（Popup 狀態 C 帶入）；沒有或空白回 null */
export function readDomainParam(search: string): string | null {
  const value = new URLSearchParams(search).get('domain')?.trim();
  return value ? value : null;
}

/**
 * 頁面的 <html lang>：取語系鍵 optionsHtmlLang（en → en、zh_TW → zh-TW）
 * 不用 chrome.i18n.getUILanguage()：開過擴充功能頁後 Chromium 可能回報錯的值（D003 第 8 項）
 * 取不到（不在擴充功能環境，t() 回傳鍵名）時回 null
 */
export function optionsHtmlLang(): string | null {
  const lang = t('optionsHtmlLang');
  return lang && lang !== 'optionsHtmlLang' ? lang : null;
}

function OptionsPage({
  version,
  initialDomain,
}: {
  version: string;
  initialDomain: string | null;
}) {
  return (
    <main class="mx-auto w-full max-w-[768px] px-4 sm:px-6 pt-8 pb-12">
      <header class="flex items-baseline justify-between gap-4 pb-4 mb-6 border-b border-slate-200">
        <h1 class="text-[20px] leading-[28px] font-semibold tracking-[-0.01em] text-slate-900">
          {t('optionsTitle')}
        </h1>
        {version && (
          <span
            data-testid="options-version"
            class="shrink-0 px-2 py-0.5 rounded bg-slate-100 border border-slate-200 bp-font-mono text-[13px] leading-[18px] text-slate-600"
          >
            v{version}
          </span>
        )}
      </header>
      <div class="flex flex-col gap-5">
        <DomainSection initialDomain={initialDomain} />
        <ShortcutSection />
        <RedactionSection />
        <OutputSection />
        <AboutSection />
      </div>
    </main>
  );
}

const app = document.getElementById('app');
if (app) {
  document.title = t('optionsTitle');
  // 取不到時維持 index.html 的 lang
  const lang = optionsHtmlLang();
  if (lang) document.documentElement.lang = lang;
  render(
    <OptionsPage version={readVersion()} initialDomain={readDomainParam(location.search)} />,
    app,
  );
}
