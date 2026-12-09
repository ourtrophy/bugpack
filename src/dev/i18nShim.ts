// 開發／測試用：在非擴充功能環境模擬 chrome.i18n.getMessage
// 讀 src/locales/<lang>/*.json 合併（同建置時的 _locales/<lang>/messages.json），預設 en
// 只給 playground 與單元測試用，不進產品建置

interface MessageEntry {
  message: string;
  placeholders?: Record<string, { content: string }>;
}

type MessageTable = Record<string, MessageEntry>;

export type ShimLocale = 'en' | 'zh_TW';

const modules = import.meta.glob<{ default: MessageTable }>('../locales/*/*.json', {
  eager: true,
});

/** 依語言合併各畫面的語系檔（重複鍵與鍵集合的檢查由建置負責） */
const tables: Record<string, MessageTable> = {};
for (const [path, mod] of Object.entries(modules)) {
  const lang = path.split('/').at(-2) ?? '';
  tables[lang] = { ...tables[lang], ...mod.default };
}

let current: ShimLocale = 'en';

/** 正規化語言代碼：zh_TW／zh-TW（不分大小寫）→ zh_TW，其他一律 en（同 default_locale） */
export function normalizeShimLocale(locale: string | null | undefined): ShimLocale {
  return locale?.replace('-', '_').toLowerCase() === 'zh_tw' ? 'zh_TW' : 'en';
}

/** 切換 shim 的語言；不存在的語言退回 en */
export function setShimLocale(locale: string): ShimLocale {
  current = normalizeShimLocale(locale);
  return current;
}

/** 依 chrome.i18n 的規則代換：$name$ → placeholder content → $1..$9 → substitutions */
export function shimGetMessage(key: string, subs?: string | string[]): string {
  const entry = tables[current]?.[key];
  if (!entry) return '';
  const list = subs === undefined ? [] : Array.isArray(subs) ? subs : [subs];
  const fillPositional = (text: string) =>
    text.replace(/\$(\d)/g, (_m, n: string) => list[Number(n) - 1] ?? '');
  return entry.message.replace(/\$([a-zA-Z0-9_@]+)\$/g, (_m, name: string) => {
    const ph = entry.placeholders?.[name.toLowerCase()] ?? entry.placeholders?.[name];
    return ph ? fillPositional(ph.content) : '';
  });
}

/** 在 globalThis 裝上只有 i18n.getMessage 的假 chrome；回傳還原函式（語言一併還原成 en） */
export function installI18nShim(locale: string = 'en'): () => void {
  const g = globalThis as { chrome?: unknown };
  const previous = g.chrome;
  setShimLocale(locale);
  g.chrome = { i18n: { getMessage: shimGetMessage } };
  return () => {
    g.chrome = previous;
    setShimLocale('en');
  };
}
