// markdownFormatter：快照＋明確斷言
import { describe, expect, it } from 'vitest';
import { formatMarkdown, formatOffset } from '../src/core/markdownFormatter.ts';
import { getPromptPreset, PROMPT_PRESETS } from '../src/core/promptPresets.ts';
import { LIMITS } from '../src/types/index.ts';
import type {
  BugPackPayload,
  NetworkEvent,
  PromptPreset,
  TimelineEvent,
} from '../src/types/index.ts';

const T0 = 1_700_000_000_000;

function net(id: string, offsetMs: number, extra: Partial<NetworkEvent>): NetworkEvent {
  return {
    id,
    type: 'network',
    timestamp: T0 + offsetMs,
    method: 'post',
    url: `http://localhost:3000/api/${id}`,
    status: 200,
    durationMs: 120,
    isFailed: false,
    ...extra,
  };
}

function basePayload(events: TimelineEvent[], extra: Partial<BugPackPayload> = {}): BugPackPayload {
  return {
    url: 'http://localhost:3000/checkout',
    viewport: '1440x900',
    userAgent: 'Mozilla/5.0 (Windows NT 10.0) Chrome/140.0',
    mode: 'dashcam',
    durationSec: 42,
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

/** 涵蓋所有事件種類的完整 payload */
function fullPayload(): BugPackPayload {
  const events: TimelineEvent[] = [
    { id: 'i1', type: 'input', timestamp: T0, selector: '#coupon', value: 'VIP2026' },
    {
      id: 'c1',
      type: 'click',
      timestamp: T0 + 1000,
      selector: 'button[data-testid="apply"]',
      text: 'Apply',
    },
    net('ctx', 2000, { method: 'get', responseBody: '{"ok":true}' }),
    net('http', 3000, {
      isFailed: true,
      failureKind: 'http',
      status: 500,
      requestBody: '{"code":"VIP2026"}',
      responseBody: '{"error":"COUPON_EXPIRED"}',
    }),
    net('gql', 4000, {
      isFailed: true,
      failureKind: 'graphql',
      responseBody: '{"errors":[{"message":"Not found"}]}',
    }),
    net('trpc', 5000, {
      isFailed: true,
      failureKind: 'trpc',
      responseBody: '{"error":{"code":-32600}}',
      bodyTruncated: true,
    }),
    net('netfail', 6000, { isFailed: true, failureKind: 'network', status: 0, durationMs: 5 }),
    net('abort', 7000, { aborted: true, status: 0, durationMs: 30 }),
    {
      id: 'e1',
      type: 'console',
      timestamp: T0 + 8000,
      level: 'error',
      message: "TypeError: Cannot read properties of null (reading 'discount')",
      stack: 'at applyCoupon (Checkout.tsx:142:18)\nat onClick (Button.tsx:10:5)',
      count: 3,
    },
    {
      id: 'w1',
      type: 'console',
      timestamp: T0 + 9000,
      level: 'warn',
      message: 'Deprecated API',
      count: 1,
    },
    { id: 'n1', type: 'navigation', timestamp: T0 + 65_000, from: '/checkout', to: '/done' },
  ];
  return basePayload(events, {
    userNote: 'Pay button freezes after applying coupon',
    notCaptured: ['iframe', 'WebSocket'],
    lateInjection: true,
    dropped: { quota: 12, expired: 3 },
  });
}

describe('formatMarkdown：快照', () => {
  it('完整 payload（http、GraphQL、tRPC、network、aborted、context、去重、Not captured、lateInjection、dropped）', () => {
    expect(formatMarkdown(fullPayload())).toMatchSnapshot();
  });

  it('最小 payload（沒有選填段落）', () => {
    expect(formatMarkdown(basePayload([]))).toMatchSnapshot();
  });
});

describe('formatMarkdown：明確斷言', () => {
  const md = formatMarkdown(fullPayload());

  it('開頭是 Prompt 預設', () => {
    expect(md.startsWith('You are debugging a web app.')).toBe(true);
    const backend = formatMarkdown(basePayload([], { promptPreset: 'backend' }));
    expect(backend.startsWith('You are a senior backend engineer.')).toBe(true);
  });

  it('環境資訊', () => {
    expect(md).toContain('`http://localhost:3000/checkout`');
    expect(md).toContain('`1440x900`');
    expect(md).toContain('Mozilla/5.0 (Windows NT 10.0) Chrome/140.0');
    expect(md).toContain('**Mode**: dashcam');
    expect(md).toContain('**Duration**: 42s');
  });

  it('使用者描述有才顯示', () => {
    expect(md).toContain('**User Note**: Pay button freezes after applying coupon');
    expect(formatMarkdown(basePayload([]))).not.toContain('User Note');
    expect(formatMarkdown(basePayload([], { userNote: '   ' }))).not.toContain('User Note');
  });

  it('各種網路標籤', () => {
    expect(md).toContain('**API OK (200)** `GET http://localhost:3000/api/ctx`');
    expect(md).toContain('**API FAIL (500)** `POST http://localhost:3000/api/http` (120ms)');
    expect(md).toContain('API FAIL (200, GraphQL errors)');
    expect(md).toContain('API FAIL (200, tRPC error)');
    expect(md).toContain('API FAIL (0, network)');
    expect(md).toMatch(/Hint: .*CORS.*Mixed Content.*blocked/);
    expect(md).toContain('**API ABORTED**');
    expect(md).toContain('(body truncated)');
  });

  it('networkErrorNote 優先於預設提示', () => {
    const out = formatMarkdown(
      basePayload([
        net('x', 0, {
          isFailed: true,
          failureKind: 'network',
          status: 0,
          networkErrorNote: 'net::ERR_BLOCKED_BY_CLIENT',
        }),
      ]),
    );
    // 退件1：不可信字串改包行內程式碼
    expect(out).toContain('Hint: `net::ERR_BLOCKED_BY_CLIENT`');
  });

  it('Console 去重標 (xN)，count 1 不標', () => {
    expect(md).toContain(
      "**Console Error (x3)**: `TypeError: Cannot read properties of null (reading 'discount')`",
    );
    expect(md).toContain('**Console Warn**: `Deprecated API`');
    expect(md).toContain('`at applyCoupon (Checkout.tsx:142:18)`');
  });

  it('Security 行', () => {
    expect(formatMarkdown(basePayload([]))).toContain(
      'Redacted 0 items (best effort — please review before sending)',
    );
    expect(
      formatMarkdown(
        basePayload([], { redactionSummary: { totalRedacted: 7, breakdown: { JWT: 7 } } }),
      ),
    ).toContain('Redacted 7 items');
  });

  it('結尾：lateInjection、dropped、Not captured（Not captured 在最後一行）', () => {
    expect(md).toMatch(/Capture started after the page had loaded/);
    expect(md).toContain('Older events dropped: 12');
    expect(md.trimEnd().split('\n').at(-1)).toBe('Not captured: iframe, WebSocket');
  });

  it('沒有對應狀況時不輸出結尾行', () => {
    const plain = formatMarkdown(basePayload([]));
    expect(plain).not.toContain('Not captured');
    expect(plain).not.toContain('Older events dropped');
    expect(plain).not.toContain('Capture started after');
  });

  it('不得出現宣傳或捐款字樣（不分大小寫，3 種 preset 都檢查）', () => {
    const presets: PromptPreset[] = ['generic', 'react-next', 'backend'];
    for (const promptPreset of presets) {
      const outs = [
        formatMarkdown({ ...fullPayload(), promptPreset }),
        formatMarkdown(basePayload([], { promptPreset })),
      ];
      for (const out of outs) {
        for (const word of ['bugpack', 'donate', 'ko-fi', 'coffee', 'patreon']) {
          expect(out.toLowerCase(), `${promptPreset} 含 ${word}`).not.toContain(word);
        }
      }
    }
  });

  it('未知的 preset（含 prototype 上的名稱）退回 generic', () => {
    for (const name of ['toString', 'constructor', '__proto__', 'nope']) {
      expect(getPromptPreset(name as PromptPreset)).toBe(PROMPT_PRESETS.generic);
    }
  });

  it('空字串欄位輸出 (empty)，不產生相連反引號', () => {
    const out = formatMarkdown(
      basePayload([
        { id: 'n', type: 'navigation', timestamp: T0, from: '', to: '' },
        { id: 'c', type: 'click', timestamp: T0 + 1, selector: '', text: '' },
      ]),
    );
    expect(out).toContain('**Navigation** (empty) -> (empty)');
    expect(out).toContain('**Click** (empty)');
    expect(out).not.toContain('``');
  });

  it('durationSec 為負數或 NaN 時顯示 0s', () => {
    expect(formatMarkdown(basePayload([], { durationSec: -5 }))).toContain('**Duration**: 0s');
    expect(formatMarkdown(basePayload([], { durationSec: Number.NaN }))).toContain(
      '**Duration**: 0s',
    );
  });

  it('事件數很多時不因展開運算子爆掉', () => {
    const many: TimelineEvent[] = Array.from({ length: 200_000 }, (_, i) => ({
      id: `c${i}`,
      type: 'click' as const,
      timestamp: T0 + i,
      selector: '#a',
      text: '',
    }));
    expect(() => formatMarkdown(basePayload(many))).not.toThrow();
  });

  it('內容含反引號與換行時不破壞行內程式碼', () => {
    const out = formatMarkdown(
      basePayload([
        {
          id: 'e',
          type: 'console',
          timestamp: T0,
          level: 'error',
          message: 'bad `x`\nnext',
          count: 1,
        },
      ]),
    );
    // 換行變字面 \n；內容含單個反引號 → 用兩個反引號圍住並補空白
    expect(out).toContain('**Console Error**: `` bad `x`\\nnext ``');
  });
});

/** 時間軸以外允許的區塊級語法行（標題） */
// T059：有網路事件時多出 `### API Calls`（技術長追認）
const ALLOWED_HEADINGS = ['## Bug Repro Timeline', '### API Calls', '### Timeline'];

/** 惡意字串：換行後接標題、圍欄、清單 */
const EVIL = 'boom\n## Injected Heading\n```\nfenced\n```\n- injected item';

describe('formatMarkdown：防 Markdown 注入', () => {
  const out = formatMarkdown(
    basePayload(
      [
        net('a', 0, {
          isFailed: true,
          failureKind: 'network',
          status: 0,
          networkErrorNote: EVIL,
        }),
        net('b', 1000, {
          isFailed: true,
          failureKind: 'http',
          status: 500,
          networkErrorNote: EVIL,
          skippedReason: EVIL,
        }),
      ],
      { notCaptured: ['iframe', EVIL] },
    ),
  );
  const lines = out.split('\n');

  it('沒有任何注入的標題、圍欄或頂層清單行', () => {
    const blockLines = lines.filter((l) => /^(#|```|~~~)/.test(l));
    expect(blockLines).toEqual(ALLOWED_HEADINGS);
    expect(lines.some((l) => /^\s*- injected item/.test(l))).toBe(false);
    expect(lines.some((l) => /^\s*## Injected/.test(l))).toBe(false);
    expect(lines.some((l) => /^\s*```/.test(l))).toBe(false);
  });

  it('networkErrorNote、skippedReason 包成行內程式碼，notCaptured 單行化', () => {
    const evilCode = '```` boom\\n## Injected Heading\\n```\\nfenced\\n```\\n- injected item ````';
    expect(out).toContain(`- Hint: ${evilCode}`);
    expect(out).toContain(`- Note: ${evilCode}`);
    expect(out).toContain(`- Body not captured: ${evilCode}`);
    expect(lines.at(-2)).toBe(
      'Not captured: iframe, boom\\n## Injected Heading\\n```\\nfenced\\n```\\n- injected item',
    );
  });
});

describe('formatMarkdown：子清單縮排', () => {
  it('第 10 筆以上的失敗 API 與 console error 子項縮排跟著編號寬度', () => {
    const events: TimelineEvent[] = Array.from({ length: 9 }, (_, i) => ({
      id: `c${i}`,
      type: 'click' as const,
      timestamp: T0 + i,
      selector: `#b${i}`,
      text: '',
    }));
    events.push(
      net('fail10', 100, {
        isFailed: true,
        failureKind: 'http',
        status: 500,
        responseBody: '{"e":1}',
      }),
      {
        id: 'e11',
        type: 'console',
        timestamp: T0 + 200,
        level: 'error',
        message: 'boom',
        stack: 'at a (A.ts:1:1)\nat b (B.ts:2:2)',
        count: 1,
      },
    );
    const lines = formatMarkdown(basePayload(events)).split('\n');
    const i10 = lines.findIndex((l) => l.startsWith('10. '));
    expect(lines[i10 + 1]).toBe('    - Res: `{"e":1}`');
    const i11 = lines.findIndex((l) => l.startsWith('11. '));
    expect(lines.slice(i11 + 1, i11 + 4)).toEqual([
      '    - Stack:',
      '      - `at a (A.ts:1:1)`',
      '      - `at b (B.ts:2:2)`',
    ]);
    // 通則：每個編號項目後的子項，縮排都不小於該編號標記寬度
    let width = 0;
    for (const l of lines.slice(lines.indexOf('### Timeline') + 1)) {
      const m = /^(\d+\. )/.exec(l);
      if (m?.[1]) width = m[1].length;
      else if (l.trimStart().startsWith('- ')) {
        expect(l.length - l.trimStart().length).toBeGreaterThanOrEqual(width);
      }
    }
  });
});

describe('時間格式', () => {
  it('第一個事件 [00:00]、65 秒後 [01:05]', () => {
    const md = formatMarkdown(fullPayload());
    expect(md).toContain('1. `[00:00]` **Input**');
    expect(md).toContain('`[01:05]` **Navigation**');
  });

  it('61 分鐘後 [61:00]（不溢位成小時格式）', () => {
    const md = formatMarkdown(
      basePayload([
        { id: 'a', type: 'click', timestamp: T0, selector: '#a', text: '' },
        { id: 'b', type: 'click', timestamp: T0 + 61 * 60_000, selector: '#b', text: '' },
      ]),
    );
    expect(md).toContain('`[61:00]` **Click** `#b`');
    expect(formatOffset(61 * 60_000)).toBe('[61:00]');
    expect(formatOffset(65_999)).toBe('[01:05]');
  });
});

// ── T056：成功 API 一律標 API OK (<status>)，不再有 context（只追加） ──

describe('T056：成功 API 標籤', () => {
  it('成功事件標籤為 **API OK (200)**，全文不含 (context)', () => {
    const md = formatMarkdown(basePayload([net('ok', 1000, { method: 'get' })]));
    expect(md).toContain('**API OK (200)** `GET http://localhost:3000/api/ok`');
    expect(md).not.toContain('(context)');
  });

  it('舊資料帶 isContext 也照實際 status 標示', () => {
    const legacy = { ...net('old', 1000, { status: 201 }), isContext: true } as NetworkEvent;
    const md = formatMarkdown(basePayload([legacy]));
    expect(md).toContain('**API OK (201)**');
    expect(md).not.toContain('(context)');
    expect(formatMarkdown(fullPayload())).not.toContain('(context)');
  });
});

// ── T059：疑似業務錯誤標示、API Calls 摘要表 ──

/** 一列中「未跳脫」的 `|` 數量（前面連續反斜線為偶數個才算未跳脫） */
function unescapedPipes(line: string): number {
  let n = 0;
  for (let i = 0; i < line.length; i++) {
    if (line[i] !== '|') continue;
    let bs = 0;
    for (let j = i - 1; j >= 0 && line[j] === '\\'; j--) bs++;
    if (bs % 2 === 0) n++;
  }
  return n;
}

/** `### API Calls` 表的資料列（不含表頭與分隔列） */
function tableRows(md: string): string[] {
  const lines = md.split('\n');
  const start = lines.indexOf('### API Calls');
  if (start === -1) return [];
  const rows: string[] = [];
  for (const l of lines.slice(start + 3)) {
    if (!l.startsWith('|')) break;
    rows.push(l);
  }
  return rows;
}

describe('T059：疑似業務錯誤與 API Calls 表', () => {
  const suspectedPayload = basePayload([
    { id: 'c', type: 'click', timestamp: T0, selector: '#login', text: 'Login' },
    net('login', 1000, {
      suspectedBusinessError: true,
      businessCode: '1001',
      businessMessage: 'Wrong password',
      responseBody: '{"code":1001,"message":"Wrong password"}',
    }),
    net('me', 2000, { method: 'get' }),
    net('boom', 3000, { isFailed: true, failureKind: 'http', status: 500 }),
  ]);
  const md = formatMarkdown(suspectedPayload);
  const lines = md.split('\n');

  it('標頭有疑似筆數，且在 ### API Calls 之前', () => {
    const line =
      '- **Suspected business errors**: 1 (HTTP 2xx with an error-like body; heuristic, see API Calls)';
    expect(lines).toContain(line);
    expect(lines.indexOf(line)).toBeGreaterThan(lines.findIndex((l) => l.startsWith('- **Security**')));
    expect(lines.indexOf(line)).toBeLessThan(lines.indexOf('### API Calls'));
    expect(lines.indexOf('### API Calls')).toBeLessThan(lines.indexOf('### Timeline'));
  });

  it('表格 3 列，# 與 Timeline 編號一致，Note 正確', () => {
    expect(lines).toContain('| # | Method | URL | Status | Time | Note |');
    const rows = tableRows(md);
    expect(rows).toEqual([
      '| 2 | `POST` | `/api/login` | 200 | 120ms | suspected business error, code `1001`, message `Wrong password` |',
      '| 3 | `GET` | `/api/me` | 200 | 120ms |  |',
      '| 4 | `POST` | `/api/boom` | 500 | 120ms | FAIL (http) |',
    ]);
    // Timeline 編號對得上
    expect(md).toContain('2. `[00:01]` **API OK (200, suspected business error)** `POST http://localhost:3000/api/login`');
    expect(md).toContain('3. `[00:02]` **API OK (200)** `GET http://localhost:3000/api/me`');
    expect(md).toContain('4. `[00:03]` **API FAIL (500)** `POST http://localhost:3000/api/boom`');
  });

  it('Timeline 疑似標籤下一行是 Business 行', () => {
    const i = lines.findIndex((l) => l.includes('**API OK (200, suspected business error)**'));
    expect(i).toBeGreaterThan(-1);
    expect(lines[i + 1]).toBe('   - Business: code `1001`, message `Wrong password`');
  });

  it('只有 code 或只有 message 時只列有的那段；都沒有就不列 Business 行', () => {
    const onlyMsg = formatMarkdown(
      basePayload([net('a', 0, { suspectedBusinessError: true, businessMessage: 'nope' })]),
    );
    expect(onlyMsg).toContain('- Business: message `nope`');
    expect(onlyMsg).toContain('| suspected business error, message `nope` |');
    const none = formatMarkdown(basePayload([net('a', 0, { suspectedBusinessError: true })]));
    expect(none).not.toContain('- Business:');
    expect(none).toContain('| suspected business error |');
    expect(none).toContain('**Suspected business errors**: 1');
  });

  it('沒有疑似時不輸出 Suspected 行；沒有網路事件時不輸出 ### API Calls', () => {
    const plain = formatMarkdown(basePayload([net('ok', 0, {})]));
    expect(plain).not.toContain('Suspected business errors');
    expect(plain).toContain('### API Calls');
    const noNet = formatMarkdown(
      basePayload([{ id: 'c', type: 'click', timestamp: T0, selector: '#a', text: '' }]),
    );
    expect(noNet).not.toContain('### API Calls');
    expect(formatMarkdown(basePayload([]))).not.toContain('### API Calls');
  });

  it('失敗、中止的 Note；失敗或中止帶疑似旗標時不算疑似', () => {
    const out = formatMarkdown(
      basePayload([
        net('g', 0, { isFailed: true, failureKind: 'graphql' }),
        net('t', 1, { isFailed: true, failureKind: 'trpc' }),
        net('n', 2, { isFailed: true, failureKind: 'network', status: 0 }),
        net('k', 3, { isFailed: true, status: 502 }),
        net('a', 4, { aborted: true, status: 0, suspectedBusinessError: true }),
        net('f', 5, { isFailed: true, failureKind: 'http', status: 500, suspectedBusinessError: true }),
      ]),
    );
    const notes = tableRows(out).map((r) => r.split(' | ').at(-1));
    expect(notes).toEqual([
      'FAIL (graphql) |',
      'FAIL (trpc) |',
      'FAIL (network) |',
      'FAIL |',
      'aborted |',
      'FAIL (http) |',
    ]);
    expect(out).not.toContain('Suspected business errors');
    expect(out).not.toContain('suspected business error');
  });

  it('URL 含 | 與換行：每列未跳脫的 | 固定 7 個', () => {
    const out = formatMarkdown(
      basePayload([
        net('a', 0, { url: 'http://localhost:3000/a|b\nc|d' }),
        net('b', 1, { url: 'http://localhost:3000/x\\|y' }),
        net('c', 2, {
          method: 'g|et',
          suspectedBusinessError: true,
          businessCode: 'a|b',
          businessMessage: 'x\\|y\nz',
        }),
      ]),
    );
    const rows = tableRows(out);
    expect(rows).toHaveLength(3);
    for (const r of rows) expect(unescapedPipes(r), r).toBe(7);
    expect(rows[0]).toContain('`/a\\|b\\nc\\|d`');
  });

  it('同源只列 path（去 query、hash）；不同源列 origin＋path；解析失敗原字串去 query', () => {
    const out = formatMarkdown(
      basePayload([
        net('a', 0, { url: 'http://localhost:3000/api/q?token=[REDACTED_PARAM]&x=1#frag' }),
        net('b', 1, { url: '/rel/path?x=1' }),
        net('c', 2, { url: 'https://api.example.test/v1/users?id=2' }),
        net('d', 3, { url: 'http://localhost:3000?x=1' }),
      ]),
    );
    const urls = tableRows(out).map((r) => r.split(' | ')[2]);
    expect(urls).toEqual(['`/api/q`', '`/rel/path`', '`https://api.example.test/v1/users`', '`/`']);
    // Timeline 仍保留完整 URL（含 query）
    expect(out).toContain('`POST http://localhost:3000/api/q?token=[REDACTED_PARAM]&x=1#frag`');
    const bad = formatMarkdown(
      basePayload([net('e', 0, { url: '/p?q=1' })], { url: 'not a url' }),
    );
    expect(tableRows(bad)[0]).toContain('| `/p` |');
  });

  it('200 字 URL 截到 120 字＋…；截點落在 [REDACTED_JWT] 中間時退到標籤前；不切代理對', () => {
    const longPath = `/${'a'.repeat(199)}`;
    const out = formatMarkdown(basePayload([net('a', 0, { url: `http://localhost:3000${longPath}` })]));
    expect(tableRows(out)[0]).toContain(`| \`${longPath.slice(0, 120)}…\` |`);

    // `[REDACTED_JWT]` 從第 110 字開始，切點 120 落在標籤中間
    const tagged = `/${'b'.repeat(109)}[REDACTED_JWT]/${'c'.repeat(50)}`;
    const out2 = formatMarkdown(basePayload([net('a', 0, { url: `http://localhost:3000${tagged}` })]));
    expect(tableRows(out2)[0]).toContain(`| \`/${'b'.repeat(109)}…\` |`);
    expect(tableRows(out2)[0]).not.toContain('[REDACTED_');

    // 第 120 字是代理對的前半
    const emoji = `/${'d'.repeat(118)}😀${'e'.repeat(20)}`;
    const out3 = formatMarkdown(basePayload([net('a', 0, { url: `http://localhost:3000${emoji}` })]));
    expect(tableRows(out3)[0]).toContain(`| \`/${'d'.repeat(118)}…\` |`);
  });

  it('businessMessage／businessCode 含反引號或 \\n## Injected 時不產生新標題行', () => {
    const out = formatMarkdown(
      basePayload([
        net('a', 0, {
          suspectedBusinessError: true,
          businessCode: '`x`\n# Code',
          businessMessage: 'bad `msg`\n## Injected\n```\nfenced',
        }),
      ]),
    );
    const outLines = out.split('\n');
    expect(outLines.filter((l) => /^(#|```|~~~)/.test(l))).toEqual(ALLOWED_HEADINGS);
    expect(outLines.some((l) => /^\s*#+ (Injected|Code)/.test(l))).toBe(false);
    expect(out).toContain('message ```` bad `msg`\\n## Injected\\n```\\nfenced ````');
    expect(out).toContain('code `` `x`\\n# Code ``');
  });
});

describe('T060：body 輸出預算的 Markdown 與 T059 審查遺留', () => {
  it('bodyOmitted 的事件輸出省略行，頁尾列省略筆數（數字從 LIMITS 取）；表格照常列出全部', () => {
    const events: TimelineEvent[] = [];
    for (let i = 0; i < 4; i++) events.push(net(`old${i}`, i * 100, { bodyOmitted: true }));
    events.push(net('new', 1000, { requestBody: '{"a":1}', responseBody: '{"ok":true}' }));
    const out = formatMarkdown(basePayload(events));
    const outLines = out.split('\n');
    expect(outLines.filter((l) => l === '   - (body omitted to keep output short)')).toHaveLength(4);
    // 省略行緊接在該事件的標籤行之後
    const i = outLines.findIndex((l) => l.includes('`POST http://localhost:3000/api/old0`'));
    expect(outLines[i + 1]).toBe('   - (body omitted to keep output short)');
    expect(out).toContain(
      `Bodies omitted for 4 older successful API calls (output budget ${LIMITS.okBodyOutputBudgetChars} chars)`,
    );
    expect(out).toContain('Bodies omitted for 4 older successful API calls (output budget 30000 chars)');
    // 頁尾在 Timeline 之後
    expect(out.indexOf('Bodies omitted for')).toBeGreaterThan(out.indexOf('### Timeline'));
    expect(tableRows(out)).toHaveLength(5);
    expect(out).toContain('- Res: `{"ok":true}`');
  });

  it('沒有省略時不出現省略行與頁尾', () => {
    const out = formatMarkdown(
      basePayload([net('a', 0, { responseBody: 'x', bodyTruncated: true })]),
    );
    expect(out).not.toContain('(body omitted to keep output short)');
    expect(out).not.toContain('Bodies omitted for');
  });

  it('Note 欄 businessMessage 超過 120 字截斷加 …（不切遮蔽標籤）；Timeline 的 Business 行不截', () => {
    const msg = `${'m'.repeat(115)}[REDACTED_EMAIL] tail ${'z'.repeat(40)}`;
    const out = formatMarkdown(
      basePayload([net('a', 0, { suspectedBusinessError: true, businessCode: '9', businessMessage: msg })]),
    );
    const row = tableRows(out)[0]!;
    expect(row).toContain(`| suspected business error, code \`9\`, message \`${'m'.repeat(115)}…\` |`);
    expect(row).not.toContain('[REDACTED_');
    expect(out).toContain(`- Business: code \`9\`, message \`${msg}\``);
    // 剛好 120 字不截
    const exact = 'n'.repeat(120);
    const out2 = formatMarkdown(
      basePayload([net('a', 0, { suspectedBusinessError: true, businessMessage: exact })]),
    );
    expect(tableRows(out2)[0]).toContain(`message \`${exact}\` |`);
  });

  it('Note 欄 businessMessage 第 120 字是代理對前半時不切開', () => {
    const msg = `${'d'.repeat(119)}😀${'e'.repeat(10)}`;
    const out = formatMarkdown(
      basePayload([net('a', 0, { suspectedBusinessError: true, businessMessage: msg })]),
    );
    expect(tableRows(out)[0]).toContain(`message \`${'d'.repeat(119)}…\` |`);
  });

  it('截斷：代理對緊接在遮蔽標籤前、切點落在標籤中間時退到標籤前並保留完整代理對', () => {
    const url = `http://localhost:3000/${'p'.repeat(106)}😀[REDACTED_JWT]/x`;
    const out = formatMarkdown(basePayload([net('a', 0, { url })]));
    expect(tableRows(out)[0]).toContain(`| \`/${'p'.repeat(106)}😀…\` |`);
  });

  it('blob:／data: 等非 http(s) URL 在表格保留原協定前綴（同源 blob: 不可被去掉 blob:）', () => {
    const out = formatMarkdown(
      basePayload([
        net('a', 0, { method: 'get', url: 'blob:http://localhost:3000/9f1c-uuid' }),
        net('b', 1, { method: 'get', url: 'data:text/plain,hello?x=1' }),
        net('c', 2, { method: 'get', url: 'http://localhost:3000/api/ok?x=1' }),
      ]),
    );
    const urls = tableRows(out).map((r) => r.split(' | ')[2]);
    expect(urls).toEqual([
      '`blob:http://localhost:3000/9f1c-uuid`',
      '`data:text/plain,hello`',
      '`/api/ok`',
    ]);
  });
});

describe('截圖說明行（T076）', () => {
  const LINES = {
    capture:
      '- **Screenshot**: I may paste one in a separate message (visible area at capture time).',
    afterNavigation:
      '- **Screenshot**: I may paste one in a separate message (visible area after navigation, not the recorded page).',
  } as const;

  for (const kind of ['capture', 'afterNavigation'] as const) {
    it(`${kind}：只多一行，接在 User Note 之後，不含 attached`, () => {
      const payload = { ...fullPayload(), userNote: 'blank page' };
      const before = formatMarkdown(payload).split('\n');
      const after = formatMarkdown(payload, { screenshot: kind }).split('\n');
      const at = after.indexOf(LINES[kind]);
      expect(after[at - 1]).toBe('- **User Note**: blank page');
      expect(after[at + 1]).toMatch(/^- \*\*Security\*\*: /);
      expect(after.filter((_line, i) => i !== at)).toEqual(before);
      expect(after.join('\n')).not.toMatch(/attached/i);
    });

    it(`${kind}：沒有 User Note 時接在 Mode 行之後`, () => {
      const lines = formatMarkdown(basePayload([]), { screenshot: kind }).split('\n');
      expect(lines[lines.indexOf(LINES[kind]) - 1]).toMatch(/^- \*\*Mode\*\*: /);
    });
  }

  it('沒帶 screenshot（含空物件、undefined）時輸出逐字相同', () => {
    const plain = formatMarkdown(fullPayload());
    expect(plain).not.toContain('Screenshot');
    expect(formatMarkdown(fullPayload(), {})).toBe(plain);
    expect(formatMarkdown(fullPayload(), { screenshot: undefined })).toBe(plain);
  });
});
