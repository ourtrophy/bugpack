// 遮蔽規則常數（T007）：所有遮蔽規則集中在這支檔案，設定頁「查看規則原始碼」會連到這裡。
// 規格模組 D、architecture 第 7 節陷阱 16、17：key 一律切詞後完整比對，禁止「包含」比對。
// 引擎本體在 redactor.ts；這裡只放常數與純判斷函式。
import { splitWords } from './sensitiveInput.ts';

/** 遮蔽標籤的種類（breakdown 的 key 固定是這 12 種） */
export const REDACTION_KINDS = [
  'JWT',
  'TOKEN',
  'API_KEY',
  'AWS_KEY',
  'GH_TOKEN',
  'HEADER',
  'PARAM',
  'FIELD',
  'EMAIL',
  'CARD',
  'CUSTOM',
  'INPUT',
] as const;

export type RedactionKind = (typeof REDACTION_KINDS)[number];

/** 產生標籤字串，例如 tag('JWT') → `[REDACTED_JWT]` */
export function tag(kind: RedactionKind): string {
  return `[REDACTED_${kind}]`;
}

/** 任何長得像標籤的字串（含未知種類）：這些片段不可再被遮、不可重複計數 */
export const TAG_PATTERN = /\[REDACTED_[A-Z_]+\]/g;

/** 計數用：只數已知的 12 種 */
export const KNOWN_TAG_PATTERN = new RegExp(`\\[REDACTED_(${REDACTION_KINDS.join('|')})\\]`, 'g');

// ─── Layer 1：金鑰樣式 ───────────────────────────────────────────────

/**
 * 左邊界：前一個字元不是英數、`_`、`-`；或前面是被截斷 JSON 裡的跳脫字元（`\n`、`\t` 等），
 * 讓 `"…\neyJ…"` 這種原始 JSON 文字裡的金鑰也抓得到。
 *
 * 防 ReDoS：左邊界排除的字元必須涵蓋各規則「本體字元類」（含 `-`），
 * 這樣同一段連續字元裡只會有一個起點，每段最多掃一次，整體維持線性（第 1 輪退件第 1 點）。
 */
const LB = String.raw`(?:(?<![A-Za-z0-9_-])|(?<=\\[nrtbf]))`;

export interface KeyPatternRule {
  /** 規則名稱（只用於說明與測試） */
  name: string;
  pattern: RegExp;
  /** 取代後的文字 */
  replacement: string;
  kind: RedactionKind;
  /** 先比對、再驗證：回傳 false 表示不遮（原樣保留） */
  validate?: (match: string) => boolean;
  /** 在 URL／文字參數（Layer 1b）之前套用（T025 第 2 輪：`private_key: -----BEGIN …` 不可先被參數規則切開） */
  beforeParams?: boolean;
  /**
   * 效能用的必要字樣（非 global）：pattern 的任何命中一定含這段；整段文字都沒有就跳過這條規則。
   * 不是判斷依據，只是省掉切段與正則（T025 第 4 輪：標籤密集的輸入）。
   */
  hint?: RegExp;
}

/**
 * 各 Layer 1 規則的必要字樣（見 KeyPatternRule.hint）：pattern 的任何命中一定含這段字。
 * 新增規則時要一起補；沒有就不預篩（照常跑）。測試會檢查每條規則都有、且回歸樣本照樣命中。
 */
const KEY_RULE_HINTS: Readonly<Record<string, RegExp>> = {
  'pem-private-key': /-----BEGIN /,
  bearer: /bearer/i,
  jwt: /eyJ/,
  anthropic: /sk-ant-/,
  stripe: /_(?:live|test)_/,
  openai: /sk-/,
  aws: /AKIA|ASIA/,
  github: /gh[pousr]_|github_pat_/,
  google: /AIza/,
  slack: /xox/,
  'google-oauth': /ya29\./,
  'stripe-webhook': /whsec_/,
  npm: /npm_/,
  gitlab: /glpat-/,
  'slack-webhook': /hooks\.slack\.com/,
};

/** PEM 私鑰內容的長度上限（T025）：BEGIN 之後這麼多字內找不到對應的 END，就當成被截斷 */
const PEM_MAX_BODY = 16_384;

/**
 * Layer 1 金鑰樣式，依陣列順序套用。
 * PEM 私鑰放最前面：整段換成一個標籤，內容的 base64 不會先被其他規則切成好幾段。
 * Bearer 接著：`Bearer eyJ…` 算一個 TOKEN，不再算 JWT。
 */
export const KEY_PATTERN_RULES: readonly KeyPatternRule[] = (
  [
    {
      name: 'pem-private-key',
      // T025：BEGIN 到「同類型」的 END 整段遮；PEM_MAX_BODY 字內沒有 END（被截斷或類型不符）就遮到該段結尾。
      // 內容用 `[\s\S]`，JSON 字串裡的 `\n` 跳脫形式也一併涵蓋。PUBLIC KEY、CERTIFICATE 不符合 `PRIVATE KEY`，不遮。
      // 線性：第一個選項最多掃 PEM_MAX_BODY 字；失敗時第二個選項吃到結尾，同一段不會再有第二個起點。
      pattern: new RegExp(
        String.raw`-----BEGIN ((?:RSA |EC |OPENSSH |ENCRYPTED |DSA )?)PRIVATE KEY-----` +
          String.raw`(?:(?:(?!-----END )[\s\S]){0,${PEM_MAX_BODY}}-----END \1PRIVATE KEY-----|[\s\S]*)`,
        'g',
      ),
      replacement: tag('API_KEY'),
      kind: 'API_KEY',
      beforeParams: true,
    },
    {
      name: 'bearer',
      // 不分大小寫；值至少 16 字（「Bearer authentication failed」的單字不到 16 字，不會被誤殺）
      // T034：Laravel Sanctum 的 `id|40 字` 整段算一個 token（`|` 前最多 10 位數，後面至少 20 個英數）
      pattern: new RegExp(
        String.raw`${LB}([Bb][Ee][Aa][Rr][Ee][Rr])[ \t]+(?:\d{1,10}\|(?=[A-Za-z0-9]{20}))?[A-Za-z0-9\-._~+/]{16,}=*`,
        'g',
      ),
      replacement: `$1 ${tag('TOKEN')}`,
      kind: 'TOKEN',
    },
    {
      name: 'jwt',
      // header 一定是 `eyJ` 開頭；允許被截斷只剩兩段（第二段可能很短）
      pattern: new RegExp(
        String.raw`${LB}eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{2,}(?:\.[A-Za-z0-9_-]*)?`,
        'g',
      ),
      replacement: tag('JWT'),
      kind: 'JWT',
    },
    {
      name: 'anthropic',
      pattern: new RegExp(String.raw`${LB}sk-ant-[A-Za-z0-9_-]{20,}`, 'g'),
      replacement: tag('API_KEY'),
      kind: 'API_KEY',
    },
    {
      name: 'stripe',
      pattern: new RegExp(String.raw`${LB}(?:sk|pk|rk)_(?:live|test)_[A-Za-z0-9]{10,}`, 'g'),
      replacement: tag('API_KEY'),
      kind: 'API_KEY',
    },
    {
      name: 'openai',
      // 先比對再驗證：必須同時含大寫與數字，避免 `sk-fading-circle-123…` 這類 CSS class 被誤殺
      pattern: new RegExp(String.raw`${LB}sk-[A-Za-z0-9_-]{20,}`, 'g'),
      replacement: tag('API_KEY'),
      kind: 'API_KEY',
      validate: (match) => /[A-Z]/.test(match.slice(3)) && /\d/.test(match),
    },
    {
      name: 'aws',
      pattern: new RegExp(String.raw`${LB}(?:AKIA|ASIA)[0-9A-Z]{16}(?![0-9A-Za-z])`, 'g'),
      replacement: tag('AWS_KEY'),
      kind: 'AWS_KEY',
    },
    {
      name: 'github',
      pattern: new RegExp(
        String.raw`${LB}(?:gh[pousr]_[A-Za-z0-9]{36,}|github_pat_[A-Za-z0-9_]{22,})`,
        'g',
      ),
      replacement: tag('GH_TOKEN'),
      kind: 'GH_TOKEN',
    },
    {
      name: 'google',
      pattern: new RegExp(String.raw`${LB}AIza[0-9A-Za-z_-]{35}`, 'g'),
      replacement: tag('API_KEY'),
      kind: 'API_KEY',
    },
    {
      name: 'slack',
      pattern: new RegExp(String.raw`${LB}xox[abposr]-[A-Za-z0-9-]{10,}`, 'g'),
      replacement: tag('API_KEY'),
      kind: 'API_KEY',
    },
    // ─── T025 新樣式（不新增標籤種類，D003 第 17 項）───
    {
      name: 'google-oauth',
      pattern: new RegExp(String.raw`${LB}ya29\.[A-Za-z0-9_-]{20,}`, 'g'),
      replacement: tag('TOKEN'),
      kind: 'TOKEN',
    },
    {
      name: 'stripe-webhook',
      pattern: new RegExp(String.raw`${LB}whsec_[A-Za-z0-9+/=]{24,}`, 'g'),
      replacement: tag('API_KEY'),
      kind: 'API_KEY',
    },
    {
      name: 'npm',
      // 剛好 36 字、後面不可再接英數或 `_`：`npm_config_registry`、`npm_package_version` 這類環境變數不遮
      pattern: new RegExp(String.raw`${LB}npm_[A-Za-z0-9]{36}(?![A-Za-z0-9_])`, 'g'),
      replacement: tag('API_KEY'),
      kind: 'API_KEY',
    },
    {
      name: 'gitlab',
      pattern: new RegExp(String.raw`${LB}glpat-[A-Za-z0-9_-]{20,}`, 'g'),
      replacement: tag('API_KEY'),
      kind: 'API_KEY',
    },
    {
      name: 'slack-webhook',
      // 網域與 `/services/` 保留，之後的路徑整段遮；`\/` 是被截斷 JSON 裡跳脫過的斜線
      pattern: new RegExp(
        String.raw`${LB}(hooks\.slack\.com\\?/services\\?/)(?:[A-Za-z0-9_-]|\\?/){8,512}`,
        'g',
      ),
      replacement: `$1${tag('TOKEN')}`,
      kind: 'TOKEN',
    },
  ] satisfies KeyPatternRule[]
).map((rule): KeyPatternRule => {
  const hint = KEY_RULE_HINTS[rule.name];
  return hint ? { ...rule, hint } : rule;
});

/**
 * URL 裡的帳密 `scheme://user:pass@host`：密碼是憑證不是個資，redactPii 關閉時也要遮。
 * scheme 起點要求前一字元不是 scheme 字元（只有一個起點），避免長字串造成平方級回溯。
 */
export const URL_USERINFO_PATTERN =
  /(?<![A-Za-z0-9+.-])([A-Za-z][A-Za-z0-9+.-]{0,31}:\/\/[^\s:/?#@"'<>\\]{0,256}:)([^\s/?#@"'<>\\]{1,512})@/g;

/** 敏感 header 名單（小寫比對，不分大小寫），值換成 `[REDACTED_HEADER]` */
export const SENSITIVE_HEADERS: ReadonlySet<string> = new Set([
  'authorization',
  'proxy-authorization',
  'cookie',
  'set-cookie',
  'x-api-key',
  'x-auth-token',
  'x-access-token',
  'x-csrf-token',
  'x-xsrf-token',
  'x-amz-security-token',
  'x-goog-api-key',
]);

// ─── Layer 2：JSON key／URL 參數名／form 欄位名 ────────────────────────

/** 正規化：切詞後接起來（等同小寫、去掉 `_`、`-`、`.`） */
export function normalizeKey(key: string): string {
  return splitWords(key).join('');
}

/** 排除清單：正規化後完全相等就「不遮」（優先於其他規則）。每一項都要有樣本。 */
export const NON_SECRET_KEYS: ReadonlySet<string> = new Set([
  'tokentype',
  'maxtokens',
  'tokencount',
  'tokenlimit',
  'tokenusage',
  'totaltokens',
  'inputtokens',
  'outputtokens',
  'expiresin',
  'sessiontimeout',
  'sessionduration',
  'passwordpolicy',
  'passwordminlength',
  'keyboard',
  'keycode',
  'primarykey',
  'sortkey',
  // 實作補充：最後一詞是 token、但只是分頁游標／取消控制，不是憑證（不排除就會被誤殺）
  'pagetoken',
  'nextpagetoken',
  'prevpagetoken',
  'continuationtoken',
  'synctoken',
  'canceltoken',
  'nexttoken',
  'aborttoken',
  // T025：LLM 用量欄位（複數 tokens 變敏感之後，字串值也不可被誤殺）
  'prompttokens',
  'completiontokens',
  'cachedtokens',
  'reasoningtokens',
]);

/** 正規化後完全相等就「遮」 */
export const SENSITIVE_EXACT_KEYS: ReadonlySet<string> = new Set([
  'apikey',
  'xapikey',
  'accesskey',
  'privatekey',
  'secretkey',
  'signingkey',
  'clientsecret',
  'creditcard',
  'cardnumber',
  'ssn',
  'cvv',
  'cvc',
  'sid',
  'jsessionid',
  'phpsessid',
  'auth',
  'authorization',
  'cookie',
  'setcookie',
  'otp',
  'csrf',
  'xsrf',
  // 實作補充：最後一詞是 confirmation／confirm，但內容就是密碼
  'passwordconfirmation',
  'passwordconfirm',
  // 實作補充：全小寫連寫、切詞切不開的常見名稱（Django cookie 名、`?accesstoken=` 等）
  'sessionid',
  'csrftoken',
  'xsrftoken',
  'accesstoken',
  'refreshtoken',
  'authtoken',
  'idtoken',
]);

/** 最後一詞是這些就「遮」 */
export const SENSITIVE_LAST_WORDS: ReadonlySet<string> = new Set([
  'token',
  'secret',
  'password',
  'passwd',
  'pwd',
  'passphrase',
  'credential',
  'credentials',
  'signature',
  'session',
  'cookie',
  'auth',
  // T025：複數（值是數字時保留，見 PLURAL_LAST_WORDS）
  'tokens',
  'secrets',
  'passwords',
]);

/** 最後兩詞是這些就「遮」（以空白連接） */
export const SENSITIVE_LAST_PAIRS: ReadonlySet<string> = new Set([
  'session id',
  'api key',
  'access key',
  'private key',
  'secret key',
  'card number',
  // T025：複數（單獨的 `keys` 不遮）
  'api keys',
  'access keys',
  'private keys',
  'secret keys',
]);

/**
 * T025：最後一詞是這些複數的敏感 key，值是數字時保留
 * （`prompt_tokens: 12`、`max_completion_tokens` 這類 LLM 用量欄位，不是憑證）。
 */
const PLURAL_LAST_WORDS: ReadonlySet<string> = new Set(['tokens', 'secrets', 'passwords', 'keys']);

/**
 * JSON key、URL 參數名、form 欄位名共用的敏感判斷。
 * 順序：排除清單 → 完整比對清單 → 最後一詞 → 最後兩詞。全部是「整詞相等」，沒有 includes／前後綴比對。
 */
/**
 * 效能預篩（不是判斷依據）：上面各清單的每一項都含下列其中一段字；都沒有就不可能敏感，
 * 省掉切詞。真正的判斷仍是下方的「整詞相等」。清單新增項目時要確認這裡涵蓋得到（測試會檢查）。
 */
export const SENSITIVE_KEY_PREFILTER =
  /token|secret|passw|pwd|passphrase|credential|signature|session|cookie|auth|key|card|ssn|cvv|cvc|sid|otp|csrf|xsrf/i;

/** 切詞，`password2`、`token_1`：結尾的純數字詞忽略（全部是數字時不動） */
function keyWords(key: string): string[] {
  const words = splitWords(key);
  while (words.length > 1 && /^\d+$/.test(words[words.length - 1] as string)) words.pop();
  return words;
}

export function isSensitiveKey(key: string): boolean {
  if (!SENSITIVE_KEY_PREFILTER.test(key)) return false;
  const words = keyWords(key);
  if (words.length === 0) return false;
  const normalized = words.join('');
  if (NON_SECRET_KEYS.has(normalized)) return false;
  if (SENSITIVE_EXACT_KEYS.has(normalized)) return true;
  const last = words[words.length - 1] as string;
  if (SENSITIVE_LAST_WORDS.has(last)) return true;
  if (words.length >= 2 && SENSITIVE_LAST_PAIRS.has(`${words[words.length - 2]} ${last}`)) {
    return true;
  }
  return false;
}

/**
 * 敏感 key 的值是數字（或物件陣列，D003 第 19 項）時是否不整段遮
 * （T025：最後一詞是複數，例如 `tokens`、`apiKeys`）
 */
export function keepsNumericValue(key: string): boolean {
  const words = keyWords(key);
  return PLURAL_LAST_WORDS.has(words[words.length - 1] ?? '');
}

/** T034：物件陣列裡要遮的欄位名（整個名稱完全相等，區分大小寫） */
export const ARRAY_VALUE_FIELD = 'value';

/** T034：父 key 是這些時，物件陣列元素的 `value` 字串欄位要遮（`tokens` 不算：LLM 斷詞結果常見 `value`） */
const ARRAY_VALUE_LAST_WORDS: ReadonlySet<string> = new Set(['secrets', 'passwords']);
const ARRAY_VALUE_LAST_PAIRS: ReadonlySet<string> = new Set([
  'api keys',
  'access keys',
  'private keys',
  'secret keys',
]);

/**
 * 父 key 的物件陣列是否要遮元素的 `value` 字串欄位（T034，K8s／Vault 式 `secrets:[{name, value}]`）。
 * 只看父 key 的最後一詞（`secrets`、`passwords`）或最後兩詞（`api keys` 等）。
 */
export function redactsArrayValueField(key: string): boolean {
  const words = keyWords(key);
  const last = words[words.length - 1] ?? '';
  if (ARRAY_VALUE_LAST_WORDS.has(last)) return true;
  return words.length >= 2 && ARRAY_VALUE_LAST_PAIRS.has(`${words[words.length - 2]} ${last}`);
}

// ─── Layer 1b：URL 查詢參數 ─────────────────────────────────────────

/** 只在 URL（與 form-urlencoded）生效的參數名，正規化後比對 */
export const URL_ONLY_SENSITIVE_PARAMS: ReadonlySet<string> = new Set(
  [
    'code',
    'sig',
    'key',
    'jwt',
    'x-amz-signature',
    'x-amz-credential',
    'x-amz-security-token',
    'x-goog-signature',
    'x-goog-credential',
  ].map(normalizeKey),
);

/** URL 參數名是否敏感：共用判斷＋URL 專用名單 */
export function isSensitiveUrlParam(name: string): boolean {
  return isSensitiveKey(name) || URL_ONLY_SENSITIVE_PARAMS.has(normalizeKey(name));
}

/**
 * URL 參數（query、fragment、`;jsessionid=` 這類 matrix 參數）：`[?&#;]name=value`。
 * `?&#` 前綴用 URL 專用名單判斷；`;` 前綴（matrix 參數、cookie 串）只用共用判斷（`status=fail;code=500` 保留）。
 * 值不含 `)`（stack trace 的 `(https://…?token=x)` 括號保留）、不含 `\`（被截斷 JSON 裡的 `\n` 之後不吞）。
 * 值至少 1 字（T025 第 4 輪）：空值本來就保留，不比對才能讓 `a;token="x"`、`a&password="x"` 交給文字參數規則。
 */
export const URL_PARAM_PATTERN = /([?&#;])([^=&#?;\s"'<>\\]+)=([^&#?;\s"'<>)\\]+)/g;

/**
 * 一般文字裡的 `name=value`、`name: value`（例如 console 的 `token=abc`、`password: hunter2`）。
 * 不是 URL，所以只用共用判斷，不套 `code`、`key` 這類 URL 專用名單（避免 `error code=500` 被誤殺）。
 * T025：分成「頭」（TEXT_PARAM_HEAD：名稱＋分隔＋認證方案）與「值」（TEXT_PARAM_VALUE，sticky）兩段，
 * 由 redactor.ts 的掃描迴圈先比對頭；只有要遮（或 percent 解碼後要遮）時才吃掉值，
 * 非敏感 key 不吃值，`Error: token=abc`、`msg: "… password: x"` 裡面的參數照樣掃得到（第 2 輪退件第 1 點）。
 * - name 前面只能是行首或 TEXT_PARAM_PREFIX 的字元（lookbehind，不吃掉前綴）：
 *   空白、`(`、`{`、`,`、引號 `"`、`'`、`` ` ``（第 3 輪：`msg: "token=x"`、`('password=x')`）、
 *   `[`、`;`、`|`、`&`、`>`（第 3 輪：`[token=x]`、`a|password=x`、`a->token=x`）。
 *   不收 `:`、`=`、`.`、`/`：這些字元可以出現在不含引號的值裡，收了會讓值和下一個頭重疊（重掃、平方級）。
 *   `$password: String!` 的 `$` 不算；JSON 的 `"password":"x"` 名稱後面緊接引號，不符合分隔，不會被文字規則處理。
 * - 分隔：`:` 前不可有空白、後面最多 1 個空白（`ok ? token : x` 的三元運算子不算）；`=` 前後各最多 1 個空白。
 *   T034：名稱前一字是 `&`、`;` 且 `=` 緊貼名稱時，`=` 後面不可接空白：`?a=1&token= 200 OK` 的 `200` 不是值。
 *   例外：`=` 後的空白接著引號或 `[` 時仍算值（`a&token= "x"`、`a&token= [s1, s2]`）。
 *   `=` 前有空白（`a;token = abc`、`x=1;password = hunter2;`）和 F1 可分辨，照舊算值（第 2 輪退件）。
 *   lookbehind 往回只掃過名稱本身（前綴字元都不是名稱字元）；前面先用 `(?==)` 擋住，
 *   名稱回溯時（後面不是 `=`）不跑 lookbehind，否則長名稱（`eyJ-` × 5 萬）會變平方級。
 * - T034：Python dict 的 `'name': value`（單引號包住名稱、`:` 前不可空白、後面最多 1 個空白），第 6～7 組。
 *   雙引號名稱不收（JSON 由 Layer 2 處理）。
 */
const TEXT_PARAM_HEAD =
  String.raw`(?:^|(?<=[\s({,"'` +
  '`' +
  String.raw`\[;|&>]))(?:([A-Za-z_][\w.-]*)(:[ \t]?|[ \t]=[ \t]?|(?==)(?<![&;][A-Za-z_][\w.-]*)=[ \t]?|=(?:[ \t](?=\\?["'` +
  '`' +
  String.raw`\[]))?)` +
  String.raw`|'([A-Za-z_][\w.-]*)'(:[ \t]?))`;

/**
 * 認證方案（sticky，只在 key 敏感時從頭的結尾比；T025 第 4 輪移出 TEXT_PARAM_HEAD）：
 * `Authorization: Bearer xxx`、`auth=basic xxx` 遮的是後面的憑證。Bearer／Basic／Digest／Negotiate／Token，不分大小寫。
 * 方案字後面接 `=`、`:` 就不是方案（`Authorization: token = abc` 的 `token` 是另一個 key）。
 */
export const TEXT_AUTH_SCHEME = /(?:bearer|basic|digest|negotiate|token)[ \t]+(?![ \t=:])/iy;

/**
 * 一般文字參數的值（sticky，從頭或認證方案的結尾開始比）：`\"…\"`（JSON 字串裡跳脫過的引號，GraphQL query
 * 就是這種）、`"…"`、`'…'`、`` `…` ``、`[…]`（各最多 512 字、不跨行），或不含引號的一段字。
 * 不含引號的值不可用 `=`、`:` 開頭（`token == null` 不當成值），也不含 `(){}`、`]`、`|`、`,`、`;`、`&`、`>`、
 * 引號、空白——這些涵蓋「頭」可用的前綴字元，所以值和下一個頭不重疊，掃描維持線性。
 * `[…]`（第 4 輪）連括號整段算值（`token: []` 當空值保留、`password: [a, b]` 整段遮）；括號內不可再有 `[`、`]`，
 * 所以掃描最遠到下一個括號。沒有對應的 `]` 時，`[` 只可當不含引號值的第一個字，後面不可再有 `[`。
 * T034：Laravel Sanctum 的 `id|40 字`（`|` 前最多 10 位數、後面至少 20 個英數）整段算值；
 * 值裡最多只有這一個 `|`（後段不含 `|`），所以值和下一個頭的重疊最多一段，仍是線性。一般的 `a|b` 不變。
 */
export const TEXT_PARAM_VALUE =
  /\\"[^"\\\r\n]{1,512}\\"|"[^"\\\r\n]{1,512}"|'[^'\\\r\n]{1,512}'|`[^`\\\r\n]{1,512}`|\[[^[\]\r\n]{0,512}\]|\d{1,10}\|[A-Za-z0-9]{20}[^&#?;,\s"'`<>(){}\\[\]|]*|(?:[^&#?;,\s"'`<>(){}\\=:\]|][^&#?;,\s"'`<>(){}\\[\]|]*)?/y;

/**
 * 值其實是另一個 key（sticky，從值的開頭比）：名稱後面接「空白＋`=`」或「`:`＋空白」，
 * 例如 `Authorization: token = abc`、`Authorization: token: abc`。
 * T034：名稱緊接 `=` 再緊接引號（含 `\"`）也算，例如 Rails 的 `Authorization: Token token="abc"`。
 * 沒有空白的 `token=abc`、`a:b` 仍算值（整段遮）；base64 的 `dXNlcg==` 結尾 `=` 也因此不會被當成 key。
 */
export const TEXT_VALUE_IS_KEY = /[A-Za-z_][\w.-]*(?:[ \t]=|:[ \t]|=\\?["'`])/y;

/**
 * URL 參數（含值）與一般文字參數的頭合併成一個正則，從左到右掃。
 * 第 1～3 組是 URL 參數（前綴、名稱、值），第 4～5 組是一般文字參數（名稱、分隔），
 * 第 6～7 組是 Python dict 寫法（名稱、分隔；T034）。
 */
export const PARAM_PATTERN = new RegExp(`${URL_PARAM_PATTERN.source}|${TEXT_PARAM_HEAD}`, 'g');

/** 值的例外：這些值保留，讓 AI 分得出「空值」和「有值但被遮」 */
export const KEEP_LITERAL_VALUES: ReadonlySet<string> = new Set(['', 'null', 'true', 'false']);

/** T025：一般文字參數額外保留的值（不分大小寫）：未定義與狀態詞，例如 `password: required` */
const TEXT_KEEP_WORDS: ReadonlySet<string> = new Set([
  'undefined',
  'required',
  'invalid',
  'missing',
  'expired',
  'empty',
  // 第 2 輪：狀態句（`password: changed successfully`、`session: started`、`otp: sent`）
  'changed',
  'updated',
  'started',
  'sent',
  // T034：Python 的 None／True／False（不分大小寫比對，`true`、`false` 在一般文字也一併保留）
  'none',
  'true',
  'false',
  // T034：表單提示文字（`password: at least 8`、`Password: min 8 characters`）。固定清單，要加先回報
  'at',
  'must',
  'should',
  'is',
  'min',
  'max',
  'minimum',
  'maximum',
  'too',
  'not',
]);

/**
 * 一般文字參數（`name: value`、`name=value`）的值是否保留（T025）：
 * KEEP_LITERAL_VALUES、空陣列 `[]`、TEXT_KEEP_WORDS、全是 `*` 的遮罩字樣（`********`）、
 * `$password` 這種變數參照（GraphQL、shell），以及複數 key 的數字值（`tokens: 1234`）。
 */
/** fetch 的 `credentials` 選項值：只在 key 是 `credentials` 時保留（第 3 輪：`password: include` 照遮） */
const FETCH_CREDENTIALS_VALUES: ReadonlySet<string> = new Set(['include', 'same-origin', 'omit']);

export function keepTextParamValue(name: string, value: string): boolean {
  return (
    KEEP_LITERAL_VALUES.has(value) ||
    value === '[]' ||
    (FETCH_CREDENTIALS_VALUES.has(value.toLowerCase()) && normalizeKey(name) === 'credentials') ||
    TEXT_KEEP_WORDS.has(value.toLowerCase()) ||
    /^\*+$/.test(value) ||
    /^\$[A-Za-z_]\w*$/.test(value) ||
    (/^\d+(?:\.\d+)?$/.test(value) && keepsNumericValue(name))
  );
}

// ─── Layer 3：個資 ─────────────────────────────────────────────────

/**
 * Email。長度有上限，避免對抗性字串造成回溯爆炸；
 * `logo@2x.png`、`image@1.5x.png` 這類 Retina 圖片檔名，與 `pkg@1.0.0-alpha.beta` 這類版本號排除
 * （@ 後面是「數字.數字」開頭就不算；`@163.com` 這種純數字第一段網域仍算）。
 */
export const EMAIL_PATTERN =
  /(?<![A-Za-z0-9._%+-])[A-Za-z0-9._%+-]{1,64}@(?!\d+x\.|\d+\.\d)[A-Za-z0-9-]{1,63}(?:\.[A-Za-z0-9-]{1,63}){0,8}\.[A-Za-z]{2,24}(?![A-Za-z0-9-])/g;

/**
 * 信用卡候選：13～19 碼，允許單一空白或 `-` 分組。
 * 前後不可緊鄰英數字，也不可是「英數字＋`-`／`.`」或「數字＋`,`」（排除 UUID 尾段、小數、
 * 長數字串的一部分；CSV 的 `Amy,4242…` 仍算），之後再檢查前綴與 Luhn。
 */
export const CARD_CANDIDATE_PATTERN =
  /(?<![0-9A-Za-z]|[0-9A-Za-z][-.]|\d,)(?:\d[ -]?){12,18}\d(?![0-9A-Za-z]|[-.][0-9A-Za-z]|,\d)/g;

/** 常見發卡前綴：4、51–55、2221–2720、34／37、6011／65、35、30／36／38、62 */
export function hasCardPrefix(digits: string): boolean {
  if (digits.startsWith('4')) return true;
  const two = Number(digits.slice(0, 2));
  const four = Number(digits.slice(0, 4));
  if (two >= 51 && two <= 55) return true;
  if (four >= 2221 && four <= 2720) return true;
  if (two === 34 || two === 37) return true;
  if (digits.startsWith('6011') || two === 65) return true;
  if (two === 35) return true;
  if (two === 30 || two === 36 || two === 38) return true;
  if (two === 62) return true;
  return false;
}

/** Luhn 檢查碼 */
export function passesLuhn(digits: string): boolean {
  let sum = 0;
  let double = false;
  for (let i = digits.length - 1; i >= 0; i--) {
    let d = digits.charCodeAt(i) - 48;
    if (double) {
      d *= 2;
      if (d > 9) d -= 9;
    }
    sum += d;
    double = !double;
  }
  return sum % 10 === 0;
}

/** 候選字串是否為信用卡號：長度、前綴、Luhn 三者都要符合 */
export function isCardNumber(candidate: string): boolean {
  const digits = candidate.replace(/[ -]/g, '');
  if (digits.length < 13 || digits.length > 19) return false;
  return hasCardPrefix(digits) && passesLuhn(digits);
}

// ─── Layer 4：自訂黑名單 ────────────────────────────────────────────

/** 黑名單項目最短長度，短於此忽略 */
export const CUSTOM_MIN_LENGTH = 2;

/** 把使用者的黑名單編成一個不分大小寫的正則；沒有有效項目時回傳 null */
export function compileBlacklist(items: readonly string[]): RegExp | null {
  const terms = [...new Set(items.map((item) => item.trim()))]
    .filter((item) => item.length >= CUSTOM_MIN_LENGTH)
    // 長的優先，避免短詞先吃掉長詞的一部分
    .sort((a, b) => b.length - a.length)
    .map((item) => item.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'));
  if (terms.length === 0) return null;
  return new RegExp(terms.join('|'), 'gi');
}
