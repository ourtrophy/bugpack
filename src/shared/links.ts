// 對外連結集中放這裡（設定頁「關於」「自動遮蔽」、歡迎頁頁尾使用）
// 只改這裡（上半部 RAW_LINKS）：repo、隱私權政策、回報信箱、捐款（Ko-fi）皆已填。
// 原始值是佔位符時，下半部的匯出一律是空字串／空陣列，畫面上整段不顯示，不會出現壞連結。

// ── 上半部：原始值（含佔位符） ─────────────────────────────────────
export const RAW_LINKS = {
  /** 公開 repo 網址（https://github.com/<owner>/<repo>，不加結尾斜線） */
  repoUrl: 'https://github.com/ourtrophy/bugpack',
  /** 隱私權政策公開網址 */
  privacyUrl: 'https://github.com/ourtrophy/bugpack/blob/main/PRIVACY.md',
  /** 單一回報信箱（規格 8.3，不可用個人信箱） */
  reportEmail: 'support@ourtrophy.net',
  /** 捐款連結（規格 8.4；老闆 2026-12-09 決定只用 Ko-fi） */
  donate: [{ label: 'Ko-fi', url: 'https://ko-fi.com/ourtrophy' }],
} as const;

/** 值仍是未填的佔位符（含 TODO_）就回 true */
export function isPlaceholder(value: string): boolean {
  return value.includes('TODO_');
}

/** 佔位符一律視為空字串 */
function filled(value: string): string {
  return isPlaceholder(value) ? '' : value.trim();
}

// ── 下半部：給畫面用的值（佔位符 → 空） ─────────────────────────────

/** 原始碼 repo */
export const REPO_URL: string = filled(RAW_LINKS.repoUrl);

/** 遮蔽規則原始碼（repo 內 src/core/redactionRules.ts 的頁面） */
export const RULES_SOURCE_URL: string = REPO_URL
  ? REPO_URL + '/blob/HEAD/src/core/redactionRules.ts'
  : '';

/** 隱私權政策 */
export const PRIVACY_URL: string = filled(RAW_LINKS.privacyUrl);

/** 回報信箱（佔位符時為空；設定頁用它組信件範本） */
export const REPORT_EMAIL: string = filled(RAW_LINKS.reportEmail);

/** 回報問題（mailto:） */
export const ISSUES_URL: string = REPORT_EMAIL ? `mailto:${REPORT_EMAIL}` : '';

export interface DonateLink {
  label: string;
  url: string;
}

/** 捐款連結（設定頁底部一行，規格 8.2）；佔位符的項目濾掉 */
export const DONATE_LINKS: DonateLink[] = RAW_LINKS.donate
  .map((d) => ({ label: d.label, url: filled(d.url) }))
  .filter((d) => d.url !== '');

/** 回報信件內文換行（RFC 6068：mailto 內文換行用 CRLF） */
const CRLF = '%0D%0A';

/**
 * 組「回報問題」的 mailto 連結（規格 8.3）。
 * 內文固定英文（技術長整理回報用）；只帶版本資訊與空白欄位，不附任何時間軸內容。
 */
export function buildReportMailto(
  email: string,
  info: { extVersion?: string; chromeVersion?: string },
): string {
  const lines = [
    `Extension version: ${info.extVersion ?? ''}`,
    `Chrome version: ${info.chromeVersion ?? ''}`,
    'Site domain (optional, you may delete): ',
    'Category (Page broken / Missed redaction / Over-redaction / Other): ',
    'What happened: ',
    '',
    'Please do not paste real secrets, tokens or passwords.',
  ];
  const subject = encodeURIComponent('BugPack report');
  const body = lines.map((line) => encodeURIComponent(line)).join(CRLF);
  // 收件者去頭尾空白（避免空白、換行跑進 mailto）
  return `mailto:${email.trim()}?subject=${subject}&body=${body}`;
}
