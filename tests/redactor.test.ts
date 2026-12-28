// 遮蔽引擎（T007）：回歸樣本逐筆跑（漏網 0、誤殺 0）＋驗收條件逐項＋效能
import { beforeAll, describe, expect, it } from 'vitest';
import samplesJson from './fixtures/redaction-samples.json';
import {
  countRedactionTags,
  createRedactor,
  redactHeaders,
  redactText,
} from '../src/core/redactor.ts';
import {
  isSensitiveKey,
  isCardNumber,
  KEY_PATTERN_RULES,
  keepsNumericValue,
  NON_SECRET_KEYS,
  SENSITIVE_EXACT_KEYS,
  SENSITIVE_KEY_PREFILTER,
  SENSITIVE_LAST_PAIRS,
  SENSITIVE_LAST_WORDS,
} from '../src/core/redactionRules.ts';
import type { BugPackPayload, NetworkEvent, TimelineEvent } from '../src/types/index.ts';

type SampleField =
  | 'url'
  | 'requestBody'
  | 'responseBody'
  | 'console'
  | 'stack'
  | 'header'
  | 'input'
  | 'click';

interface Sample {
  id: string;
  field: SampleField;
  input: string;
  mustRedact: string[];
  mustKeep: string[];
  settings?: { redactPii?: boolean; customBlacklist?: string[] };
}

const samples = samplesJson as Sample[];
const FIELDS: readonly SampleField[] = [
  'url',
  'requestBody',
  'responseBody',
  'console',
  'stack',
  'header',
  'input',
  'click',
];

// 樣本裡的廠商金鑰用 `~~` 切開，避免 repo 被 secret scanning／push protection 擋下；測試時接回來
const strip = (text: string): string => text.replaceAll('~~', '');

const DEFAULT_OPTS = { redactPii: true, customBlacklist: [] as string[] };

function basePayload(events: TimelineEvent[], extra: Partial<BugPackPayload> = {}): BugPackPayload {
  return {
    url: 'https://app.example.test/page',
    viewport: '1280x720',
    userAgent: 'test',
    mode: 'dashcam',
    durationSec: 10,
    promptPreset: 'generic',
    events,
    redactionSummary: { totalRedacted: 0, breakdown: {} },
    estimatedTokens: 0,
    lateInjection: false,
    notCaptured: [],
    dropped: { quota: 0, expired: 0 },
    ...extra,
  };
}

function network(extra: Partial<NetworkEvent>): NetworkEvent {
  return {
    id: 'n1',
    type: 'network',
    timestamp: 1,
    method: 'POST',
    url: 'https://api.example.test/v1',
    status: 500,
    durationMs: 12,
    isFailed: true,
    ...extra,
  };
}

function splitHeader(line: string): [string, string] {
  const idx = line.indexOf(': ');
  return [line.slice(0, idx), line.slice(idx + 2)];
}

function buildEvent(field: SampleField, input: string): TimelineEvent {
  switch (field) {
    case 'url':
      return network({ method: 'GET', url: input });
    case 'requestBody':
      return network({ requestBody: input });
    case 'responseBody':
      return network({ responseBody: input });
    case 'header': {
      const [name, value] = splitHeader(input);
      return network({ requestHeaders: { [name]: value } });
    }
    case 'console':
      return { id: 'c1', type: 'console', timestamp: 1, level: 'error', message: input, count: 1 };
    case 'stack':
      return {
        id: 'c1',
        type: 'console',
        timestamp: 1,
        level: 'error',
        message: 'Error',
        stack: input,
        count: 1,
      };
    case 'input':
      return { id: 'i1', type: 'input', timestamp: 1, selector: '#field', value: input };
    case 'click':
      return { id: 'k1', type: 'click', timestamp: 1, selector: 'button', text: input };
  }
}

function extract(field: SampleField, input: string, event: TimelineEvent): string {
  const record = event as unknown as Record<string, unknown>;
  switch (field) {
    case 'url':
      return record['url'] as string;
    case 'header': {
      const [name] = splitHeader(input);
      return (record['requestHeaders'] as Record<string, string>)[name] as string;
    }
    case 'console':
      return record['message'] as string;
    case 'input':
      return record['value'] as string;
    case 'click':
      return record['text'] as string;
    default:
      return record[field] as string;
  }
}

/** 透過 createRedactor 跑一筆樣本，回傳原始輸入值與遮蔽後的值 */
function runSample(sample: Sample): { input: string; output: string } {
  const input = strip(sample.input);
  const redact = createRedactor({
    redactPii: sample.settings?.redactPii ?? true,
    customBlacklist: sample.settings?.customBlacklist ?? [],
  });
  const { payload } = redact(basePayload([buildEvent(sample.field, input)]));
  return { input, output: extract(sample.field, input, payload.events[0] as TimelineEvent) };
}

const isTrap = (sample: Sample): boolean => sample.id.startsWith('fp-');

describe('回歸樣本集', () => {
  it('樣本 ≥ 200 筆、誤殺陷阱 ≥ 60 筆、id 不重複、欄位合法', () => {
    expect(samples.length).toBeGreaterThanOrEqual(200);
    expect(samples.filter(isTrap).length).toBeGreaterThanOrEqual(60);
    expect(new Set(samples.map((s) => s.id)).size).toBe(samples.length);
    for (const sample of samples) {
      expect(FIELDS, sample.id).toContain(sample.field);
      expect(Array.isArray(sample.mustRedact) && Array.isArray(sample.mustKeep), sample.id).toBe(true);
      // 陷阱樣本只能有「要保留」的內容
      if (isTrap(sample)) expect(sample.mustRedact, sample.id).toEqual([]);
    }
  });

  it('涵蓋任務單要求的類別', () => {
    const ids = samples.map((s) => s.id);
    const has = (prefix: string): boolean => ids.some((id) => id.startsWith(prefix));
    for (const prefix of ['l1-jwt', 'l1-bearer', 'l1-stripe', 'l1-openai', 'l1-anthropic', 'l1-aws',
      'l1-github', 'l1-google', 'l1-slack', 'hdr-', 'l1b-fragment', 'l1b-amz', 'l2-nested',
      'l2-array', 'l2-truncated', 'l2-form', 'l2-graphql', 'l2-console', 'l3-pii-off', 'l4-custom']) {
      expect(has(prefix), prefix).toBe(true);
    }
    expect(samples.some((s) => s.settings?.redactPii === false)).toBe(true);
    expect(samples.some((s) => (s.settings?.customBlacklist?.length ?? 0) > 0)).toBe(true);
  });

  it('每個排除清單項目都有樣本覆蓋', () => {
    const allInputs = samples.map((s) => s.input.toLowerCase().replace(/[_-]/g, '')).join('\n');
    for (const key of NON_SECRET_KEYS) expect(allInputs, key).toContain(key);
  });

  it.each(samples.map((s) => [s.id, s] as const))('%s', (_id, sample) => {
    const { input, output } = runSample(sample);
    for (const secret of sample.mustRedact) {
      expect(output, `漏網：${secret}`).not.toContain(strip(secret));
    }
    for (const keep of sample.mustKeep) {
      expect(output, `誤殺：${keep}`).toContain(strip(keep));
    }
    const before = countRedactionTags(input).totalRedacted;
    const after = countRedactionTags(output).totalRedacted;
    if (sample.mustRedact.length > 0) {
      expect(after, '應新增至少一個標籤').toBeGreaterThan(before);
    } else {
      // 不該遮的樣本：不可多出任何標籤
      expect(after, '誤殺：多出標籤').toBe(before);
    }
  });
});

describe('Layer 2 key 判斷', () => {
  it('效能預篩涵蓋所有敏感清單項目（預篩不可讓任何一項漏掉）', () => {
    const all = [
      ...SENSITIVE_EXACT_KEYS,
      ...SENSITIVE_LAST_WORDS,
      ...[...SENSITIVE_LAST_PAIRS].map((pair) => pair.replace(' ', '')),
    ];
    for (const item of all) expect(SENSITIVE_KEY_PREFILTER.test(item), item).toBe(true);
  });

  it.each(['accessToken', 'ACCESS_TOKEN', 'refresh_token', 'id_token', 'csrfToken', 'sessionId',
    'session_id', 'userPassword', 'apiKey', 'api_key', 'x-api-key', 'APIKey', 'client_secret',
    'credit_card', 'cardNumber', 'auth', 'Authorization', 'set-cookie', 'otp', 'passphrase',
    'Access-Token', 'X-Amz-Security-Token', 'password_confirmation', 'password2',
    'token_1'])('%s → 遮', (key) => {
    expect(isSensitiveKey(key)).toBe(true);
  });

  it.each(['maxTokens', 'tokenCount', 'tokenType', 'sessionTimeout', 'tokenizer', 'passwordHint',
    'keyboard', 'keyCode', 'primaryKey', 'sortKey', 'author', 'authorId', 'oauth', 'publicKey',
    'keyId', 'sessions', 'secretariat', 'passwordless', 'key', 'code', 'nextPageToken',
    'page_token', 'cancelToken', ''])('%s → 不遮', (key) => {
    expect(isSensitiveKey(key)).toBe(false);
  });
});

describe('驗收條件逐項', () => {
  it('accessToken／ACCESS_TOKEN／sessionId／session_id／csrfToken 被遮；計數類 key 與空值保留', () => {
    const body = JSON.stringify({
      accessToken: 'a1',
      ACCESS_TOKEN: 'a2',
      sessionId: 'a3',
      session_id: 'a4',
      csrfToken: 'a5',
      maxTokens: 4096,
      tokenCount: 12,
      tokenType: 'bearer',
      sessionTimeout: 30,
      password: null,
      token: '',
      auth: false,
      session: true,
    });
    const { text, counts } = redactText(body, DEFAULT_OPTS);
    const parsed = JSON.parse(text) as Record<string, unknown>;
    for (const key of ['accessToken', 'ACCESS_TOKEN', 'sessionId', 'session_id', 'csrfToken']) {
      expect(parsed[key], key).toBe('[REDACTED_FIELD]');
    }
    expect(parsed).toMatchObject({
      maxTokens: 4096,
      tokenCount: 12,
      tokenType: 'bearer',
      sessionTimeout: 30,
      password: null,
      token: '',
      auth: false,
      session: true,
    });
    expect(counts).toEqual({ FIELD: 5 });
  });

  it('URL 參數 X-Amz-Security-Token、Access-Token 被遮；header Proxy-Authorization、X-CSRF-Token 被遮', () => {
    const url = 'https://s3.example.test/f?X-Amz-Security-Token=AAA111&Access-Token=BBB222&page=1';
    const { text } = redactText(url, DEFAULT_OPTS);
    expect(text).toBe(
      'https://s3.example.test/f?X-Amz-Security-Token=[REDACTED_PARAM]&Access-Token=[REDACTED_PARAM]&page=1',
    );
    const headers = redactHeaders({
      'Proxy-Authorization': 'Basic abc',
      'X-CSRF-Token': 'csrf1',
      'Content-Type': 'application/json',
    });
    expect(headers).toEqual({
      'Proxy-Authorization': '[REDACTED_HEADER]',
      'X-CSRF-Token': '[REDACTED_HEADER]',
      'Content-Type': 'application/json',
    });
  });

  it('被截斷、無法 JSON.parse 的 body 中 "password":"abc 結尾也被遮', () => {
    const { text, counts } = redactText('{"user":"bob","password":"abc', DEFAULT_OPTS);
    expect(text).toBe('{"user":"bob","password":"[REDACTED_FIELD]');
    expect(counts).toEqual({ FIELD: 1 });
  });

  it('fragment 的 access_token 被遮', () => {
    const { text } = redactText('https://a.test/cb#access_token=xyz&state=1', DEFAULT_OPTS);
    expect(text).toBe('https://a.test/cb#access_token=[REDACTED_PARAM]&state=1');
  });

  it('countRedactionTags 對混合文字計數正確（含 INPUT、HEADER）', () => {
    const text = [
      'a [REDACTED_INPUT] b [REDACTED_HEADER] [REDACTED_HEADER]',
      '[REDACTED_JWT][REDACTED_TOKEN] [REDACTED_API_KEY] [REDACTED_AWS_KEY] [REDACTED_GH_TOKEN]',
      '[REDACTED_PARAM] [REDACTED_FIELD] [REDACTED_FIELD] [REDACTED_EMAIL] [REDACTED_CARD]',
      '[REDACTED_CUSTOM] [REDACTED_UNKNOWN] [REDACTED_jwt] REDACTED_EMAIL [REDACTED_EMAIL',
    ].join('\n');
    expect(countRedactionTags(text)).toEqual({
      totalRedacted: 14,
      breakdown: {
        INPUT: 1,
        HEADER: 2,
        JWT: 1,
        TOKEN: 1,
        API_KEY: 1,
        AWS_KEY: 1,
        GH_TOKEN: 1,
        PARAM: 1,
        FIELD: 2,
        EMAIL: 1,
        CARD: 1,
        CUSTOM: 1,
      },
    });
    expect(countRedactionTags('nothing here')).toEqual({ totalRedacted: 0, breakdown: {} });
  });

  it('redactText 的 breakdown 依種類計數', () => {
    const jwt = 'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.abcDEF123';
    const input = `user a@b.io paid with 4111111111111111 via https://x.test/?token=t1 jwt ${jwt} acme`;
    const { counts } = redactText(input, { redactPii: true, customBlacklist: ['acme'] });
    expect(counts).toEqual({ EMAIL: 1, CARD: 1, PARAM: 1, JWT: 1, CUSTOM: 1 });
  });
});

describe('不重複遮、不重複計數', () => {
  it('已是標籤的內容再跑一次：輸出不變、counts 為空', () => {
    const first = redactText(
      '{"password":"x","note":"mail a@b.io Bearer abcdef1234567890abcd"}',
      DEFAULT_OPTS,
    );
    expect(first.counts).toEqual({ FIELD: 1, EMAIL: 1, TOKEN: 1 });
    const second = redactText(first.text, DEFAULT_OPTS);
    expect(second.text).toBe(first.text);
    expect(second.counts).toEqual({});
  });

  it('原本就有的 [REDACTED_INPUT]／[REDACTED_HEADER] 不被換掉、不計入新增', () => {
    const { text, counts } = redactText(
      '{"password":"[REDACTED_INPUT]","Authorization":"[REDACTED_HEADER]"}',
      DEFAULT_OPTS,
    );
    expect(text).toBe('{"password":"[REDACTED_INPUT]","Authorization":"[REDACTED_HEADER]"}');
    expect(counts).toEqual({});
  });

  it('自訂黑名單含 REDACTED、標籤種類字樣也不會破壞標籤', () => {
    const { text } = redactText('token=abc123 [REDACTED_EMAIL]', {
      redactPii: true,
      customBlacklist: ['REDACTED', 'EMAIL', 'PARAM', '[REDACTED_EMAIL]'],
    });
    expect(text).toBe('token=[REDACTED_PARAM] [REDACTED_EMAIL]');
  });
});

describe('createRedactor', () => {
  const events: TimelineEvent[] = [
    { id: 'k1', type: 'click', timestamp: 1, selector: '#a@b.io', text: 'mail me@x.io' },
    { id: 'i1', type: 'input', timestamp: 2, selector: 'input', value: '[REDACTED_INPUT]' },
    {
      id: 'v1',
      type: 'navigation',
      timestamp: 3,
      from: 'https://a.test/?token=f1',
      to: 'https://a.test/#access_token=t2',
    },
    {
      id: 'c1',
      type: 'console',
      timestamp: 4,
      level: 'error',
      message: 'boom a@b.io',
      stack: 'at x (https://a.test/?api_key=k9)',
      count: 1,
    },
    network({
      id: 'n1',
      method: 'POST',
      url: 'https://api.test/?sig=s1',
      requestHeaders: { Authorization: 'Bearer zzz', 'X-Note': 'hi c@d.io' },
      requestBody: '{"password":"p"}',
      responseBody: '{"token":"t"}',
      networkErrorNote: 'failed for e@f.io',
    }),
  ];

  it('回傳新物件、不改動輸入（深度凍結也不會丟錯）', () => {
    const input = basePayload(events, { url: 'https://a.test/?code=c1', userNote: 'me@x.io' });
    const snapshot = structuredClone(input);
    const deepFreeze = (value: unknown): void => {
      if (value && typeof value === 'object') {
        Object.freeze(value);
        for (const inner of Object.values(value)) deepFreeze(inner);
      }
    };
    deepFreeze(input);
    const { payload } = createRedactor(DEFAULT_OPTS)(input);
    expect(input).toEqual(snapshot);
    expect(payload).not.toBe(input);
    expect(payload.events).not.toBe(input.events);
    payload.events.forEach((event, i) => expect(event).not.toBe(input.events[i]));
  });

  it('走訪所有指定欄位；userNote、id、type、method、status 不遮', () => {
    const input = basePayload(events, { url: 'https://a.test/?code=c1', userNote: 'me@x.io token=abc' });
    const { payload, summary } = createRedactor(DEFAULT_OPTS)(input);
    expect(payload.url).toBe('https://a.test/?code=[REDACTED_PARAM]');
    expect(payload.userNote).toBe('me@x.io token=abc');
    const [click, inputEv, nav, consoleEv, net] = payload.events as unknown as [
      Record<string, unknown>,
      Record<string, unknown>,
      Record<string, unknown>,
      Record<string, unknown>,
      Record<string, unknown>,
    ];
    expect(click).toMatchObject({ id: 'k1', type: 'click', selector: '#[REDACTED_EMAIL]', text: 'mail [REDACTED_EMAIL]' });
    expect(inputEv['value']).toBe('[REDACTED_INPUT]');
    expect(nav).toMatchObject({
      from: 'https://a.test/?token=[REDACTED_PARAM]',
      to: 'https://a.test/#access_token=[REDACTED_PARAM]',
    });
    expect(consoleEv).toMatchObject({
      message: 'boom [REDACTED_EMAIL]',
      stack: 'at x (https://a.test/?api_key=[REDACTED_PARAM])',
    });
    expect(net).toMatchObject({
      id: 'n1',
      type: 'network',
      method: 'POST',
      status: 500,
      url: 'https://api.test/?sig=[REDACTED_PARAM]',
      requestHeaders: { Authorization: '[REDACTED_HEADER]', 'X-Note': 'hi [REDACTED_EMAIL]' },
      requestBody: '{"password":"[REDACTED_FIELD]"}',
      responseBody: '{"token":"[REDACTED_FIELD]"}',
      networkErrorNote: 'failed for [REDACTED_EMAIL]',
    });
    // 摘要：只數會輸出的欄位（不含 requestHeaders、userNote），原本就有的 INPUT 也算實際輸出
    expect(summary).toEqual({
      totalRedacted: 12,
      breakdown: { PARAM: 5, EMAIL: 4, INPUT: 1, FIELD: 2 },
    });
  });

  it('redactPii: false 時不遮 Email，但金鑰與 key 照遮', () => {
    const { payload } = createRedactor({ redactPii: false, customBlacklist: [] })(
      basePayload([network({ requestBody: '{"email":"a@b.io","password":"p"}' })]),
    );
    expect((payload.events[0] as NetworkEvent).requestBody).toBe(
      '{"email":"a@b.io","password":"[REDACTED_FIELD]"}',
    );
  });
});

describe('Layer 3 信用卡判斷', () => {
  it.each([
    ['4111111111111111', true],
    ['4111 1111 1111 1111', true],
    ['378282246310005', true],
    ['4111111111111112', false],
    ['9111111111111110', false],
    ['411111111111', false],
  ] as const)('%s → %s', (candidate, expected) => {
    expect(isCardNumber(candidate)).toBe(expected);
  });
});

describe('效能', () => {
  // T020：原本是固定 500ms 門檻，機器忙時偶發失敗（實測 507ms）。
  // 改成與「同長度、無敏感字的基準字串」比時間比值：機器慢時基準也一起變慢，比值不受機器速度影響。
  // 目的是抓災難性／平方級回溯（比值會到數百倍以上）；目前正常輸入的比值最高約 11 倍（5 萬個 URL 的 JSON）。
  // 第 1 輪退件：基準也是用 redactText 量的，若回歸讓「一般字元」也平方級變慢，基準會跟著爆、比值看不出來，
  // 所以另加絕對上限 ABSOLUTE_MAX_MS。現在最慢的正常輸入閒置時約 260ms，機器忙 3～4 倍也碰不到 5000ms；
  // 1MB 文字上的平方級回溯則是數十秒。
  const MAX_RATIO = 50;
  const ABSOLUTE_MAX_MS = 5_000;
  /** 第一次就超過比值上限這麼多倍，視為真的爆炸，不重量（避免爆炸時多等一倍時間） */
  const NO_RETRY_FACTOR = 10;
  /** 基準只有零點幾毫秒時計時解析度不夠，給一個最低上限（災難性回溯仍遠超過） */
  const MIN_LIMIT_MS = 50;
  /** 一個案例連續量很多段輸入時的逾時：CI 機器較慢，總時間會超過預設 5 秒；快慢由上面兩道上限把關，不靠逾時 */
  const LOOP_TIMEOUT_MS = 60_000;
  const LOG_LINE =
    'GET /api/v1/items?page=2 failed with status 500 for user 42 at 2026-11-30T10:00:00Z; retrying. ';
  const PLAIN_PROSE = 'The quick brown fox jumps over the lazy dog while nothing happens here. ';
  const fill = (unit: string, length: number): string =>
    unit.repeat(Math.ceil(length / unit.length)).slice(0, length);

  const timeIt = (text: string): number => {
    const start = performance.now();
    redactText(text, { redactPii: true, customBlacklist: ['acme', 'globex'] });
    return performance.now() - start;
  };

  /** 同長度基準字串跑 3 次取中位數，乘上倍數 */
  const limitFor = (length: number, baselineUnit = LOG_LINE): number => {
    const base = fill(baselineUnit, length);
    const samples = [timeIt(base), timeIt(base), timeIt(base)].sort((a, b) => a - b);
    return Math.max(samples[1]! * MAX_RATIO, MIN_LIMIT_MS);
  };

  /**
   * 兩道檢查：
   * 1. 絕對上限（與基準無關）：先量目標，超過就直接失敗，連基準都不用量
   * 2. 比值上限：稍微超過時再量一次取較小值（排除單次 GC／排程停頓）；超過 10 倍以上直接失敗、不重量
   */
  const expectNoBlowup = (text: string, label: string, baselineUnit = LOG_LINE): void => {
    let ms = timeIt(text);
    expect(ms, `${label}：${ms.toFixed(1)}ms，絕對上限 ${ABSOLUTE_MAX_MS}ms`).toBeLessThan(ABSOLUTE_MAX_MS);
    const limit = limitFor(text.length, baselineUnit);
    if (ms >= limit && ms < limit * NO_RETRY_FACTOR) ms = Math.min(ms, timeIt(text));
    expect(ms, `${label}：${ms.toFixed(1)}ms，上限 ${limit.toFixed(1)}ms`).toBeLessThan(limit);
  };

  beforeAll(() => {
    // 暖身：先讓 JIT 編譯好，避免第一個案例吃到編譯時間
    for (let i = 0; i < 3; i += 1) timeIt(fill(LOG_LINE, 200_000));
  });

  it('1MB 一般文字不超過同長度純文字基準的 50 倍', () => {
    const text = LOG_LINE.repeat(Math.ceil((1024 * 1024) / LOG_LINE.length));
    expect(text.length).toBeGreaterThanOrEqual(1024 * 1024);
    expectNoBlowup(text, '1MB 一般文字', PLAIN_PROSE);
  });

  it('對抗性字串（10 萬個 a@、長串數字）各不超過基準 50 倍', { timeout: LOOP_TIMEOUT_MS }, () => {
    expectNoBlowup('a@'.repeat(100_000), 'a@');
    expectNoBlowup('1'.repeat(1024 * 1024), '長串數字');
    expectNoBlowup('4111 '.repeat(200_000), '4111 ');
    expectNoBlowup('"a":'.repeat(200_000), '"a":');
  });

  // 第 1 輪退件第 1 點：審查實測會平方級回溯的輸入
  it.each([
    ["'eyJ-' × 50000", 'eyJ-'.repeat(50_000)],
    ["('-eyJ'+'a'×20) × 20000", ('-eyJ' + 'a'.repeat(20)).repeat(20_000)],
    ["'-eyJaaaaaaaa' × 15000", '-eyJaaaaaaaa'.repeat(15_000)],
    ["'sk-' × 50000", 'sk-'.repeat(50_000)],
  ])('ReDoS 回歸：%s 不超過基準 50 倍', (name, text) => {
    expectNoBlowup(text, name);
  });

  // 第 2 輪退件第 1 點：多層 percent-encoding（重疊比對造成 Fibonacci 成長、單鏈過深 stack overflow）
  const layered = (k: number): string => {
    let out = '';
    for (let j = 0; j < k; j++) {
      const p = '25'.repeat(j);
      out += `x%${p}3D%${p}3Fb%${p}3Dv`;
    }
    return out;
  };
  const singleChain = (k: number): string => {
    let out = 'b=';
    for (let j = 0; j < k; j++) out += `b%${'25'.repeat(j)}3D`;
    return out + 'a'.repeat(100_000);
  };
  it.each([
    ['純文字 a=?b= 多層編碼 k=30', `a=?b=${layered(30)}`],
    ['URL ?a= 多層編碼 k=30', `https://x.test/?a=${layered(30)}`],
    ['單鏈 b= 400 層＋10 萬字', singleChain(400)],
    ['單鏈 b= 2000 層（原本會 stack overflow）', singleChain(2000)],
  ])('解碼爆炸回歸：%s 不超過基準 50 倍', (name, text) => {
    expectNoBlowup(text, name);
  });

  it('大量短字串的 JSON（10 萬個 key、20 萬個字串、5 萬個 URL）都不超過基準 50 倍', { timeout: LOOP_TIMEOUT_MS }, () => {
    expectNoBlowup(`{${Array.from({ length: 100_000 }, (_, i) => `"k${i}":1`).join(',')}}`, '10 萬個 key');
    expectNoBlowup(`[${Array(200_000).fill('"a"').join(',')}]`, '20 萬個字串');
    expectNoBlowup(`[${Array(50_000).fill('"https://x.test/?a=1&b=%41"').join(',')}]`, '5 萬個 URL');
  });

  it('跳脫內嵌 JSON 與無效 \\u 的對抗輸入都不超過基準 50 倍', { timeout: LOOP_TIMEOUT_MS }, () => {
    const escaped = '{\\"a\\":\\"' + 'x'.repeat(10) + '\\"},'; // 不在引號裡的跳脫 JSON
    expectNoBlowup(escaped.repeat(30_000), '跳脫 JSON');
    expectNoBlowup('"\\u12\\"'.repeat(100_000), '無效 \\u');
    expectNoBlowup('["{\\"a\\":\\"b\\"}",'.repeat(40_000), '陣列內跳脫 JSON');
    expectNoBlowup('"' + '\\"'.repeat(300_000), '連續跳脫引號');
    expectNoBlowup('a"b\\"c'.repeat(100_000), '混合引號');
  });

  // 每條規則的開頭字樣重複掃一遍（含各種分隔字元），任何一個都不超過基準 50 倍
  const PREFIXES = [
    'eyJ', 'eyJaaaaaaaaaa.', 'sk-', 'sk-ant-', 'sk_live_', 'pk_test_', 'rk_live_a', 'AKIA', 'ASIA',
    'ghp_', 'gho_', 'github_pat_', 'AIza', 'xoxb-', 'xoxp-1', 'Bearer ', 'bearer -', 'Bearer a',
    'a@', '@a', 'a.', 'a@b.', '1-', '1 ', '4111-', '1.', '1,', '?a=', '&a=', '#a=', ';a=', 'a=',
    ' a=', '(a=', '%', '%2', '"', '"a', '"a":', '"a":"', '{"a":', '{', '[', '\\"', '\\', '\\n',
    'http://', 'a://', 'a://b:', 'a://b:c', 'a:', '[REDACTED_', '[REDACTED_X]', 'password=',
    // T025 新規則
    '-----BEGIN PRIVATE KEY-----', '-----END PRIVATE KEY-----', 'ya29.', 'whsec_', 'npm_', 'glpat-',
    'hooks.slack.com/services/', 'password: ', 'password:', 'token: "', 'token: \\"', "token='",
    'token: `', '{token:', ',token=', 'auth: Bearer ',
  ];
  const SEPARATORS = ['', '-', '.', ' ', '_', 'a'];
  it('各規則開頭字樣重複（約 1MB 以內）都不超過基準 50 倍', { timeout: LOOP_TIMEOUT_MS }, () => {
    let worst = { ms: 0, text: '', name: '' };
    for (const prefix of PREFIXES) {
      for (const sep of SEPARATORS) {
        const unit = prefix + sep;
        const text = unit.repeat(Math.ceil(200_000 / unit.length));
        const ms = timeIt(text);
        if (ms > worst.ms) worst = { ms, text, name: JSON.stringify(unit) };
      }
    }
    // 只對最慢的一個與基準比（每個長度都約 20 萬字，差異不大）
    expectNoBlowup(worst.text, `最慢：${worst.name}`);
  });
});

describe('T025 遮蔽強化', () => {
  it('每個新樣式至少 1 筆漏網樣本＋1 筆誤殺陷阱', () => {
    const ids = samples.map((s) => s.id);
    const has = (prefix: string): boolean => ids.some((id) => id.startsWith(prefix));
    const pairs: Array<[string, string]> = [
      ['l1-pem', 'fp-pem'],
      ['l1-ya29', 'fp-ya29'],
      ['l1-whsec', 'fp-whsec'],
      ['l1-npm', 'fp-npm'],
      ['l1-glpat', 'fp-glpat'],
      ['l1-slack-webhook', 'fp-slack-docs'],
      ['l2-plural', 'fp-plural'],
      ['l2-text-', 'fp-text-'],
      ['l2-graphql-inline', 'fp-graphql-var'],
    ];
    for (const [redact, keep] of pairs) {
      expect(has(redact), redact).toBe(true);
      expect(has(keep), keep).toBe(true);
    }
  });

  it.each(['tokens', 'apiKeys', 'api_keys', 'secret_keys', 'secrets', 'passwords', 'access_keys',
    'privateKeys', 'userPasswords'])('複數 %s → 遮', (key) => {
    expect(isSensitiveKey(key)).toBe(true);
  });

  it.each(['keys', 'prompt_tokens', 'completion_tokens', 'cachedTokens', 'reasoning_tokens',
    'publicKeys', 'monkeys'])('%s → 不遮', (key) => {
    expect(isSensitiveKey(key)).toBe(false);
  });

  it('keepsNumericValue：只有複數最後一詞（tokens、secrets、passwords、keys）', () => {
    for (const key of ['tokens', 'max_completion_tokens', 'secrets', 'passwords', 'apiKeys', 'tokens_2']) {
      expect(keepsNumericValue(key), key).toBe(true);
    }
    for (const key of ['token', 'password', 'apiKey', 'credentials', 'tokenizer']) {
      expect(keepsNumericValue(key), key).toBe(false);
    }
  });

  it('複數 key：數字值保留（JSON、被截斷 JSON、一般文字），其他值照遮', () => {
    expect(redactText('{"max_completion_tokens":4096,"tokens":"t1"}', DEFAULT_OPTS).text).toBe(
      '{"max_completion_tokens":4096,"tokens":"[REDACTED_FIELD]"}',
    );
    expect(redactText('{"secrets":-1,"passwords":["p', DEFAULT_OPTS).text).toBe(
      '{"secrets":-1,"passwords":"[REDACTED_FIELD]"',
    );
    expect(redactText('tokens: 12 tokens: t12', DEFAULT_OPTS).text).toBe(
      'tokens: 12 tokens: [REDACTED_PARAM]',
    );
    // 複數 key 的數字若是卡號，仍由 Layer 3 遮
    expect(redactText('{"tokens":4111111111111111}', DEFAULT_OPTS).text).toBe(
      '{"tokens":"[REDACTED_CARD]"}',
    );
  });

  it('複數 key 的物件陣列往內逐欄判斷；混合陣列、空陣列、字串陣列、物件仍整段遮（D003 第 19 項）', () => {
    expect(redactText('{"tokens":[{"text":"hi","token":"t9"}]}', DEFAULT_OPTS).text).toBe(
      '{"tokens":[{"text":"hi","token":"[REDACTED_FIELD]"}]}',
    );
    for (const value of ['[{"a":1},"s"]', '[{"a":1},[2]]', '[]', '["s"]', '{"a":1}']) {
      expect(redactText(`{"secrets":${value}}`, DEFAULT_OPTS).text, value).toBe(
        '{"secrets":"[REDACTED_FIELD]"}',
      );
    }
    // 單數 key 的物件陣列照舊整段遮
    expect(redactText('{"token":[{"text":"hi"}]}', DEFAULT_OPTS).text).toBe(
      '{"token":"[REDACTED_FIELD]"}',
    );
    // 被截斷 JSON：`[` 後面不是 `{` 就整段遮
    expect(redactText('{"tokens":["a","b', DEFAULT_OPTS).text).toBe('{"tokens":"[REDACTED_FIELD]"');
  });

  it('一般文字 key: value 的各種寫法與輸出格式', () => {
    const cases: Array<[string, string]> = [
      ['password: hunter2', 'password: [REDACTED_PARAM]'],
      ['password:hunter2', 'password:[REDACTED_PARAM]'],
      ['secret = s1', 'secret = [REDACTED_PARAM]'],
      // 整段只有 `name=value` 時走 form-urlencoded（FIELD），所以前面加字
      ['set token="abc123"', 'set token="[REDACTED_PARAM]"'],
      ["token: 'abc123'", "token: '[REDACTED_PARAM]'"],
      ['token: `abc 123`', 'token: `[REDACTED_PARAM]`'],
      ['x(password: \\"hunter2\\")', 'x(password: \\"[REDACTED_PARAM]\\")'],
      ['{token: t1,password: p1}', '{token: [REDACTED_PARAM],password: [REDACTED_PARAM]}'],
      ['Authorization: Basic dXNlcg==', 'Authorization: Basic [REDACTED_PARAM]'],
      ['Authorization: Bearer abc', 'Authorization: Bearer [REDACTED_TOKEN]'],
      // 保留：變數宣告／參照、狀態詞、遮罩、空值、`==` 比較、冒號後超過 1 個空白
      ['query Q($password: String!)', 'query Q($password: String!)'],
      ['login(password: $pw)', 'login(password: $pw)'],
      ['token: EXPIRED', 'token: EXPIRED'],
      ['password: ***', 'password: ***'],
      ["token: ''", "token: ''"],
      ['token == null', 'token == null'],
      ['password:  spaced', 'password:  spaced'],
      // `.` 是名稱的一部分（最後一詞 password）：遮
      ['user.password: x1', 'user.password: [REDACTED_PARAM]'],
      ['a.password: x1', 'a.password: [REDACTED_PARAM]'],
      // key 前面不是允許的字元：不遮
      ['$password: x1', '$password: x1'],
      ['-password: x1', '-password: x1'],
    ];
    for (const [input, expected] of cases) {
      expect(redactText(input, { redactPii: false, customBlacklist: [] }).text, input).toBe(expected);
    }
  });

  it('第 2 輪：非敏感 key 不吃掉值，裡面的參數照遮；`:` 前有空白不算分隔；認證方案不分大小寫', () => {
    const cases: Array<[string, string]> = [
      ['Error: token=abc123', 'Error: token=[REDACTED_PARAM]'],
      ['url: "https://api.test/?token=abc123"', 'url: "https://api.test/?token=[REDACTED_PARAM]"'],
      ['error: "Invalid token=abc123"', 'error: "Invalid token=[REDACTED_PARAM]"'],
      ['Error: password: hunter2', 'Error: password: [REDACTED_PARAM]'],
      ['WARN: api_key="secret99"', 'WARN: api_key="[REDACTED_PARAM]"'],
      ['msg: "login failed, password: hunter2"', 'msg: "login failed, password: [REDACTED_PARAM]"'],
      ['a: b: c: token: t1', 'a: b: c: token: [REDACTED_PARAM]'],
      ['ok ? token : fallback', 'ok ? token : fallback'],
      ['password : x1', 'password : x1'],
      ['token = t1', 'token = [REDACTED_PARAM]'],
      ['Authorization: BEARER abc', 'Authorization: BEARER [REDACTED_TOKEN]'],
      ['Authorization: bAsIc dXNlcg==', 'Authorization: bAsIc [REDACTED_PARAM]'],
      ['Authorization: Token tk1', 'Authorization: Token [REDACTED_PARAM]'],
      ['credentials: include', 'credentials: include'],
      ['credentials: "same-origin"', 'credentials: "same-origin"'],
    ];
    for (const [input, expected] of cases) {
      expect(redactText(input, { redactPii: false, customBlacklist: [] }).text, input).toBe(expected);
    }
    // PEM 接在敏感文字 key 後面：整段 PEM 一個標籤，key 的值不重複遮
    const pem = `private_key: -----BEGIN RSA PRIVATE${' '}KEY-----\nMIIE\n-----END RSA PRIVATE${' '}KEY-----`;
    expect(redactText(pem, DEFAULT_OPTS)).toEqual({
      text: 'private_key: [REDACTED_API_KEY]',
      counts: { API_KEY: 1 },
    });
  });

  it('第 3 輪：key 前面可以是引號與 [ ; | & >；結尾字元保留；credentials 選項值只對 credentials 保留', () => {
    const cases: Array<[string, string]> = [
      ['msg: "token=abc123"', 'msg: "token=[REDACTED_PARAM]"'],
      ['"token=abc123"', '"token=[REDACTED_PARAM]"'],
      ["('password=hunter2')", "('password=[REDACTED_PARAM]')"],
      ['got "password: hunter2"', 'got "password: [REDACTED_PARAM]"'],
      ["log: 'secret=\"s3cr3t\" ok'", "log: 'secret=\"[REDACTED_PARAM]\" ok'"],
      ['`token=t1`', '`token=[REDACTED_PARAM]`'],
      ['[token=abc123]', '[token=[REDACTED_PARAM]]'],
      ['x [token=abc123] y', 'x [token=[REDACTED_PARAM]] y'],
      ['a;token: t1', 'a;token: [REDACTED_PARAM]'],
      ['a|password=p1|b=2', 'a|password=[REDACTED_PARAM]|b=2'],
      ['a&password: p1', 'a&password: [REDACTED_PARAM]'],
      ['a->token=t1', 'a->token=[REDACTED_PARAM]'],
      // 第 4 輪：`[…]` 連括號整段算值（第 3 輪期望是 `[REDACTED_PARAM]]`，依第 4 輪退件第 4 點改）
      ['x password=[abc]', 'x password=[REDACTED_PARAM]'],
      ['password: include', 'password: [REDACTED_PARAM]'],
      ['token: same-origin', 'token: [REDACTED_PARAM]'],
      ['credentials: omit', 'credentials: omit'],
      // JSON 寫法：名稱後面緊接引號，不是文字參數（只由 Layer 2 處理一次）
      ['log {"password":"x1","note":"ok"}', 'log {"password":"[REDACTED_FIELD]","note":"ok"}'],
      // 不收的前綴：`:`、`.`、`/`、`$`
      ['Error:token=abc', 'Error:token=abc'],
      ['a/token=abc', 'a/token=abc'],
    ];
    for (const [input, expected] of cases) {
      expect(redactText(input, { redactPii: false, customBlacklist: [] }).text, input).toBe(expected);
    }
    expect(redactText('log {"password":"x1"}', DEFAULT_OPTS).counts).toEqual({ FIELD: 1 });
  });

  it('第 4 輪：引號值 percent 不整段吞、巢狀 token =、;/& 引號值、[] 值', () => {
    const cases: Array<[string, string]> = [
      [
        'url: "https://api.test/search?q=hello%20world&token=abc123"',
        'url: "https://api.test/search?q=hello%20world&token=[REDACTED_PARAM]"',
      ],
      [
        'redirect: "https://a.test/login?next=%2Fhome&token=abc123"',
        'redirect: "https://a.test/login?next=%2Fhome&token=[REDACTED_PARAM]"',
      ],
      [
        'msg: "Login failed for user%20name, password: hunter2"',
        'msg: "Login failed for user%20name, password: [REDACTED_PARAM]"',
      ],
      ['error: "bad%20email user@example.com"', 'error: "bad%20email [REDACTED_EMAIL]"'],
      // 祕密真的只藏在 percent-encoding 裡：整段取代
      ['redirect: "https%3A%2F%2Fb.com%2F%3Ftoken%3Dabc"', 'redirect: "[REDACTED_PARAM]"'],
      ['Error: token = abc123', 'Error: token = [REDACTED_PARAM]'],
      ['WARN: token = "secret99"', 'WARN: token = "[REDACTED_PARAM]"'],
      ['Authorization: token = abc123', 'Authorization: token = [REDACTED_PARAM]'],
      ['Authorization: token: abc123', 'Authorization: token: [REDACTED_PARAM]'],
      ['Authorization: Token abc123', 'Authorization: Token [REDACTED_PARAM]'],
      ['Authorization: BEARER abc123', 'Authorization: BEARER [REDACTED_TOKEN]'],
      ['a;token="abc123"', 'a;token="[REDACTED_PARAM]"'],
      ['a&password="hunter2"', 'a&password="[REDACTED_PARAM]"'],
      ['x token: [] y', 'x token: [] y'],
      ['x password: [p1, p2] y', 'x password: [REDACTED_PARAM] y'],
      ['https://a.test/cb?token=&a=1', 'https://a.test/cb?token=&a=1'],
      ['https://a.test/cb?a=&token=t1', 'https://a.test/cb?a=&token=[REDACTED_PARAM]'],
    ];
    for (const [input, expected] of cases) {
      expect(redactText(input, DEFAULT_OPTS).text, input).toBe(expected);
    }
    // 計數：只算外層實際留下的標籤
    expect(
      redactText('url: "https://api.test/search?q=hello%20world&token=abc123"', DEFAULT_OPTS).counts,
    ).toEqual({ PARAM: 1 });
  });

  it('第 4 輪：每條 Layer 1 規則都有效能預篩字樣，且所有樣本裡的命中都含該字樣', () => {
    for (const rule of KEY_PATTERN_RULES) {
      expect(rule.hint, rule.name).toBeInstanceOf(RegExp);
      expect(rule.hint?.global, rule.name).toBe(false);
      for (const sample of samples) {
        for (const match of strip(sample.input).matchAll(rule.pattern)) {
          expect(rule.hint?.test(match[0]), `${rule.name}：${sample.id}`).toBe(true);
        }
      }
    }
  });

  it('第 2 輪：rawJSON 大整數組成的陣列不算物件陣列，複數 key 仍整段遮', () => {
    const big = '{"tokens":[12345678901234567890123]}';
    const expected = '{"tokens":"[REDACTED_FIELD]"}';
    expect(redactText(big, DEFAULT_OPTS).text).toBe(expected);
  });

  it('PEM：完整、被截斷、跳脫 \\n、型別不符都遮；PUBLIC KEY／CERTIFICATE 不遮', () => {
    const begin = '-----BEGIN RSA PRIVATE' + ' KEY-----';
    const end = '-----END RSA PRIVATE' + ' KEY-----';
    expect(redactText(`a ${begin}\nMIIE\n${end} b`, DEFAULT_OPTS).text).toBe('a [REDACTED_API_KEY] b');
    expect(redactText(`a ${begin}\nMIIE trailing`, DEFAULT_OPTS).text).toBe('a [REDACTED_API_KEY]');
    expect(redactText(`a ${begin}\\nMIIE\\n${end}\\n b`, DEFAULT_OPTS).text).toBe(
      'a [REDACTED_API_KEY]\\n b',
    );
    // END 的型別和 BEGIN 不同：當成沒有 END，遮到結尾
    expect(redactText(`a ${begin}\nMIIE\n-----END EC PRIVATE KEY----- b`, DEFAULT_OPTS).text).toBe(
      'a [REDACTED_API_KEY]',
    );
    // 內容超過上限（16384 字）找不到 END：遮到結尾
    const long = `${begin}\n${'A'.repeat(20_000)}\n${end} tail`;
    expect(redactText(long, DEFAULT_OPTS).text).toBe('[REDACTED_API_KEY]');
    const pub = '-----BEGIN PUBLIC KEY-----\nMIIB\n-----END PUBLIC KEY-----';
    expect(redactText(pub, DEFAULT_OPTS).text).toBe(pub);
  });

  it('npm token 剛好 36 字；更長或接 `_` 都不遮', () => {
    const body = 'a'.repeat(35) + '1';
    expect(redactText(`npm_${body}`, DEFAULT_OPTS).text).toBe('[REDACTED_API_KEY]');
    expect(redactText(`npm_${body}x`, DEFAULT_OPTS).text).toBe(`npm_${body}x`);
    expect(redactText(`npm_${body}_x`, DEFAULT_OPTS).text).toBe(`npm_${body}_x`);
  });

  it('Slack webhook：保留網域與 /services/，跳脫斜線形式也遮', () => {
    expect(redactText('https://hooks.slack.com/services/T0/B1/abcdef', DEFAULT_OPTS).text).toBe(
      'https://hooks.slack.com/services/[REDACTED_TOKEN]',
    );
    expect(redactText('{"u":"https:\\/\\/hooks.slack.com\\/services\\/T0\\/B1\\/abcdef', DEFAULT_OPTS).text).toBe(
      '{"u":"https:\\/\\/hooks.slack.com\\/services\\/[REDACTED_TOKEN]',
    );
  });
});

describe('T025 計數：取代時直接累加', () => {
  it('被取代的值本身含同種標籤：仍算 1 個新增', () => {
    expect(redactText('{"password":"[REDACTED_FIELD] x"}', DEFAULT_OPTS).counts).toEqual({ FIELD: 1 });
    expect(redactText('{"password":"[REDACTED_FIELD] x', DEFAULT_OPTS).counts).toEqual({ FIELD: 1 });
  });

  it('同種標籤一邊新增一邊被吞掉：不互相抵銷', () => {
    const input = '{"note":"Bearer abcdef1234567890abcd","secret":"[REDACTED_TOKEN] x"}';
    const { text, counts } = redactText(input, DEFAULT_OPTS);
    expect(text).toBe('{"note":"Bearer [REDACTED_TOKEN]","secret":"[REDACTED_FIELD]"}');
    expect(counts).toEqual({ TOKEN: 1, FIELD: 1 });
  });

  it('percent-encoding 的值：內層多個標籤只留第一個，計數也只算 1 個', () => {
    const { text, counts } = redactText(
      'https://x.test/?next=%3Ftoken%3Dabc%26email%3Da%40b.io',
      DEFAULT_OPTS,
    );
    expect(text).toBe('https://x.test/?next=[REDACTED_PARAM]');
    expect(counts).toEqual({ PARAM: 1 });
  });

  it('JSON 巢狀過深退回純文字時，JSON 路徑做到一半的計數作廢', () => {
    const deep = '[{"password":"p1"},' + '['.repeat(200) + ']'.repeat(200) + ']';
    const { text, counts } = redactText(deep, DEFAULT_OPTS);
    expect(text).not.toContain('p1');
    expect(counts).toEqual({ FIELD: 1 });
  });

  it('counts 與輸出實際新增的標籤數一致（一般情況）', () => {
    const input = 'password: p1 token="t2" ya29.' + 'a'.repeat(24) + ' a@b.io';
    const { text, counts } = redactText(input, DEFAULT_OPTS);
    expect(counts).toEqual(countRedactionTags(text).breakdown);
    expect(counts).toEqual({ PARAM: 2, TOKEN: 1, EMAIL: 1 });
  });
});

describe('T025 效能：新規則的對抗輸入', () => {
  const OPTS = { redactPii: true, customBlacklist: ['acme', 'globex'] };
  /** 跑 3 次取最小值（排除 GC／排程停頓），各 ≤ 500ms */
  const bestOf3 = (text: string): number => {
    let best = Infinity;
    for (let i = 0; i < 3; i++) {
      const start = performance.now();
      redactText(text, OPTS);
      best = Math.min(best, performance.now() - start);
    }
    return best;
  };

  it('1MB 內含 5,000 個 PRIVATE KEY 的 BEGIN、沒有 END：≤ 500ms', () => {
    const unit = '-----BEGIN PRIVATE' + ' KEY-----\n';
    const filler = 'MIIEvQIBADANBgkqhkiG9w0BAQEFAASC '.repeat(6);
    const text = (unit + filler).repeat(5_000).padEnd(1024 * 1024, 'x');
    expect(text.length).toBeGreaterThanOrEqual(1024 * 1024);
    expect(text.split('-----BEGIN').length - 1).toBe(5_000);
    const ms = bestOf3(text);
    expect(ms, `${ms.toFixed(1)}ms`).toBeLessThanOrEqual(500);
  });

  it('1MB 大量 `password: ` 開頭但沒有值：≤ 500ms', () => {
    for (const unit of ['password: ', 'password: \n', '(password:', ',token = ', 'token: "']) {
      const text = unit.repeat(Math.ceil((1024 * 1024) / unit.length));
      const ms = bestOf3(text);
      expect(ms, `${JSON.stringify(unit)}：${ms.toFixed(1)}ms`).toBeLessThanOrEqual(500);
    }
  });

  /** 跑 5 次取最小值：只給下面的 %XX 線性案例用，比例量測對平行負載的停頓較敏感（T037） */
  const bestOf5 = (text: string): number => {
    let best = Infinity;
    for (let i = 0; i < 5; i++) {
      const start = performance.now();
      redactText(text, OPTS);
      best = Math.min(best, performance.now() - start);
    }
    return best;
  };

  // 第 4 輪：非敏感 key 的引號值含 %XX 時要解碼一次、不解碼再掃一次（各自最多 512 字），每個值都會跑完整流程，
  // 常數比一般輸入大（主分支同類的 ` a=%3Ftoken%3Dx` 1MB 就要約 570ms），所以這裡驗「長度加倍、時間約加倍」（線性），
  // 不用 500ms 絕對門檻。T037：基準輸入放大到 512,000 字、取 5 次最小值，降低平行負載下的偶發失敗。
  it('引號值含 %XX 的對抗輸入：長度加倍時間不超過 3 倍（線性）', { timeout: 120_000 }, () => {
    for (const unit of [' a: "%41 token=x', ' a: "b: \'c=%3Ftoken%3Dx', ' a: "%3Ftoken%3Dx']) {
      const small = unit.repeat(Math.ceil(512_000 / unit.length));
      const big = small + small;
      const a = bestOf5(small);
      const b = bestOf5(big);
      console.info(`[T037 %XX 線性] ${JSON.stringify(unit)}：${a.toFixed(1)}ms → ${b.toFixed(1)}ms`);
      expect(b, `${JSON.stringify(unit)}：${a.toFixed(1)}ms → ${b.toFixed(1)}ms`).toBeLessThan(Math.max(a * 3, 50));
    }
  });

  // 第 2 輪退件第 1 點：非敏感 key 不吃值、從頭的結尾續掃，不可退化成平方級
  it("'a:' × 10 萬與其他非敏感 key 串接的對抗輸入：≤ 500ms", { timeout: 60_000 }, () => {
    expect(bestOf3('a:'.repeat(100_000))).toBeLessThanOrEqual(500);
    // 第 3 輪新增的前綴字元（引號、[ ; | & >）與引號值交錯
    for (const unit of [' a:', '{a:', ' a: "x', ' a=%', ' a: b:', '(a=', ',a:{', '"a=', "'a=\"", '`a=\'',
      '[a=[', '|a=', ';a:', '&a:', '>a=', ' a="b=\'c=`', '"a: "b: ',
      // 第 4 輪：巢狀 key、[…] 值、方案字
      ' a: token = ', '[a: [', ' auth: token ', ' auth: token: ', ' a: [x', '[[[']) {
      const text = unit.repeat(Math.ceil((1024 * 1024) / unit.length));
      const ms = bestOf3(text);
      expect(ms, `${JSON.stringify(unit)}：${ms.toFixed(1)}ms`).toBeLessThanOrEqual(500);
    }
  });
});

describe('T034 遮蔽第 2 輪（T025 遺留 8 項）', () => {
  const SANCTUM = '5|AbCdEfGhIjKlMnOpQrStUvWxYz0123456789abcd';
  /** 透過 createRedactor 跑（和樣本集同一條路徑），回傳整串輸出 */
  const run = (field: SampleField, input: string): string =>
    runSample({ id: 't034', field, input, mustRedact: [], mustKeep: [] }).output;

  // 任務單表格逐列（整串相等）；「已知限制」列固定主分支行為
  it.each([
    ['A1 Python dict token（修）', 'console', "{'token': 'tk-123abc', 'user': 'amy'}", "{'token': '[REDACTED_PARAM]', 'user': 'amy'}"],
    ['A2 Python dict password（修）', 'console', "{'password': 'hunter2'}", "{'password': '[REDACTED_PARAM]'}"],
    ['A3 Python None／True（守）', 'console', "{'password': None, 'debug': True}", "{'password': None, 'debug': True}"],
    ['A4 Python 用量欄位（守）', 'console', "{'prompt_tokens': 12, 'tokenizer': 'cl100k'}", "{'prompt_tokens': 12, 'tokenizer': 'cl100k'}"],
    ['B1 secrets 物件陣列 value（修）', 'responseBody', '{"secrets":[{"name":"DB","value":"s3cr3t"}]}', '{"secrets":[{"name":"DB","value":"[REDACTED_FIELD]"}]}'],
    ['B2 passwords 物件陣列 value（修）', 'responseBody', '{"passwords":[{"label":"old","value":"pw-old-1"}]}', '{"passwords":[{"label":"old","value":"[REDACTED_FIELD]"}]}'],
    ['B3 被截斷的 secrets 物件陣列（修）', 'responseBody', '{"secrets":[{"name":"DB","value":"s3cr3t"},{"name":"AP', '{"secrets":[{"name":"DB","value":"[REDACTED_FIELD]"},{"name":"AP'],
    ['B4 tokens 物件陣列（守）', 'responseBody', '{"tokens":[{"name":"a","value":"hello"}]}', '{"tokens":[{"name":"a","value":"hello"}]}'],
    ['B5 非敏感父 key（守）', 'responseBody', '{"items":[{"name":"DB","value":"x1"}]}', '{"items":[{"name":"DB","value":"x1"}]}'],
    ['B5 數字 value（守）', 'responseBody', '{"secrets":[{"name":"N","value":3}]}', '{"secrets":[{"name":"N","value":3}]}'],
    ['C1 混合 percent-encoding（已知限制，同主分支）', 'console', 'note: "q%3Dx&password%3Dhunter2 and token=abc"', 'note: "q%3Dx&password%3Dhunter2 and token=[REDACTED_PARAM]"'],
    ['D1 password = = x（已知限制，同主分支）', 'console', 'password = = x', 'password = = x'],
    ['E1 Rails Token（修）', 'console', 'Authorization: Token token="abc123"', 'Authorization: Token token="[REDACTED_PARAM]"'],
    ['E2 Rails Token＋nonce（修）', 'console', 'Authorization: Token token="tk-abc123", nonce="n1"', 'Authorization: Token token="[REDACTED_PARAM]", nonce="n1"'],
    ['E3 Token token=不加引號（守）', 'console', 'Authorization: Token token=tk-abc123', 'Authorization: Token [REDACTED_PARAM]'],
    ['F1 &token= 後接空白（修）', 'console', 'GET /cb?a=1&token= 200 OK', 'GET /cb?a=1&token= 200 OK'],
    ['F2 ;token= 後接空白（修）', 'console', 'a;token= 200', 'a;token= 200'],
    ['F3 &token=abc（守）', 'console', 'GET /cb?a=1&token=abc 200 OK', 'GET /cb?a=1&token=[REDACTED_PARAM] 200 OK'],
    ['G1 token=a|b 整串 form（守，方案②）', 'console', 'token=a|b', 'token=[REDACTED_FIELD]'],
    ['G1b token=a|b 非 form（已知限制，同主分支）', 'console', 'auth failed token=a|b', 'auth failed token=[REDACTED_PARAM]|b'],
    ['G2 Sanctum 整串 form（守，方案②）', 'console', `token=${SANCTUM}`, 'token=[REDACTED_FIELD]'],
    ['G2b Sanctum 非 form（修，方案②）', 'console', `Error: token=${SANCTUM}`, 'Error: token=[REDACTED_PARAM]'],
    ['G2c Sanctum 非 form 同類（修）', 'console', `auth failed token=${SANCTUM} retry`, 'auth failed token=[REDACTED_PARAM] retry'],
    ['G3 Sanctum Bearer（修）', 'console', `Authorization: Bearer ${SANCTUM}`, 'Authorization: Bearer [REDACTED_TOKEN]'],
    ['H1 提示文字 at（修）', 'console', 'placeholder="password: at least 8"', 'placeholder="password: at least 8"'],
    ['H2 提示文字 min（修）', 'console', 'Password: min 8 characters', 'Password: min 8 characters'],
    ['H2 提示文字 must（修）', 'console', 'password: must contain a number', 'password: must contain a number'],
    ['H2 提示文字 is（修）', 'console', 'password: is too short', 'password: is too short'],
    ['H3 真的密碼（守）', 'console', 'password: atlas99', 'password: [REDACTED_PARAM]'],
  ] as const)('%s', (_name, field, input, expected) => {
    expect(run(field, input)).toBe(expected);
  });

  // T025 審查紀錄實測過的字串＋本卡每條規則的鄰近寫法，整串固定（防止改規則時連帶迴歸）。
  // 沒有註記的列與主分支輸出相同；「≠主分支」的列在註解寫明原因。
  it.each([
    // T025 第 2～4 輪審查實測字串
    ['r3-url-pct', 'console', 'url: "https://api.test/search?q=hello%20world&token=abc123"', 'url: "https://api.test/search?q=hello%20world&token=[REDACTED_PARAM]"'],
    ['r3-eq-space', 'console', 'Error: token = abc123', 'Error: token = [REDACTED_PARAM]'],
    ['r3-semi-quote', 'console', 'a;token="abc123"', 'a;token="[REDACTED_PARAM]"'],
    ['r3-amp-quote', 'console', 'a&password="hunter2"', 'a&password="[REDACTED_PARAM]"'],
    ['r3-empty-brackets', 'console', 'token: []', 'token: []'],
    ['r2-error-token', 'console', 'Error: token=abc123', 'Error: token=[REDACTED_PARAM]'],
    ['r2-url-quoted', 'console', 'url: "https://a.test/cb?token=abc123&x=1"', 'url: "https://a.test/cb?token=[REDACTED_PARAM]&x=1"'],
    ['r2-invalid-token', 'console', 'error: "Invalid token=abc123"', 'error: "Invalid token=[REDACTED_PARAM]"'],
    ['r2-bearer-upper', 'console', 'Authorization: BEARER abcdefghijklmnop1234', 'Authorization: BEARER [REDACTED_TOKEN]'],
    ['r2-error-password', 'console', 'Error: password: hunter2', 'Error: password: [REDACTED_PARAM]'],
    ['r2-warn-apikey', 'console', 'WARN: api_key="ak-123456"', 'WARN: api_key="[REDACTED_PARAM]"'],
    ['r2-msg-password', 'console', 'msg: "login failed password: hunter2"', 'msg: "login failed password: [REDACTED_PARAM]"'],
    ['r2-auth-token', 'console', 'Authorization: Token abc123def', 'Authorization: Token [REDACTED_PARAM]'],
    ['r3-bracket', 'console', '[token=abc123]', '[token=[REDACTED_PARAM]]'],
    ['r3-pipe', 'console', 'a|password=hunter2', 'a|password=[REDACTED_PARAM]'],
    ['r3-arrow', 'console', 'a->token=abc123', 'a->token=[REDACTED_PARAM]'],
    ['r3-paren', 'console', "('password=hunter2')", "('password=[REDACTED_PARAM]')"],
    ['r4-redirect-pct', 'console', 'redirect: "https%3A%2F%2Fb.com%2F%3Ftoken%3Dabc"', 'redirect: "[REDACTED_PARAM]"'],
    ['r4-auth-nested', 'console', 'Authorization: token = abc123', 'Authorization: token = [REDACTED_PARAM]'],
    ['r4-auth-nested-colon', 'console', 'Authorization: token: abc123', 'Authorization: token: [REDACTED_PARAM]'],
    ['r4-url-empty', 'console', 'https://a.test/?token=&a=1', 'https://a.test/?token=&a=1'],
    ['r4-bracket-val', 'console', 'x password=[abc]', 'x password=[REDACTED_PARAM]'],
    ['rem-graphql', 'console', 'query Login($password: String!) { login(password: $password) { ok } }', 'query Login($password: String!) { login(password: $password) { ok } }'],
    ['rem-ternary', 'console', 'ok ? token : x', 'ok ? token : x'],
    ['rem-credentials', 'console', 'fetch(url, { credentials: include, password: include })', 'fetch(url, { credentials: include, password: [REDACTED_PARAM] })'],
    // F 鄰近：`&`／`;` 後的 `=`
    // 第 2 輪退件：`=` 前有空白和 F1／F2（`=` 緊貼名稱）可分辨，照主分支遮
    ['nb-amp-space-eq', 'console', 'a=1&token = abc123', 'a=1&token = [REDACTED_PARAM]'],
    ['nb-semi-space-eq', 'console', 'a;token = abc123', 'a;token = [REDACTED_PARAM]'],
    ['r2 a=1&token = abc', 'console', 'a=1&token = abc', 'a=1&token = [REDACTED_PARAM]'],
    ['r2 a;token = abc', 'console', 'a;token = abc', 'a;token = [REDACTED_PARAM]'],
    ['r2 x=1;password = hunter2;', 'console', 'x=1;password = hunter2;', 'x=1;password = [REDACTED_PARAM];'],
    ['r2 a;secret = mysecret123;b=2', 'console', 'a;secret = mysecret123;b=2', 'a;secret = [REDACTED_PARAM];b=2'],
    ['r2 a;password = [s1, s2]', 'console', 'a;password = [s1, s2]', 'a;password = [REDACTED_PARAM]'],
    ['r2 a&token= [s1, s2]', 'console', 'a&token= [s1, s2]', 'a&token= [REDACTED_PARAM]'],
    ['r2 a;Authorization = Token abc123', 'console', 'a;Authorization = Token abc123', 'a;Authorization = Token [REDACTED_PARAM]'],
    ['r2 note a;password = hunter2', 'console', 'note a;password = hunter2', 'note a;password = [REDACTED_PARAM]'],
    ['r2 a;token =abc', 'console', 'a;token =abc', 'a;token =[REDACTED_PARAM]'],
    ['r2 a;token<tab>= abc', 'console', 'a;token\t= abc', 'a;token\t= [REDACTED_PARAM]'],
    ['r2 a&token= [] 空陣列', 'console', 'a&token= [] ok', 'a&token= [] ok'],
    // ≠主分支（已知限制，和 F1／F2 同型無法分辨）：`&`／`;` 後 `=` 緊貼名稱、後接空白或 tab 再接不加引號的字不算值
    ['nb-amp-eq-space（已知限制）', 'console', 'a=1&token= abc123', 'a=1&token= abc123'],
    ['r2 a;token= abc（已知限制）', 'console', 'a;token= abc', 'a;token= abc'],
    ['r2 a;token=<tab>abc（已知限制）', 'console', 'a;token=\tabc', 'a;token=\tabc'],
    ['r2 a;Authorization= Token abc123（已知限制）', 'console', 'a;Authorization= Token abc123', 'a;Authorization= Token abc123'],
    // 期望輸出＝輸入原樣，與主分支行為一致（已知限制，非漏測）
    ['r2 x;token =  abc（兩個空白，已知限制）', 'console', 'x;token =  abc', 'x;token =  abc'],
    ['nb-amp-colon', 'console', 'a&token: abc123', 'a&token: [REDACTED_PARAM]'],
    ['nb-semi-colon', 'console', 'x;password: hunter2', 'x;password: [REDACTED_PARAM]'],
    ['nb-q-empty', 'console', 'GET /cb?token= 200 OK', 'GET /cb?token= 200 OK'],
    ['nb-hash-empty', 'console', 'GET /cb#token= 200 OK', 'GET /cb#token= 200 OK'],
    ['nb-space-eq-space（前綴是空白，不在本卡範圍）', 'console', 'log token= 200', 'log token= [REDACTED_PARAM]'],
    ['nb-amp-quoted-empty', 'console', 'a&token="" ok', 'a&token="" ok'],
    ['q1 ;token = "x"（引號值仍遮）', 'console', 'a;token = "abc123"', 'a;token = "[REDACTED_PARAM]"'],
    ['q2 &token= "x"（引號值仍遮）', 'console', 'a&token= "abc123"', 'a&token= "[REDACTED_PARAM]"'],
    ['q3 程式碼 ;password = \'x\'', 'console', "x=1;password = 'hunter2';", "x=1;password = '[REDACTED_PARAM]';"],
    ['q4 &password =x（= 前空白）', 'console', 'a&password =hunter2', 'a&password =[REDACTED_PARAM]'],
    ['q5', 'console', 'a&token:abc', 'a&token:[REDACTED_PARAM]'],
    ['q6', 'console', 'Cookie: a=1; token = abc123', 'Cookie: [REDACTED_PARAM]; token = [REDACTED_PARAM]'],
    ['q8', 'console', 'a; token=abc123', 'a; token=[REDACTED_PARAM]'],
    ['q9', 'console', 'a & token = abc123', 'a & token = [REDACTED_PARAM]'],
    // E 鄰近：值其實是 `name="…"`
    // ≠主分支：Digest 的 `username=` 不再被當成值（主分支也只遮 `username=` 字樣、引號值與 response 都保留）
    ['nb-digest', 'console', 'Authorization: Digest username="bob", realm="x", response="6629fae49393a05397450978507c4ef1"', 'Authorization: Digest username="bob", realm="x", response="6629fae49393a05397450978507c4ef1"'],
    // ≠主分支（修正）：跳脫引號、單引號、反引號的 Rails 寫法
    ['nb-token-esc', 'console', '{"h":"Authorization: Token token=\\"abc123\\""}', '{"h":"Authorization: Token token=\\"[REDACTED_PARAM]\\""}'],
    ['nb-token-single', 'console', "Authorization: Token token='abc123'", "Authorization: Token token='[REDACTED_PARAM]'"],
    ['e4', 'console', 'Authorization: Token token=`abc`', 'Authorization: Token token=`[REDACTED_PARAM]`'],
    ['e1 Bearer token="x"', 'console', 'Authorization: Bearer token="abc123"', 'Authorization: Bearer token="[REDACTED_PARAM]"'],
    // ≠主分支：`user="bob"`／`a="b"` 當成下一個 key（主分支只遮 `user=` 字樣、引號值照樣保留，不會多漏）
    ['nb-password-userq', 'console', 'password: user="bob"', 'password: user="bob"'],
    ['e2', 'console', 'token: a="b"', 'token: a="b"'],
    ['e3', 'console', 'password=pw="x"', 'password=[REDACTED_FIELD]'],
    // A 鄰近：Python dict
    ['nb-py-double（≠主分支，修正）', 'console', `{'password': "hunter2"}`, `{'password': "[REDACTED_PARAM]"}`],
    ['nb-py-space-before（: 前有空白不算）', 'console', "{'token' : 'abc'}", "{'token' : 'abc'}"],
    ['nb-py-nested', 'console', "{'user': 'token: abc'}", "{'user': 'token: [REDACTED_PARAM]'}"],
    ['nb-py-apos（≠主分支，修正）', 'console', "it's 'password': x9y", "it's 'password': [REDACTED_PARAM]"],
    ['nb-py-list（≠主分支，和 JSON 複數字串陣列一致）', 'console', "{'tokens': ['a1', 'b2']}", "{'tokens': [REDACTED_PARAM]}"],
    ['nb-py-json-in', 'console', `data = {'resp': '{"token": "abc"}'}`, `data = {'resp': '{"token": "[REDACTED_FIELD]"}'}`],
    ['nb-js-obj', 'console', "{token: 'abc', user: 'amy'}", "{token: '[REDACTED_PARAM]', user: 'amy'}"],
    // ≠主分支：引號值整段遮（和主分支的 `{Authorization: 'Bearer …'}` 不加引號 key 寫法一致）
    ['a1', 'console', "{'Authorization': 'Bearer abcdefghijklmnop1234'}", "{'Authorization': '[REDACTED_PARAM]'}"],
    ['a2', 'console', "{'headers': {'Cookie': 'sid=abc123'}}", "{'headers': {'Cookie': '[REDACTED_PARAM]'}}"],
    ['m1 主分支同型', 'console', "{Authorization: 'Bearer abcdefghijklmnop1234'}", "{Authorization: '[REDACTED_PARAM]'}"],
    ['a3', 'console', "{'password': '', 'token': 'None'}", "{'password': '', 'token': 'None'}"],
    ['a4（≠主分支，修正）', 'console', "kwargs={'client_secret': 'cs-777', 'scope': 'read'}", "kwargs={'client_secret': '[REDACTED_PARAM]', 'scope': 'read'}"],
    ['a5', 'console', "['token', 'password']", "['token', 'password']"],
    ['a6', 'console', "KeyError: 'token'", "KeyError: 'token'"],
    ['a7（≠主分支，修正）', 'console', "'token':'abc'", "'token':'[REDACTED_PARAM]'"],
    ['a8', 'console', "msg='password': x", "msg='password': x"],
    ['a9', 'console', "{'session': {'id': 3}}", "{'session': {'id': 3}}"],
    ['a10', 'console', "{'tokens': 12, 'passwords': 3}", "{'tokens': 12, 'passwords': 3}"],
    // G 鄰近：Sanctum
    ['nb-pipe-short', 'console', 'Error: token=5|short', 'Error: token=[REDACTED_PARAM]|short'],
    ['nb-pipe-11（超過 10 位數不算）', 'console', `Error: token=12345678901|${SANCTUM.slice(2)}`, `Error: token=[REDACTED_PARAM]|${SANCTUM.slice(2)}`],
    ['nb-pipe-dash（≠主分支）', 'console', `Error: token=${SANCTUM}-x|y`, 'Error: token=[REDACTED_PARAM]|y'],
    ['g3（≠主分支）', 'console', `x token=${SANCTUM}|more`, 'x token=[REDACTED_PARAM]|more'],
    ['g6（≠主分支）', 'console', `x api_token: 1${SANCTUM}`, 'x api_token: [REDACTED_PARAM]'],
    ['nb-bearer-short', 'console', 'Bearer 5|abc', 'Bearer 5|abc'],
    ['g1 Bearer 後不足 20 字', 'console', 'Bearer 5|AbCdEfGhIjKlMnOpQr', 'Bearer 5|AbCdEfGhIjKlMnOpQr'],
    ['nb-bearer-normal', 'console', 'Bearer abcdefghijklmnop1234 ok', 'Bearer [REDACTED_TOKEN] ok'],
    ['g2', 'console', `key=${SANCTUM}&x=1`, 'key=[REDACTED_FIELD]&x=1'],
    ['g4', 'console', `{"token":"${SANCTUM}"}`, '{"token":"[REDACTED_FIELD]"}'],
    ['g5', 'console', `https://a.test/?token=${SANCTUM}`, 'https://a.test/?token=[REDACTED_PARAM]'],
    // H 鄰近：只比對整個值
    ['nb-hint-at-word', 'console', 'password: atlas', 'password: [REDACTED_PARAM]'],
    ['nb-hint-not-real', 'console', 'secret: Not4You!', 'secret: [REDACTED_PARAM]'],
    ['h2', 'console', 'Error: password: Too_Short1', 'Error: password: [REDACTED_PARAM]'],
    ['h3（form 路徑不受保留詞影響）', 'console', 'password=is', 'password=[REDACTED_FIELD]'],
    ['h5', 'console', 'token: notreal', 'token: [REDACTED_PARAM]'],
    ['nb-hint-is-quoted（≠主分支）', 'console', 'password: "is"', 'password: "is"'],
    ['h4（≠主分支）', 'console', 'session: not started', 'session: not started'],
    // B 鄰近：只遮物件陣列「直接元素」的 `value` 字串
    ['nb-secrets-nested-value', 'responseBody', '{"secrets":[{"name":"DB","meta":{"value":"m1"},"value":"v1"}]}', '{"secrets":[{"name":"DB","meta":{"value":"m1"},"value":"[REDACTED_FIELD]"}]}'],
    ['nb-secrets-trunc-console（和解析路徑一致）', 'console', 'x {"secrets":[{"name":"DB","meta":{"value":"m1"},"value":"v1"},{"na', 'x {"secrets":[{"name":"DB","meta":{"value":"m1"},"value":"[REDACTED_FIELD]"},{"na'],
    ['nb-secrets-value-obj', 'responseBody', '{"secrets":[{"name":"DB","value":{"a":1}}]}', '{"secrets":[{"name":"DB","value":{"a":1}}]}'],
    ['nb-secrets-value-empty', 'responseBody', '{"secrets":[{"name":"DB","value":""},{"value":null}]}', '{"secrets":[{"name":"DB","value":""},{"value":null}]}'],
    ['nb-secrets-Value（大小寫不同不算）', 'responseBody', '{"secrets":[{"Value":"cap"}]}', '{"secrets":[{"Value":"cap"}]}'],
    ['nb-config-value', 'responseBody', '{"config":[{"key":"theme","value":"dark"}]}', '{"config":[{"key":"theme","value":"dark"}]}'],
    ['nb-tokens-trunc', 'console', 'x {"tokens":[{"name":"a","value":"hello"},{"na', 'x {"tokens":[{"name":"a","value":"hello"},{"na'],
    ['nb-secret-keys-arr', 'responseBody', '{"secretKeys":[{"value":"sk1","note":"value"}]}', '{"secretKeys":[{"value":"[REDACTED_FIELD]","note":"value"}]}'],
    ['b1 巢狀物件內的 secrets', 'responseBody', '{"data":{"secrets":[{"name":"A","value":"v-a"},{"name":"B","value":"v-b"}]}}', '{"data":{"secrets":[{"name":"A","value":"[REDACTED_FIELD]"},{"name":"B","value":"[REDACTED_FIELD]"}]}}'],
    ['b2 元素內其他敏感欄位照遮', 'responseBody', '{"secrets":[{"name":"A","value":"v-a","password":"p"}]}', '{"secrets":[{"name":"A","value":"[REDACTED_FIELD]","password":"[REDACTED_FIELD]"}]}'],
    ['b3 卡號改成 FIELD', 'responseBody', '{"secrets":[{"name":"A","value":"4111111111111111"}]}', '{"secrets":[{"name":"A","value":"[REDACTED_FIELD]"}]}'],
    ['b4 已是標籤不重複', 'responseBody', '{"secrets":[{"value":"[REDACTED_FIELD]"}]}', '{"secrets":[{"value":"[REDACTED_FIELD]"}]}'],
    ['b5 陣列外的 value 不遮', 'responseBody', '{"secrets":[{"name":"A"},{"value":"v"}], "value":"top"}', '{"secrets":[{"name":"A"},{"value":"[REDACTED_FIELD]"}],"value":"top"}'],
    ['b6 陣列外的 value 不遮（截斷路徑）', 'console', 'x {"secrets":[{"name":"A","value":"v-a"}], "value":"top", "other":[{"value":"o"}]}', 'x {"secrets":[{"name":"A","value":"[REDACTED_FIELD]"}], "value":"top", "other":[{"value":"o"}]}'],
    // 已知限制：截斷路徑裡，已在 secrets 陣列範圍內的巢狀 secrets 陣列不再掃（維持線性）
    ['b7（已知限制）', 'console', 'x {"secrets":[{"value":"v-a"},{"secrets":[{"value":"deep"}]}]', 'x {"secrets":[{"value":"[REDACTED_FIELD]"},{"secrets":[{"value":"deep"}]}]'],
    ['b8 空白', 'console', 'x {"secrets" : [ { "value" : "sp" } ]', 'x {"secrets" : [ { "value" : "[REDACTED_FIELD]" } ]'],
    ['b9 跳脫 JSON', 'console', 'log: {\\"secrets\\":[{\\"name\\":\\"A\\",\\"value\\":\\"esc\\"}]}', 'log: {\\"secrets\\":[{\\"name\\":\\"A\\",\\"value\\":\\"[REDACTED_FIELD]\\"}]}'],
    ['b10 private_keys／access_keys', 'responseBody', '{"private_keys":[{"kid":"k1","value":"pkv"}],"access_keys":[{"value":"akv"}]}', '{"private_keys":[{"kid":"k1","value":"[REDACTED_FIELD]"}],"access_keys":[{"value":"[REDACTED_FIELD]"}]}'],
  ] as const)('回歸（T025 審查字串與鄰近寫法）：%s', (_name, field, input, expected) => {
    expect(run(field, input)).toBe(expected);
  });

  it('物件陣列的 value：解析路徑與被截斷路徑的計數都只算 FIELD', () => {
    const parsed = redactText('{"secrets":[{"name":"A","value":"v1"},{"name":"B","value":"v2"}]}', DEFAULT_OPTS);
    expect(parsed.counts).toEqual({ FIELD: 2 });
    const truncated = redactText('{"secrets":[{"name":"A","value":"v1"},{"name":"B","value":"v2', DEFAULT_OPTS);
    expect(truncated.text).toBe('{"secrets":[{"name":"A","value":"[REDACTED_FIELD]"},{"name":"B","value":"[REDACTED_FIELD]');
    expect(truncated.counts).toEqual({ FIELD: 2 });
  });
});

describe('T034 效能：新規則的對抗輸入', () => {
  const OPTS = { redactPii: true, customBlacklist: ['acme', 'globex'] };
  /** 跑 3 次取最小值（排除 GC／排程停頓），各 ≤ 500ms */
  const bestOf3 = (text: string): number => {
    let best = Infinity;
    for (let i = 0; i < 3; i++) {
      const start = performance.now();
      redactText(text, OPTS);
      best = Math.min(best, performance.now() - start);
    }
    return best;
  };

  it.each([
    ["{'token': ", "{'token': "],
    ["'a': ", "'a': "],
    ['token=5|', 'token=5|'],
    ['Token token=', 'Token token='],
    // 整串 `token=5|…` 會走 form 路徑，另加前置空白的版本才會走文字參數與 Bearer 規則
    [' token=5|', ' token=5|'],
    [' token=5|＋26 字', ' token=5|AbCdEfGhIjKlMnOpQrStUvWxYz'],
    [' Bearer 5|＋26 字', ' Bearer 5|AbCdEfGhIjKlMnOpQrStUvWxYz'],
    // 鄰近：長名稱（`&` 後的 `=` 判斷不可讓名稱回溯變平方級）、物件陣列
    ['&+長名稱+=', '&' + 'a'.repeat(30) + '='],
    // 第 2 輪：`=` 前空白、`=` 後接 `[`、tab
    [';a = ', ';a = '],
    ['&a= [', '&a= ['],
    [';a=<tab>', ';a=\t'],
    ['&a×20 =', '&' + 'a'.repeat(20) + ' ='],
    ['"secrets":[{', '"secrets":[{'],
    ['{"secrets":[{"value":"x"},', '{"secrets":[{"value":"x"},'],
  ])('1MB %s 重複：≤ 500ms', { timeout: 60_000 }, (_name, unit) => {
    const text = unit.repeat(Math.ceil((1024 * 1024) / unit.length));
    const ms = bestOf3(text);
    expect(ms, `${JSON.stringify(unit)}：${ms.toFixed(1)}ms`).toBeLessThanOrEqual(500);
  });

  it('1MB 單一長名稱（& 前綴、; 前綴、eyJ- 連續）：≤ 500ms', { timeout: 60_000 }, () => {
    const size = 1024 * 1024;
    for (const text of ['&' + 'a'.repeat(size) + '=', ';' + 'a'.repeat(size) + ' = 1', ';' + 'a'.repeat(size) + '= [',
      'eyJ-'.repeat(size / 4)]) {
      const ms = bestOf3(text);
      expect(ms, `${text.slice(0, 8)}…：${ms.toFixed(1)}ms`).toBeLessThanOrEqual(500);
    }
  });
});

describe('第 1 輪退件補充', () => {
  it('兩層跳脫的內嵌 JSON 也遮得到', () => {
    const inner = JSON.stringify({ token: 'deep-tok-9', keep: 'ok' });
    const middle = JSON.stringify({ b: inner });
    const text = `log: ${JSON.stringify({ a: middle })}`;
    const { text: out } = redactText(text, DEFAULT_OPTS);
    expect(out).not.toContain('deep-tok-9');
    expect(out).toContain('keep');
  });

  it('跳脫解碼層數上限為 2：第 3 層跳脫不再解碼（限制工作量）', () => {
    const level = (inner: string): string => JSON.stringify(inner).slice(1, -1);
    // 第 1 層的 key 是真正的引號；值裡面再包兩層跳脫
    const two = `log: {"a":"${level(JSON.stringify({ b: JSON.stringify({ token: 'lv2' }) }))}"}`;
    expect(redactText(two, DEFAULT_OPTS).text).not.toContain('lv2');
    const three = `log: {"a":"${level(JSON.stringify({ b: JSON.stringify({ c: JSON.stringify({ token: 'lv3' }) }) }))}"}`;
    expect(redactText(three, DEFAULT_OPTS).text).toContain('lv3');
  });

  it('JSON 巢狀超過深度上限：退回純文字處理（保留原格式），不丟例外，仍遮得到', () => {
    const deep = '{ "a": '.repeat(200) + '{ "password": "deep-pw" }' + ' }'.repeat(200);
    const { text } = redactText(deep, DEFAULT_OPTS);
    expect(text).not.toContain('deep-pw');
    // 走純文字路徑：原本的空白保留，沒有被 JSON.stringify 壓成緊湊格式
    expect(text.startsWith('{ "a": { "a": ')).toBe(true);
    // 深度上限以內仍走 JSON 路徑（緊湊格式）
    const shallow = '{ "a": '.repeat(10) + '{ "password": "x" }' + ' }'.repeat(10);
    expect(redactText(shallow, DEFAULT_OPTS).text.startsWith('{"a":{"a":')).toBe(true);
    expect(() => redactText('['.repeat(20_000) + ']'.repeat(20_000), DEFAULT_OPTS)).not.toThrow();
  });

  it('redactPii 關閉時 URL 帳密仍遮、Email 保留', () => {
    const { text } = redactText('https://bob:hunter2@db.test/x?owner=a@b.io', {
      redactPii: false,
      customBlacklist: [],
    });
    expect(text).toBe('https://bob:[REDACTED_PARAM]@db.test/x?owner=a@b.io');
  });
});
