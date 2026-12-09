// 語系合併：把 src/locales/<lang>/<screen>.json 合併成 chrome.i18n 要的 _locales/<lang>/messages.json
// 純函式部分（mergeLocales）不碰檔案系統，方便單元測試；readLocaleSources 負責讀檔
// 以下情況丟錯（建置失敗）並列出鍵名：
// - 同一語系內有重複鍵（chrome.i18n 的鍵不分大小寫，只差大小寫也算）
// - message 用到的 $name$ 與該鍵的 placeholders 名稱集合不一致（不分大小寫）
// - 各語系的鍵集合與基準語系（en）不一致
// - 同一個鍵的 placeholders 結構（名稱與 content）兩語系不一致
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

export interface MessageEntry {
  message: string;
  description?: string;
  placeholders?: Record<string, { content: string; example?: string }>;
}

export type LocaleMessages = Record<string, MessageEntry>;

export interface LocaleSource {
  /** 來源檔名（只用在錯誤訊息），例如 drawer.json */
  file: string;
  messages: LocaleMessages;
}

/** 合併後輸出的語系；基準語系用來比對鍵集合 */
export const BASE_LOCALE = 'en';

/** 檔案合併順序：common 永遠在最前面，其餘依檔名排序（讓輸出穩定） */
export function sortLocaleFiles(files: string[]): string[] {
  return [...files].sort((a, b) => {
    if (a === b) return 0;
    if (a === 'common.json') return -1;
    if (b === 'common.json') return 1;
    return a < b ? -1 : 1;
  });
}

/** placeholders 的比對用簽章：名稱（小寫，chrome.i18n 不分大小寫）＋ content；example 不比 */
function placeholderSignature(entry: MessageEntry): string {
  const placeholders = entry.placeholders ?? {};
  return Object.keys(placeholders)
    .map((name) => `${name.toLowerCase()}=${placeholders[name]?.content ?? ''}`)
    .sort()
    .join('|');
}

/**
 * message 中出現的 $name$（小寫、排序、去重，逗號串接）；$1 這類位置參數不算。
 * chrome.i18n 的 `$$` 是字面 `$`：從左到右掃，先吃掉 `$$`，所以 `$$abc$` 不算 placeholder，
 * `$$$name$` 仍算 `name`（T025）。
 */
function messagePlaceholderNames(message: string): string {
  const names = new Set<string>();
  for (const match of message.matchAll(/\$\$|\$([a-zA-Z0-9_@]+)\$/g)) {
    if (match[1] !== undefined) names.add(match[1].toLowerCase());
  }
  return [...names].sort().join(',');
}

/** placeholders 宣告的名稱（小寫、排序、去重，逗號串接） */
function declaredPlaceholderNames(entry: MessageEntry): string {
  return [...new Set(Object.keys(entry.placeholders ?? {}).map((name) => name.toLowerCase()))]
    .sort()
    .join(',');
}

/** 合併所有語系；有任何問題就丟一個 Error，訊息列出全部問題與鍵名 */
export function mergeLocales(
  sourcesByLang: Record<string, LocaleSource[]>,
): Record<string, LocaleMessages> {
  const errors: string[] = [];
  const merged: Record<string, LocaleMessages> = {};

  // 1. 各語系內合併，檢查重複鍵（chrome.i18n 的鍵不分大小寫）、格式與 $name$／placeholders 對應
  for (const [lang, sources] of Object.entries(sourcesByLang)) {
    const out: LocaleMessages = {};
    /** 小寫鍵 → 第一次出現的原始鍵與檔名 */
    const origin = new Map<string, { key: string; file: string }>();
    for (const { file, messages } of sources) {
      for (const [key, entry] of Object.entries(messages)) {
        const first = origin.get(key.toLowerCase());
        if (first) {
          const where = `同時出現在 ${first.file} 與 ${file}`;
          errors.push(
            first.key === key
              ? `[${lang}] 重複鍵 "${key}"：${where}`
              : `[${lang}] 重複鍵（只差大小寫）"${first.key}" 與 "${key}"：${where}`,
          );
          continue;
        }
        origin.set(key.toLowerCase(), { key, file });
        out[key] = entry;
        if (typeof entry?.message !== 'string') {
          errors.push(`[${lang}] 鍵 "${key}"（${file}）缺少字串 message`);
          continue;
        }
        const used = messagePlaceholderNames(entry.message);
        const declared = declaredPlaceholderNames(entry);
        if (used !== declared) {
          errors.push(
            `[${lang}] 鍵 "${key}"（${file}）message 用到的 $name$（${used || '無'}）與 placeholders（${declared || '無'}）不一致`,
          );
        }
      }
    }
    merged[lang] = out;
  }

  // 2. 與基準語系比對鍵集合與 placeholders
  const base = merged[BASE_LOCALE];
  if (!base) {
    errors.push(`缺少基準語系 ${BASE_LOCALE}`);
  } else {
    for (const [lang, messages] of Object.entries(merged)) {
      if (lang === BASE_LOCALE) continue;
      const missing = Object.keys(base).filter((key) => !Object.hasOwn(messages, key));
      const extra = Object.keys(messages).filter((key) => !Object.hasOwn(base, key));
      if (missing.length > 0) errors.push(`[${lang}] 缺少鍵：${missing.join(', ')}`);
      if (extra.length > 0)
        errors.push(`[${lang}] 多出 ${BASE_LOCALE} 沒有的鍵：${extra.join(', ')}`);
      for (const [key, entry] of Object.entries(messages)) {
        if (!Object.hasOwn(base, key)) continue;
        const baseEntry = base[key];
        if (!baseEntry) continue;
        if (placeholderSignature(entry) !== placeholderSignature(baseEntry)) {
          errors.push(`[${lang}] 鍵 "${key}" 的 placeholders 與 ${BASE_LOCALE} 不一致`);
        }
      }
    }
  }

  if (errors.length > 0) {
    throw new Error(`語系檔檢查失敗：\n- ${errors.join('\n- ')}`);
  }
  return merged;
}

/** 讀 <localesDir>/<lang>/*.json；檔案 JSON 壞掉時丟錯並附檔名 */
export function readLocaleSources(localesDir: string): Record<string, LocaleSource[]> {
  if (!existsSync(localesDir)) throw new Error(`找不到語系資料夾 ${localesDir}`);
  const result: Record<string, LocaleSource[]> = {};
  const langs = readdirSync(localesDir, { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .map((entry) => entry.name)
    .sort();
  for (const lang of langs) {
    const dir = join(localesDir, lang);
    const files = sortLocaleFiles(readdirSync(dir).filter((name) => name.endsWith('.json')));
    result[lang] = files.map((file) => {
      const text = readFileSync(join(dir, file), 'utf8');
      try {
        return { file, messages: JSON.parse(text) as LocaleMessages };
      } catch (err) {
        throw new Error(`語系檔 ${lang}/${file} 不是合法 JSON：${String(err)}`);
      }
    });
  }
  return result;
}

/** chrome.i18n 的 messages.json 文字格式（與遷移前的手寫檔同格式：2 空白縮排＋結尾換行） */
export function serializeMessages(messages: LocaleMessages): string {
  return JSON.stringify(messages, null, 2) + '\n';
}
