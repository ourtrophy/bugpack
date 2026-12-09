// 設定頁區塊 [5]「關於」（screens.md S2；美術依據 R006 第 5 節）
// - 本機隱私事實說明、外部連結（隱私說明／原始碼／回報問題）、已知限制（同頁展開）、底部淡色捐款一行
// - 網址一律從 links.ts 讀；值為空的項目不顯示，全空時連結列與捐款列整段不渲染
// - T050：有回報信箱時「回報問題」改為 mailto 信件範本（buildReportMailto），不開新分頁、尾端用信封圖示
import { Fragment } from 'preact';
import { useState } from 'preact/hooks';
import { t } from '../shared/i18n.ts';
import {
  DONATE_LINKS,
  ISSUES_URL,
  PRIVACY_URL,
  REPO_URL,
  REPORT_EMAIL,
  buildReportMailto,
  type DonateLink,
} from '../shared/links.ts';
import { ExternalIcon, SECTION_DESC_CLASS, SectionCard, SectionHeader } from './settingsState.tsx';

export interface AboutLinks {
  privacyUrl: string;
  repoUrl: string;
  issuesUrl: string;
  /** 回報信箱；非空時「回報問題」改用 buildReportMailto 組的 mailto（優先於 issuesUrl） */
  reportEmail?: string;
  donateLinks: readonly DonateLink[];
}

export const defaultAboutLinks: AboutLinks = {
  privacyUrl: PRIVACY_URL,
  repoUrl: REPO_URL,
  issuesUrl: ISSUES_URL,
  reportEmail: REPORT_EMAIL,
  donateLinks: DONATE_LINKS,
};

/** 擴充功能版本（manifest）；取不到就省略 */
function readExtVersion(): string | undefined {
  try {
    return chrome.runtime.getManifest().version || undefined;
  } catch {
    return undefined;
  }
}

/** Chrome 主版本（userAgent 的 Chrome/<主版本>）；取不到就省略 */
function readChromeVersion(): string | undefined {
  const match = /Chrome\/(\d+)/.exec(globalThis.navigator?.userAgent ?? '');
  return match?.[1];
}

/** 「回報問題」網址：有信箱就組信件範本，否則用 issuesUrl */
function reportHref(links: AboutLinks): string {
  const email = links.reportEmail?.trim() ?? '';
  if (!email) return links.issuesUrl.trim();
  return buildReportMailto(email, {
    extVersion: readExtVersion(),
    chromeVersion: readChromeVersion(),
  });
}

const LIMIT_KEYS = [
  'drawerLimit1',
  'drawerLimit2',
  'drawerLimit3',
  'drawerLimit4',
  'drawerLimit5',
  'drawerLimit6',
];

export function AboutSection({ links = defaultAboutLinks }: { links?: AboutLinks }) {
  const [limitsOpen, setLimitsOpen] = useState(false);

  const navLinks = [
    { id: 'privacy', url: links.privacyUrl.trim(), label: 'optionsLinkPrivacy' },
    { id: 'source', url: links.repoUrl.trim(), label: 'optionsLinkSource' },
    { id: 'issues', url: reportHref(links), label: 'optionsLinkIssues' },
  ].filter((link) => link.url);
  const donate = links.donateLinks
    .map((d) => ({ label: d.label.trim(), url: d.url.trim() }))
    .filter((d) => d.label && d.url);

  return (
    <SectionCard id="about" titleId="options-about-title">
      <SectionHeader titleId="options-about-title" title={t('optionsAboutTitle')} />
      <p class={SECTION_DESC_CLASS}>{t('optionsAboutDesc')}</p>

      {navLinks.length > 0 && (
        <nav
          aria-label={t('optionsAboutLinksLabel')}
          data-testid="options-about-links"
          class="mt-3.5 flex flex-wrap items-center gap-x-4 gap-y-2"
        >
          {navLinks.map((link) => {
            // mailto 開本機郵件程式：不加 target／rel，圖示換成信封（R024 §3.1）
            const isMailto = /^mailto:/i.test(link.url);
            return (
              <a
                key={link.id}
                href={link.url}
                target={isMailto ? undefined : '_blank'}
                rel={isMailto ? undefined : 'noopener'}
                data-testid={`options-link-${link.id}`}
                class="inline-flex items-center gap-1 min-h-[24px] text-[13px] leading-[18px] font-medium text-blue-700 hover:text-blue-800 hover:underline underline-offset-2 rounded focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-blue-600 focus-visible:ring-offset-2"
              >
                {t(link.label)}
                {isMailto ? (
                  <MailIcon class="shrink-0 text-blue-600/80" />
                ) : (
                  <ExternalIcon class="shrink-0 text-blue-600/80" />
                )}
              </a>
            );
          })}
        </nav>
      )}

      <div
        class={`${navLinks.length > 0 ? 'mt-3.5' : 'mt-4'} rounded-md border border-slate-200 bg-slate-50 overflow-hidden`}
      >
        <button
          type="button"
          id="options-known-limits-toggle"
          data-testid="options-known-limits-toggle"
          aria-expanded={limitsOpen}
          aria-controls={limitsOpen ? 'options-known-limits' : undefined}
          onClick={() => setLimitsOpen((open) => !open)}
          class="w-full flex items-center gap-2 px-3.5 py-2.5 min-h-[40px] text-left text-[13px] leading-[18px] font-medium text-slate-800 hover:bg-slate-100 active:bg-slate-200/70 transition-colors duration-150 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-blue-600"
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
            class={`shrink-0 text-slate-500 transition-transform duration-150 ${
              limitsOpen ? 'rotate-90' : 'rotate-0'
            }`}
          >
            <path d="M6 4l4 4-4 4" />
          </svg>
          {t('drawerLimitsToggle')}
        </button>
        {limitsOpen && (
          <div
            id="options-known-limits"
            role="region"
            aria-labelledby="options-known-limits-toggle"
            data-testid="options-known-limits"
            class="border-t border-slate-200 bg-white px-4 py-3 text-[13px] leading-[20px] text-slate-600"
          >
            <ul class="list-disc pl-4 space-y-1.5">
              {LIMIT_KEYS.map((key) => (
                <li key={key}>{t(key)}</li>
              ))}
            </ul>
          </div>
        )}
      </div>

      {donate.length > 0 && (
        <p
          data-testid="options-donate"
          class="mt-4 pt-3 border-t border-slate-100 text-[13px] leading-[18px] text-slate-500"
        >
          {t('optionsDonatePrefix')}{' '}
          {donate.map((d, i) => (
            <Fragment key={`${d.url}-${i}`}>
              {i > 0 && ' · '}
              <a
                href={d.url}
                target="_blank"
                rel="noopener"
                class="text-slate-600 hover:text-slate-900 underline decoration-slate-300 hover:decoration-slate-500 underline-offset-2 rounded focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-blue-600 focus-visible:ring-offset-1"
              >
                {d.label}
              </a>
            </Fragment>
          ))}
        </p>
      )}
    </SectionCard>
  );
}

/** 14×14 原創幾何信封（與 ExternalIcon 同筆觸；R024 §3.1） */
function MailIcon({ class: cls = '' }: { class?: string }) {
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
      <rect x="2" y="3.5" width="12" height="9" rx="1.5" />
      <path d="M2.75 4.75 8 8.75l5.25-4" />
    </svg>
  );
}
