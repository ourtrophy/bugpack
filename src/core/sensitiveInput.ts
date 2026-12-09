// 敏感輸入欄位判定：擷取時就先遮蔽（architecture 第 5 節）
// 關鍵字一律「切字後完整比對」，避免 keyboard、pinterest 這類誤殺（陷阱 16、17）

export interface SensitiveFieldMeta {
  type?: string | null;
  name?: string | null;
  id?: string | null;
  autocomplete?: string | null;
  ariaLabel?: string | null;
  placeholder?: string | null;
}

/** 完整比對的敏感單字（小寫） */
const SENSITIVE_WORDS: ReadonlySet<string> = new Set([
  'password',
  'passwd',
  'pwd',
  'pin',
  'cvv',
  'cvc',
  'token',
  'secret',
  'apikey',
  'key',
  'otp',
  'card',
  'ssn',
  'iban',
]);

/** 相鄰兩字組合 */
const SENSITIVE_PAIRS: readonly (readonly [string, string])[] = [['api', 'key']];

const SENSITIVE_AUTOCOMPLETE: ReadonlySet<string> = new Set([
  'current-password',
  'new-password',
  'one-time-code',
]);

/**
 * 切成小寫單字：camelCase（含 APIKey 這類連續大寫）、字母與數字交界、
 * 以及 `_`、`-`、空白與其他非英數字元都視為分隔
 */
export function splitWords(text: string): string[] {
  return text
    .replace(/([a-z])([A-Z])/g, '$1 $2')
    .replace(/([A-Z]+)([A-Z][a-z])/g, '$1 $2')
    .replace(/([A-Za-z])(\d)/g, '$1 $2')
    .replace(/(\d)([A-Za-z])/g, '$1 $2')
    .split(/[^A-Za-z0-9]+/)
    .filter((word) => word.length > 0)
    .map((word) => word.toLowerCase());
}

function hasSensitiveWords(text: string): boolean {
  const words = splitWords(text);
  for (let i = 0; i < words.length; i++) {
    const word = words[i] as string;
    if (SENSITIVE_WORDS.has(word)) return true;
    const next = words[i + 1];
    if (next !== undefined && SENSITIVE_PAIRS.some(([a, b]) => a === word && b === next)) {
      return true;
    }
  }
  return false;
}

function isSensitiveAutocomplete(value: string): boolean {
  // autocomplete 可能是多個 token，例如 "section-pay billing cc-number"
  return value
    .toLowerCase()
    .split(/\s+/)
    .some((token) => SENSITIVE_AUTOCOMPLETE.has(token) || token.startsWith('cc-'));
}

export function isSensitiveField(meta: SensitiveFieldMeta): boolean {
  if (meta.type && meta.type.trim().toLowerCase() === 'password') return true;
  if (meta.autocomplete && isSensitiveAutocomplete(meta.autocomplete)) return true;
  const texts = [meta.name, meta.id, meta.ariaLabel, meta.placeholder];
  return texts.some((text) => typeof text === 'string' && hasSensitiveWords(text));
}
