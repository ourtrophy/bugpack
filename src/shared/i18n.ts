// 介面字串一律經 t()：包 chrome.i18n.getMessage，找不到（或不在擴充功能環境）時回傳 key
// 字串定義在 src/locales/{en,zh_TW}/<畫面>.json（建置時合併成 _locales/<lang>/messages.json）；
// Markdown 輸出固定英文，不經這裡

type Substitutions = string | number | Array<string | number>;

/** 取得 chrome.i18n.getMessage；不在擴充功能環境（單元測試、playground 未裝 shim）時回傳 undefined */
function getMessageFn(): ((key: string, subs?: string | string[]) => string) | undefined {
  const c = (globalThis as { chrome?: typeof chrome }).chrome;
  const fn = c?.i18n?.getMessage;
  return typeof fn === 'function' && c?.i18n ? fn.bind(c.i18n) : undefined;
}

export function t(key: string, subs?: Substitutions): string {
  const getMessage = getMessageFn();
  if (!getMessage) return key;
  const normalized =
    subs === undefined ? undefined : Array.isArray(subs) ? subs.map(String) : String(subs);
  let message = '';
  try {
    message = getMessage(key, normalized);
  } catch {
    // context 失效（擴充功能被重新載入）時 getMessage 會丟錯，當作找不到
    message = '';
  }
  return message || key;
}
