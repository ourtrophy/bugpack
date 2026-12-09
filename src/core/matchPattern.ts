// match pattern 工具（純函式）：把使用者輸入的網域轉成 Chrome match pattern，並判斷網址是否符合 pattern
// - Chrome match pattern 不支援埠號：pattern 一律不帶埠，會比對該主機的所有埠
// - 過寬的輸入（`*`、`*.com`、`<all_urls>`、只有 TLD…）一律擋下，避免使用者誤授權所有網站

export type NormalizeDomainResult =
  | { ok: true; patterns: string[] }
  | { ok: false; reason: 'empty' | 'invalid' | 'tooBroad' };

type Scheme = 'http' | 'https' | '*';

/** 單一標籤主機中，唯一允許的（其餘單一標籤視為 TLD，過寬） */
const SINGLE_LABEL_ALLOWED = new Set(['localhost']);

const HOST_LABEL_RE = /^[a-z0-9_](?:[a-z0-9_-]{0,61}[a-z0-9_])?$/;

/** 驗證並正規化 IPv6 字面值（不含中括號）；不合法回 null */
function normalizeIpv6(literal: string): string | null {
  if (!/^[0-9a-f:.]+$/i.test(literal) || !literal.includes(':')) return null;
  try {
    // 交給 URL 解析器驗證並壓縮表示法，例如 0:0::1 → [::1]
    return new URL(`http://[${literal}]/`).hostname;
  } catch {
    return null;
  }
}

function isIpv4(host: string): boolean {
  const parts = host.split('.');
  if (parts.length !== 4) return false;
  // 不接受前導零（192.168.01.1）：各實作對八進位解讀不一致
  return parts.every((part) => /^(0|[1-9]\d{0,2})$/.test(part) && Number(part) <= 255);
}

/** 主機名稱每個標籤都合法（不含萬用字元） */
function isValidHostname(host: string): boolean {
  if (host.length === 0 || host.length > 253) return false;
  const labels = host.split('.');
  return labels.every((label) => HOST_LABEL_RE.test(label));
}

type HostResult = { ok: true; host: string } | { ok: false; reason: 'invalid' | 'tooBroad' };

/** 解析主機（可含埠號，埠號會被丟掉）；回傳 pattern 用的主機字串 */
function parseHost(hostPort: string): HostResult {
  // IPv6：[::1] 或 [::1]:3000
  if (hostPort.startsWith('[')) {
    const m = /^\[([^\]]+)\](?::(\d{1,5}))?$/.exec(hostPort);
    if (!m) return { ok: false, reason: 'invalid' };
    if (m[2] !== undefined && !isValidPort(m[2])) return { ok: false, reason: 'invalid' };
    const ipv6 = normalizeIpv6(m[1] ?? '');
    return ipv6 ? { ok: true, host: ipv6 } : { ok: false, reason: 'invalid' };
  }

  const m = /^([^:]+)(?::(\d{1,5}))?$/.exec(hostPort);
  if (!m) return { ok: false, reason: 'invalid' };
  if (m[2] !== undefined && !isValidPort(m[2])) return { ok: false, reason: 'invalid' };
  const rawHost = (m[1] ?? '').toLowerCase();
  // 「*.」後面沒有東西（*.、*..）不是合法主機
  if (rawHost.startsWith('*.') && rawHost.slice(2).replace(/\.$/, '') === '') {
    return { ok: false, reason: 'invalid' };
  }
  const host = rawHost.replace(/\.$/, '');

  if (host === '*' || host === '*.*') return { ok: false, reason: 'tooBroad' };

  if (host.startsWith('*.')) {
    const base = host.slice(2);
    // 「*.」後面還有萬用字元（例如 *.*、*.*.com）一律視為過寬
    if (base.includes('*')) return { ok: false, reason: 'tooBroad' };
    if (!isValidHostname(base)) return { ok: false, reason: 'invalid' };
    if (isIpv4(base) || /^[\d.]+$/.test(base)) return { ok: false, reason: 'invalid' };
    // 「*.」加單一標籤（*.com、*.localhost…）＝整個 TLD，過寬
    if (!base.includes('.')) return { ok: false, reason: 'tooBroad' };
    return { ok: true, host };
  }

  // 其他位置的萬用字元 Chrome 不支援
  if (host.includes('*')) return { ok: false, reason: 'invalid' };

  if (/^[\d.]+$/.test(host)) {
    return isIpv4(host) ? { ok: true, host } : { ok: false, reason: 'invalid' };
  }
  if (!isValidHostname(host)) return { ok: false, reason: 'invalid' };
  // 只有 TLD（com、dev…）過寬；localhost 例外
  if (!host.includes('.') && !SINGLE_LABEL_ALLOWED.has(host)) {
    return { ok: false, reason: 'tooBroad' };
  }
  return { ok: true, host };
}

function isValidPort(port: string): boolean {
  const n = Number(port);
  return Number.isInteger(n) && n >= 1 && n <= 65535;
}

/**
 * 把使用者輸入的網域轉成 match pattern。
 * - 沒寫協定預設 `https://`；`includeHttp` 為 true 時再加 `http://`
 * - 有寫協定就只用該協定；`includeHttp` 為 true 時補另一個（http↔https）
 * - 路徑一律改成 `/*`；埠號不放進 pattern
 */
export function normalizeDomainInput(
  input: string,
  opts: { includeHttp: boolean },
): NormalizeDomainResult {
  const raw = input.trim();
  if (raw.length === 0) return { ok: false, reason: 'empty' };
  if (raw.toLowerCase() === '<all_urls>') return { ok: false, reason: 'tooBroad' };

  let scheme: Scheme | null = null;
  let rest = raw;
  const schemeMatch = /^([a-z*][a-z0-9+.-]*|\*):\/\//i.exec(raw);
  if (schemeMatch) {
    const s = (schemeMatch[1] ?? '').toLowerCase();
    if (s !== 'http' && s !== 'https' && s !== '*') return { ok: false, reason: 'invalid' };
    scheme = s;
    rest = raw.slice(schemeMatch[0].length);
  } else if (raw.includes('://')) {
    return { ok: false, reason: 'invalid' };
  }

  // 主機＋埠到第一個 / ? # 為止，後面的路徑一律改成 /*
  const hostPort = rest.split(/[/?#]/, 1)[0] ?? '';
  if (hostPort.length === 0) return { ok: false, reason: 'invalid' };
  if (hostPort.includes('@') || /\s/.test(hostPort)) return { ok: false, reason: 'invalid' };

  const parsed = parseHost(hostPort);
  if (!parsed.ok) return parsed;

  let schemes: Scheme[];
  if (scheme === '*') schemes = ['*'];
  else if (scheme === null) schemes = opts.includeHttp ? ['https', 'http'] : ['https'];
  else if (opts.includeHttp) schemes = [scheme, scheme === 'http' ? 'https' : 'http'];
  else schemes = [scheme];

  return { ok: true, patterns: schemes.map((s) => `${s}://${parsed.host}/*`) };
}

/**
 * 儲存中的 Dashcam pattern 是否合法（storage 遷移時用）。
 * 規則與 normalizeDomainInput 一致：只收 http／https／* 協定；主機須為合法網域、`*.網域`、IPv4 或
 * 正規化後的 IPv6；不可帶埠號、user@、空白；過寬（`*`、`*.com`、只有 TLD）一律不合法；路徑須為 `/` 開頭。
 */
export function isValidDashcamPattern(pattern: string): boolean {
  const m = /^(\*|https?):\/\/([^/]+)(\/\S*)$/.exec(pattern);
  if (!m) return false;
  const host = m[2] ?? '';
  if (host.includes('@')) return false;
  // 埠號：IPv6 以外的冒號、或 ] 之後還有東西
  if (host.startsWith('[') ? !host.endsWith(']') : host.includes(':')) return false;
  const parsed = parseHost(host);
  // 必須是正規化後的樣子（小寫、IPv6 壓縮表示、沒有結尾的點），避免同一主機存成多種寫法
  return parsed.ok && parsed.host === host;
}

/** 把 pattern 的路徑部分（含 * 萬用字元）轉成正規式 */
function pathToRegExp(path: string): RegExp {
  const escaped = path.replace(/[.+?^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*');
  return new RegExp(`^${escaped}$`);
}

/** pattern 主機去掉埠號並轉小寫；IPv6 正規化 */
function normalizePatternHost(host: string): string | null {
  if (host.startsWith('[')) {
    const m = /^\[([^\]]+)\](?::\d+)?$/.exec(host);
    if (!m) return null;
    return normalizeIpv6(m[1] ?? '');
  }
  return host.replace(/:\d+$/, '').toLowerCase();
}

/**
 * 判斷網址是否符合 match pattern（Popup、歡迎頁使用）。
 * 支援 `*://`、`http(s)://`、`*.` 子網域、IPv6 字面值；忽略埠號；`<all_urls>` 只認 http(s)。
 */
export function urlMatchesPattern(url: string, pattern: string): boolean {
  let target: URL;
  try {
    target = new URL(url);
  } catch {
    return false;
  }
  const scheme = target.protocol.replace(/:$/, '').toLowerCase();
  if (scheme !== 'http' && scheme !== 'https') return false;
  const trimmed = pattern.trim();
  if (trimmed === '<all_urls>') return true;

  const m = /^(\*|https?):\/\/([^/]+)(\/.*)$/i.exec(trimmed);
  if (!m) return false;
  const patternScheme = (m[1] ?? '').toLowerCase();
  if (patternScheme !== '*' && patternScheme !== scheme) return false;

  const patternHost = normalizePatternHost(m[2] ?? '');
  if (patternHost === null) return false;
  const host = target.hostname.toLowerCase();

  let hostOk: boolean;
  if (patternHost === '*') hostOk = true;
  else if (patternHost.startsWith('*.')) {
    const base = patternHost.slice(2);
    hostOk = host === base || host.endsWith(`.${base}`);
  } else hostOk = host === patternHost;
  if (!hostOk) return false;

  return pathToRegExp(m[3] ?? '/*').test(`${target.pathname}${target.search}`);
}
