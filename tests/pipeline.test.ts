// pipeline：挑選合併 → 遮蔽 → 截斷 → Markdown → token 估算（T009 兩段式 API）
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { buildPayload, preparePayload, renderPayload } from '../src/core/pipeline.ts';
import type { PayloadMeta, RedactFn } from '../src/core/pipeline.ts';
import { countRedactionTags } from '../src/core/redactor.ts';
import { findRedactionSpans, splitRedactionTags } from '../src/core/redactionSpans.ts';

// 包住真的 createRedactor，數「遮蔽函式實際被呼叫幾次」（行為不變）
const redactCalls = vi.hoisted(() => ({ count: 0 }));
vi.mock('../src/core/redactor.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/core/redactor.ts')>();
  return {
    ...actual,
    createRedactor: (opts: Parameters<typeof actual.createRedactor>[0]) => {
      const inner = actual.createRedactor(opts);
      return (payload: Parameters<RedactFn>[0]) => {
        redactCalls.count += 1;
        return inner(payload);
      };
    },
  };
});
import { estimateTokens } from '../src/core/tokenEstimate.ts';
import type { NetworkEvent, TimelineEvent } from '../src/types/index.ts';

const META: PayloadMeta = {
  url: 'http://localhost:3000/',
  viewport: '1280x720',
  userAgent: 'UA',
  mode: 'manual',
  durationSec: 10,
  lateInjection: false,
  notCaptured: [],
  dropped: { quota: 0, expired: 0 },
};

const SETTINGS = {
  maxBodyChars: 2048,
  defaultPromptPreset: 'generic' as const,
  // T009：PipelineSettings 新增的兩個欄位（值同 DEFAULT_SETTINGS）
  redactPii: true,
  customBlacklist: [] as string[],
};

function events(): TimelineEvent[] {
  const fail: NetworkEvent = {
    id: 'f1',
    type: 'network',
    timestamp: 2000,
    method: 'POST',
    url: 'http://localhost:3000/api/login?token=secret',
    status: 401,
    durationMs: 50,
    isFailed: true,
    failureKind: 'http',
    requestBody: '{"password":"secret"}',
  };
  const ok: NetworkEvent = {
    ...fail,
    id: 'o1',
    timestamp: 1000,
    status: 200,
    isFailed: false,
    url: 'http://localhost:3000/api/me',
  };
  delete ok.failureKind;
  return [
    ok,
    fail,
    {
      id: 'o2',
      type: 'network',
      timestamp: 3000,
      method: 'GET',
      url: '/x',
      status: 200,
      durationMs: 1,
      isFailed: false,
    },
  ];
}

/**
 * 假遮蔽：把字串中的 secret 換成 [REDACTED_FIELD]
 * （T009：摘要改由輸出中的標籤計算，假遮蔽要產生真的標籤才算得到；回傳的 summary 故意給錯，確認不被採用）
 */
const fakeRedact: RedactFn = (payload) => {
  const replaced = JSON.parse(
    JSON.stringify(payload, (_k, v: unknown) => {
      if (typeof v === 'string' && v.includes('secret')) {
        return v.replaceAll('secret', '[REDACTED_FIELD]');
      }
      return v;
    }),
  ) as typeof payload;
  return { payload: replaced, summary: { totalRedacted: 99, breakdown: { TEST: 99 } } };
};

describe('buildPayload', () => {
  it('未給 redact：預設依設定遮蔽，summary 等於輸出中的標籤數', () => {
    const { payload, markdown } = buildPayload(events(), META, SETTINGS);
    // f1 的 URL `?token=secret` → PARAM；f1、o1 的 body `{"password":"secret"}` → FIELD ×2
    expect(payload.redactionSummary.totalRedacted).toBe(3);
    expect(payload.redactionSummary.breakdown).toEqual({ PARAM: 1, FIELD: 2 });
    expect(markdown).not.toContain('secret');
    expect(markdown).toContain('Redacted 3 items');
  });

  it('給假 redact：markdown 不含 secret，summary 反映遮蔽數', () => {
    const { payload, markdown } = buildPayload(events(), META, SETTINGS, { redact: fakeRedact });
    expect(markdown).not.toContain('secret');
    expect(markdown).toContain('[REDACTED_FIELD]');
    // f1 的 url＋body、o1（成功 API，沿用 f1 的 body）各含 secret → 共 3 處
    expect(payload.redactionSummary.totalRedacted).toBe(3);
    expect(markdown).toContain('Redacted 3 items');
  });

  it('套用壓縮規則、估算 token、帶入 meta 與預設', () => {
    const { payload, markdown } = buildPayload(events(), { ...META, userNote: 'note' }, SETTINGS);
    expect(payload.events.map((e) => e.id)).toEqual(['o1', 'f1', 'o2']);
    expect(payload.estimatedTokens).toBe(estimateTokens(markdown));
    expect(payload.estimatedTokens).toBeGreaterThan(0);
    expect(payload.promptPreset).toBe('generic');
    expect(payload.userNote).toBe('note');
    expect(payload.mode).toBe('manual');
  });

  it('meta.promptPreset 優先於設定預設', () => {
    const { payload, markdown } = buildPayload(
      events(),
      { ...META, promptPreset: 'backend' },
      SETTINGS,
    );
    expect(payload.promptPreset).toBe('backend');
    expect(markdown.startsWith('You are a senior backend engineer.')).toBe(true);
  });

  it('依設定截斷 body', () => {
    const raw = events();
    (raw[1] as NetworkEvent).responseBody = 'z'.repeat(5000);
    const { payload } = buildPayload(raw, META, { ...SETTINGS, maxBodyChars: 100 });
    const fail = payload.events.find((e) => e.id === 'f1') as NetworkEvent;
    expect(fail.responseBody).toHaveLength(100);
    expect(fail.bodyTruncated).toBe(true);
  });
});

// ── T009 ──

const JWT_HEADER = 'eyJhbGciOiJIUzI1NiJ9';
const JWT = `${JWT_HEADER}.eyJzdWIiOiIxMjM0NTY3ODkwIn0.dBjftJeZ4CVPmB92K27uhbUJU1p1r_wW1gFWFOEjXk`;

/** 只有一筆失敗請求，responseBody 自訂 */
function failWithBody(responseBody: string, extra: Partial<NetworkEvent> = {}): TimelineEvent[] {
  return [
    {
      id: 'f1',
      type: 'network',
      timestamp: 1000,
      method: 'GET',
      url: 'http://localhost:3000/api/x',
      status: 500,
      durationMs: 5,
      isFailed: true,
      failureKind: 'http',
      responseBody,
      ...extra,
    },
  ];
}

function resBody(payload: { events: TimelineEvent[] }): string {
  return (payload.events[0] as NetworkEvent).responseBody ?? '';
}

describe('遮蔽與截斷的順序（先遮後截）', () => {
  it('JWT 跨過截斷點：輸出不含 JWT 任何一段', () => {
    // 截斷點正好落在 JWT 第一段之後：先截斷的話只剩 header 段，JWT 規則（至少兩段）抓不到
    const prefix = 'x'.repeat(80) + ' ';
    const max = prefix.length + JWT_HEADER.length;
    const { payload, markdown } = buildPayload(failWithBody(`${prefix}${JWT} tail`), META, {
      ...SETTINGS,
      maxBodyChars: max,
    });
    expect(markdown).not.toContain(JWT_HEADER);
    expect(markdown).not.toContain('eyJ');
    expect(resBody(payload).length).toBeLessThanOrEqual(max);
  });

  it('截斷點落在標籤中間：退到標籤開頭，不留半個標籤，被截掉的標籤不計入摘要', () => {
    const prefix = 'a'.repeat(95) + ' ';
    // 遮蔽後為 prefix + [REDACTED_JWT] + ' tail'；切點落在 `[REDACTED_JW` 之後
    const max = prefix.length + '[REDACTED_JW'.length;
    const { payload, markdown } = buildPayload(failWithBody(`${prefix}${JWT} tail`), META, {
      ...SETTINGS,
      maxBodyChars: max,
    });
    expect(resBody(payload)).toBe(prefix);
    expect(markdown).not.toContain('[REDACTED_JW');
    expect(markdown).not.toContain('eyJ');
    expect(payload.redactionSummary.totalRedacted).toBe(0);
    expect(markdown).toContain('Redacted 0 items');
  });

  it('切點剛好在標籤結尾：標籤完整保留並計入', () => {
    const prefix = 'a'.repeat(95) + ' ';
    const max = prefix.length + '[REDACTED_JWT]'.length;
    const { payload } = buildPayload(failWithBody(`${prefix}${JWT} tail`), META, {
      ...SETTINGS,
      maxBodyChars: max,
    });
    expect(resBody(payload)).toBe(`${prefix}[REDACTED_JWT]`);
    expect(payload.redactionSummary).toEqual({ totalRedacted: 1, breakdown: { JWT: 1 } });
  });
});

describe('摘要以實際輸出為準', () => {
  it('Authorization header 不輸出也不計入；totalRedacted＝Markdown（不含備註）中的標籤數', () => {
    const raw = failWithBody('{"token":"abc.def.ghi","error":"denied"}', {
      url: 'http://localhost:3000/api/secret?token=abc.def.ghi',
      requestHeaders: { Authorization: 'Bearer abc.def.ghi.jkl.mno.pqr', 'X-Trace': '1' },
    });
    // 備註裡故意放一個標籤字樣：不可計入
    const { payload, markdown } = buildPayload(
      raw,
      { ...META, userNote: 'see [REDACTED_EMAIL] here' },
      SETTINGS,
    );
    expect(markdown).not.toContain('Authorization');
    expect(markdown).not.toContain('abc.def.ghi');
    const withoutNote = markdown
      .split('\n')
      .filter((line) => !line.startsWith('- **User Note**'))
      .join('\n');
    expect(payload.redactionSummary).toEqual(countRedactionTags(withoutNote));
    // URL 的 PARAM＋body 的 FIELD；header 的 HEADER 不算
    expect(payload.redactionSummary).toEqual({ totalRedacted: 2, breakdown: { PARAM: 1, FIELD: 1 } });
    expect(markdown).toContain(`Redacted ${payload.redactionSummary.totalRedacted} items`);
    // 含備註的整份全文比摘要多 1（備註裡那個）
    expect(countRedactionTags(markdown).totalRedacted).toBe(3);
  });

  it('依設定套用自訂黑名單與 redactPii', () => {
    const raw = failWithBody('ProjectFalcon failed for ada@example.com');
    const on = buildPayload(raw, META, { ...SETTINGS, customBlacklist: ['ProjectFalcon'] });
    expect(on.markdown).not.toContain('ProjectFalcon');
    expect(on.markdown).toContain('[REDACTED_CUSTOM]');
    expect(on.markdown).toContain('[REDACTED_EMAIL]');
    const off = buildPayload(raw, META, { ...SETTINGS, redactPii: false });
    expect(off.markdown).toContain('ProjectFalcon');
    expect(off.markdown).toContain('ada@example.com');
  });
});

describe('全文導覽與摘要同一口徑（D003 第 9 項）', () => {
  it('備註含 [REDACTED_EMAIL]：導覽標籤數＝totalRedacted，備註那個不算', () => {
    const raw = failWithBody('{"token":"abc.def.ghi"}');
    const { payload, markdown } = buildPayload(
      raw,
      { ...META, userNote: 'mail [REDACTED_EMAIL] [REDACTED_JWT]' },
      SETTINGS,
    );
    const spans = findRedactionSpans(markdown);
    expect(payload.redactionSummary.totalRedacted).toBe(1);
    expect(spans).toHaveLength(payload.redactionSummary.totalRedacted);
    // 標出來的都不在備註行
    const noteLine = markdown.split('\n').find((l) => l.startsWith('- **User Note**')) ?? '';
    const noteStart = markdown.indexOf(noteLine);
    for (const s of spans) {
      expect(s.start >= noteStart && s.end <= noteStart + noteLine.length).toBe(false);
    }
  });

  it('網頁內容含未知種類 [REDACTED_FOO]：不計入導覽，總數＝totalRedacted', () => {
    const raw = failWithBody('weird [REDACTED_FOO] and {"password":"hunter2"}');
    const { payload, markdown } = buildPayload(raw, META, SETTINGS);
    expect(markdown).toContain('[REDACTED_FOO]');
    const spans = findRedactionSpans(markdown);
    expect(spans).toHaveLength(payload.redactionSummary.totalRedacted);
    expect(spans.map((s) => markdown.slice(s.start, s.end))).not.toContain('[REDACTED_FOO]');
    expect(splitRedactionTags(markdown).join('')).toBe(markdown);
  });

  it('網頁內容偽造的 User Note 行（在 Timeline 之後）照常計數', () => {
    const raw = failWithBody('x\n- **User Note**: [REDACTED_JWT]');
    const { payload, markdown } = buildPayload(raw, META, SETTINGS);
    expect(findRedactionSpans(markdown)).toHaveLength(payload.redactionSummary.totalRedacted);
  });
});

describe('findRedactionSpans 邊界（第 1 輪退件第 1、5 點）', () => {
  for (const [name, sep] of [
    ['U+2028', ' '],
    ['U+2029', ' '],
  ] as const) {
    it(`備註含 ${name} 後接標籤字樣：整行都算備註，導覽總數＝totalRedacted`, () => {
      const raw = failWithBody('{"token":"abc.def.ghi"}');
      const { payload, markdown } = buildPayload(
        raw,
        { ...META, userNote: `foo${sep} [REDACTED_EMAIL] [REDACTED_JWT]` },
        SETTINGS,
      );
      expect(payload.redactionSummary.totalRedacted).toBe(1);
      expect(findRedactionSpans(markdown)).toHaveLength(payload.redactionSummary.totalRedacted);
    });
  }

  it('手寫 Markdown：表頭的備註行不算，Timeline 之後的 User Note 行照常計數', () => {
    const md = [
      'prompt',
      '## Bug Repro Timeline',
      '- **User Note**: mine [REDACTED_EMAIL]',
      '- **Security**: Redacted 2 items',
      '',
      '### Timeline',
      '1. `0s` body [REDACTED_PARAM]',
      '- **User Note**: [REDACTED_JWT]',
    ].join('\n');
    const texts = findRedactionSpans(md).map((s) => md.slice(s.start, s.end));
    expect(texts).toEqual(['[REDACTED_PARAM]', '[REDACTED_JWT]']);
  });

  it('沒有 ### Timeline：整份視為表頭，第一個 User Note 行不算，其他照算', () => {
    const md = 'x [REDACTED_PARAM]\n- **User Note**: [REDACTED_JWT]\ny [REDACTED_FIELD]';
    const texts = findRedactionSpans(md).map((s) => md.slice(s.start, s.end));
    expect(texts).toEqual(['[REDACTED_PARAM]', '[REDACTED_FIELD]']);
    // 備註行在第一行
    const first = '- **User Note**: [REDACTED_JWT]\nz [REDACTED_CARD]';
    expect(findRedactionSpans(first).map((s) => first.slice(s.start, s.end))).toEqual([
      '[REDACTED_CARD]',
    ]);
  });
});

describe('兩段式 API：preparePayload／renderPayload', () => {
  beforeEach(() => {
    redactCalls.count = 0;
  });

  it('renderPayload 改備註／Prompt 時不重新遮蔽（spy）', () => {
    const prepared = preparePayload(events(), META, SETTINGS);
    expect(redactCalls.count).toBe(1);

    const a = renderPayload(prepared, { promptPreset: 'generic' });
    const b = renderPayload(prepared, { userNote: 'blank page', promptPreset: 'generic' });
    const c = renderPayload(prepared, { userNote: 'blank page', promptPreset: 'backend' });
    expect(redactCalls.count).toBe(1);

    expect(a.markdown).not.toContain('User Note');
    expect(b.markdown).toContain('**User Note**: blank page');
    expect(c.markdown.startsWith('You are a senior backend engineer.')).toBe(true);
    expect(c.payload.promptPreset).toBe('backend');
    expect(c.payload.estimatedTokens).toBe(estimateTokens(c.markdown));
    // 摘要沿用 prepare 的結果
    expect(c.payload.redactionSummary).toBe(prepared.redactionSummary);
  });

  it('prepare 的結果不含備註與 Prompt；buildPayload＝兩段組合', () => {
    const prepared = preparePayload(events(), { ...META, userNote: 'x', promptPreset: 'backend' }, SETTINGS);
    expect('userNote' in prepared).toBe(false);
    expect('promptPreset' in prepared).toBe(false);
    const viaBuild = buildPayload(events(), { ...META, userNote: 'x' }, SETTINGS);
    const viaTwo = renderPayload(prepared, { userNote: 'x', promptPreset: 'generic' });
    expect(viaTwo).toEqual(viaBuild);
  });
});

// ── T059：保留範圍變大後，成功 API 與疑似業務錯誤欄位也要遮蔽（architecture 18.7） ──

describe('T059：沒有失敗請求時的遮蔽', () => {
  const FAKE_ACCESS = 'atk_FAKEaccess_7Qm2Lx9Pz4Rv8Ns1';
  const FAKE_REFRESH = 'rtk_FAKErefresh_3Kd8Wj5Hb2Yc6Tf0';
  const FAKE_JWT = `${JWT_HEADER}.eyJ1c2VyIjoiZmFrZSJ9.FakeSignature_abcDEF123456`;
  const EMAIL = 'alice@example.test';

  function okNet(id: string, ts: number, extra: Partial<NetworkEvent>): NetworkEvent {
    return {
      id,
      type: 'network',
      timestamp: ts,
      method: 'POST',
      url: `http://localhost:3000/api/${id}`,
      status: 200,
      durationMs: 10,
      isFailed: false,
      ...extra,
    };
  }

  const raw: TimelineEvent[] = [
    okNet('login', 1000, {
      requestBody: '{"username":"bob","password":"hunter2-FAKE"}',
      responseBody: `{"code":0,"data":{"access_token":"${FAKE_ACCESS}","refresh_token":"${FAKE_REFRESH}"}}`,
    }),
    okNet('session', 2000, { responseBody: `{"token":"${FAKE_JWT}"}` }),
    okNet('profile', 3000, {
      suspectedBusinessError: true,
      businessCode: '404',
      businessMessage: `user ${EMAIL} not found`,
      responseBody: '{"code":404,"message":"not found"}',
    }),
  ];
  const { payload, markdown } = buildPayload(raw, META, SETTINGS);

  it('前提：三筆都是成功請求、都有保留', () => {
    expect(payload.events.map((e) => e.id)).toEqual(['login', 'session', 'profile']);
    expect(payload.events.every((e) => e.type === 'network' && !e.isFailed)).toBe(true);
  });

  it('登入回應的 access_token、refresh_token、token 都被遮', () => {
    for (const secret of [FAKE_ACCESS, FAKE_REFRESH, FAKE_JWT, JWT_HEADER]) {
      expect(markdown, secret).not.toContain(secret);
    }
    expect(markdown).toContain('[REDACTED_');
    // T060（T059 審查遺留）：直接檢查 payload 的 responseBody
    const res = payload.events.map((e) => (e.type === 'network' ? (e.responseBody ?? '') : ''));
    expect(res[0]).toContain('"access_token":"[REDACTED_');
    expect(res[0]).toContain('"refresh_token":"[REDACTED_');
    expect(res[1]).toContain('"token":"[REDACTED_');
  });

  it('成功請求 requestBody 的 password 值被遮', () => {
    expect(markdown).not.toContain('hunter2-FAKE');
    const req = (payload.events[0] as NetworkEvent).requestBody ?? '';
    expect(req).toContain('"password":"[REDACTED_');
  });

  it('businessMessage 內的 Email 被遮且計入摘要（出現在 Note 欄與 Business 行，共 2 次）', () => {
    expect(markdown).not.toContain(EMAIL);
    expect(markdown).toContain('[REDACTED_EMAIL]');
    const ev = payload.events[2] as NetworkEvent;
    expect(ev.businessMessage).toBe('user [REDACTED_EMAIL] not found');
    // 口徑：輸出中出現的遮蔽標籤次數（與抽屜高亮一致）
    expect(payload.redactionSummary.breakdown['EMAIL']).toBe(2);
    expect(payload.redactionSummary).toEqual(countRedactionTags(markdown));
    expect(findRedactionSpans(markdown)).toHaveLength(payload.redactionSummary.totalRedacted);
  });

  it('redactPii 關閉時 Email 原樣保留（對照組）', () => {
    const off = buildPayload(raw, META, { ...SETTINGS, redactPii: false });
    expect(off.markdown).toContain(EMAIL);
  });
});

describe('T060：成功 API body 輸出預算', () => {
  /**
   * 第 i 筆成功 API：req 2,400＋res 2,500 字（遮蔽後約 4,901）；res 開頭含一個 Email。
   * 6 筆約 29,406 ≤ 30,000、7 筆超過 → 保留最新 6 筆
   */
  function okBig(i: number): NetworkEvent {
    const res = `{"note":"mail u${i}@example.test","pad":"${'r'.repeat(2500)}"}`.slice(0, 2500);
    return {
      id: `ok${i}`,
      type: 'network',
      timestamp: 1000 * (i + 1),
      method: 'GET',
      url: `http://localhost:3000/api/item${i}`,
      status: 200,
      durationMs: 5,
      isFailed: false,
      requestBody: 'q'.repeat(2400),
      responseBody: res,
    };
  }
  const BIG_SETTINGS = { ...SETTINGS, maxBodyChars: 5120 };

  it('10 筆各約 4,900 字：最舊 4 筆省略 body，頁尾列 4 筆；摘要表仍 10 列；被省略的 body 不計入遮蔽摘要', () => {
    const raw = Array.from({ length: 10 }, (_, i) => okBig(i));
    const { payload, markdown } = buildPayload(raw, META, BIG_SETTINGS);
    const nets = payload.events.filter((e): e is NetworkEvent => e.type === 'network');
    expect(nets.map((e) => e.bodyOmitted === true)).toEqual([
      true, true, true, true, false, false, false, false, false, false,
    ]);
    // 遮蔽後的長度仍落在預算內，前提成立：保留的 6 筆確實有 body
    for (const e of nets.slice(4)) expect(e.responseBody).toContain('[REDACTED_EMAIL]');
    expect(markdown.split('\n').filter((l) => l.endsWith('- (body omitted to keep output short)'))).toHaveLength(4);
    expect(markdown).toContain(
      'Bodies omitted for 4 older successful API calls (output budget 30000 chars)',
    );
    const tableStart = markdown.indexOf('### API Calls');
    const table = markdown.slice(tableStart, markdown.indexOf('### Timeline'));
    for (let i = 0; i < 10; i++) expect(table).toContain(`/api/item${i}\``);
    // 只有保留 body 的 6 筆的 Email 會出現在輸出中
    expect(payload.redactionSummary.breakdown['EMAIL']).toBe(6);
    expect(payload.redactionSummary).toEqual(countRedactionTags(markdown));
  });

  it('合計未超過預算時不省略，也沒有頁尾', () => {
    const raw = Array.from({ length: 6 }, (_, i) => okBig(i));
    const { payload, markdown } = buildPayload(raw, META, BIG_SETTINGS);
    expect(payload.events.some((e) => e.type === 'network' && e.bodyOmitted)).toBe(false);
    expect(markdown).not.toContain('(body omitted to keep output short)');
    expect(markdown).not.toContain('Bodies omitted for');
  });
});

describe('renderPayload 的 screenshot 選項（T076）', () => {
  for (const screenshot of ['capture', 'afterNavigation'] as const) {
    it(`${screenshot}：Markdown 多一行、estimatedTokens 跟著增加、redactionSummary 不變`, () => {
      const prepared = preparePayload(events(), META, SETTINGS);
      const plain = renderPayload(prepared, { promptPreset: 'generic' });
      const shot = renderPayload(prepared, { promptPreset: 'generic', screenshot });
      expect(shot.markdown.split('\n')).toHaveLength(plain.markdown.split('\n').length + 1);
      expect(shot.markdown).toContain('- **Screenshot**: I may paste one');
      expect(shot.payload.estimatedTokens).toBe(estimateTokens(shot.markdown));
      expect(shot.payload.estimatedTokens).toBeGreaterThan(plain.payload.estimatedTokens);
      // 前提：這份資料確實有遮蔽，摘要不是空的
      expect(plain.payload.redactionSummary.totalRedacted).toBeGreaterThan(0);
      expect(shot.payload.redactionSummary).toEqual(plain.payload.redactionSummary);
      expect(countRedactionTags(shot.markdown)).toEqual(plain.payload.redactionSummary);
    });
  }
});
