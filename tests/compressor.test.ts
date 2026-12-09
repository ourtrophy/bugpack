// compressor：網路保留規則、Console 去重、body 截斷
import { describe, expect, it } from 'vitest';
import {
  applyOkBodyBudget,
  compress,
  selectAndMerge,
  truncateBodies,
} from '../src/core/compressor.ts';
import type { ClickEvent, ConsoleEvent, NetworkEvent, TimelineEvent } from '../src/types/index.ts';

const OPTS = { maxBodyChars: 2048 };

function net(
  id: string,
  timestamp: number,
  isFailed: boolean,
  extra: Partial<NetworkEvent> = {},
): NetworkEvent {
  return {
    id,
    type: 'network',
    timestamp,
    method: 'GET',
    url: `/api/${id}`,
    status: isFailed ? 500 : 200,
    durationMs: 10,
    isFailed,
    ...(isFailed ? { failureKind: 'http' as const } : {}),
    ...extra,
  };
}

function con(
  id: string,
  timestamp: number,
  level: ConsoleEvent['level'],
  message: string,
  stack?: string,
): ConsoleEvent {
  return { id, type: 'console', timestamp, level, message, count: 1, ...(stack ? { stack } : {}) };
}

function networkOf(events: TimelineEvent[]): NetworkEvent[] {
  return events.filter((e): e is NetworkEvent => e.type === 'network');
}

describe('compress：網路請求保留規則', () => {
  it('OK1、OK2、OK3、FAIL1、OK4、OK5、FAIL2、OK6 → 8 筆全保留（T056）', () => {
    const seq = [
      net('OK1', 1000, false),
      net('OK2', 2000, false),
      net('OK3', 3000, false),
      net('FAIL1', 4000, true),
      net('OK4', 5000, false),
      net('OK5', 6000, false),
      net('FAIL2', 7000, true),
      net('OK6', 8000, false),
    ];
    const out = networkOf(compress(seq, OPTS));
    expect(out.map((e) => e.id)).toEqual([
      'OK1',
      'OK2',
      'OK3',
      'FAIL1',
      'OK4',
      'OK5',
      'FAIL2',
      'OK6',
    ]);
    for (const e of out) expect(e).not.toHaveProperty('isContext');
  });

  it('輸入順序打亂時仍依時間排序與判斷', () => {
    const seq = [
      net('FAIL2', 7000, true),
      net('OK5', 6000, false),
      net('OK1', 1000, false),
      net('FAIL1', 4000, true),
      net('OK4', 5000, false),
    ];
    expect(networkOf(compress(seq, OPTS)).map((e) => e.id)).toEqual([
      'OK1',
      'FAIL1',
      'OK4',
      'OK5',
      'FAIL2',
    ]);
  });

  it('只有成功 API → 3 筆全保留（T056）', () => {
    const seq = [net('OK1', 1000, false), net('OK2', 2000, false), net('OK3', 3000, false)];
    expect(networkOf(compress(seq, OPTS)).map((e) => e.id)).toEqual(['OK1', 'OK2', 'OK3']);
  });

  it('失敗前後的成功 API 都保留（T056）', () => {
    const seq = [net('OK1', 1000, false), net('FAIL1', 2000, true), net('OK2', 3000, false)];
    const out = networkOf(compress(seq, OPTS));
    expect(out.map((e) => e.id)).toEqual(['OK1', 'FAIL1', 'OK2']);
    expect(out[0]).not.toHaveProperty('isContext');
  });

  it('中止的請求保留，不帶 isContext', () => {
    const seq = [
      net('OK1', 1000, false),
      net('FAIL1', 2000, true),
      net('OK2', 3000, false),
      net('ABORT', 4000, false, { aborted: true, status: 0 }),
    ];
    const out = networkOf(compress(seq, OPTS));
    expect(out.map((e) => e.id)).toEqual(['OK1', 'FAIL1', 'OK2', 'ABORT']);
    expect(out[3]).not.toHaveProperty('isContext');
  });

  it('不改動輸入物件', () => {
    const ok = net('OK1', 1000, false);
    compress([ok, net('FAIL1', 2000, true)], OPTS);
    expect(ok).not.toHaveProperty('isContext');
  });

  it('非網路、非 console 事件原樣保留', () => {
    const click: ClickEvent = {
      id: 'c1',
      type: 'click',
      timestamp: 500,
      selector: '#btn',
      text: 'Go',
    };
    const out = compress([net('OK1', 1000, false), click], OPTS);
    expect(out).toEqual([click, net('OK1', 1000, false)]);
  });
});

describe('compress：Console 去重', () => {
  it('3 筆相同 error 合併成 count: 3，時間與 id 用第一次', () => {
    const seq = [
      con('e1', 1000, 'error', 'TypeError: x is null', 'at a (A.tsx:1:1)\nat b (B.tsx:2:2)'),
      con('e2', 2000, 'error', 'TypeError: x is null', 'at a (A.tsx:1:1)\nat c (C.tsx:3:3)'),
      con('e3', 3000, 'error', 'TypeError: x is null', 'at a (A.tsx:1:1)'),
    ];
    const out = compress(seq, OPTS) as ConsoleEvent[];
    expect(out).toHaveLength(1);
    expect(out[0]).toMatchObject({ id: 'e1', timestamp: 1000, count: 3 });
  });

  it('相同訊息但一筆 error 一筆 warn 不合併', () => {
    const seq = [con('e1', 1000, 'error', 'same'), con('w1', 2000, 'warn', 'same')];
    const out = compress(seq, OPTS) as ConsoleEvent[];
    expect(out.map((e) => [e.id, e.count])).toEqual([
      ['e1', 1],
      ['w1', 1],
    ]);
  });

  it('相同訊息但 stack 第一行不同不合併', () => {
    const seq = [
      con('e1', 1000, 'error', 'same', 'at a (A.tsx:1:1)'),
      con('e2', 2000, 'error', 'same', 'at z (Z.tsx:9:9)'),
    ];
    expect(compress(seq, OPTS)).toHaveLength(2);
  });

  it('已有 count 的事件合併時累加', () => {
    const a = { ...con('e1', 1000, 'error', 'm'), count: 2 };
    const b = { ...con('e2', 2000, 'error', 'm'), count: 3 };
    const out = compress([a, b], OPTS) as ConsoleEvent[];
    expect(out[0]?.count).toBe(5);
    expect(a.count).toBe(2);
  });
});

describe('compress：maxBodyChars 異常值', () => {
  const body = 'x'.repeat(5000);
  const lengthWith = (maxBodyChars: number) =>
    networkOf(compress([net('F', 1000, true, { responseBody: body })], { maxBodyChars }))[0]
      ?.responseBody?.length;

  it('NaN、Infinity 改用預設 2048', () => {
    expect(lengthWith(Number.NaN)).toBe(2048);
    expect(lengthWith(Number.POSITIVE_INFINITY)).toBe(2048);
    expect(lengthWith(Number.NEGATIVE_INFINITY)).toBe(2048);
  });

  it('小數無條件捨去、超過上限以 5120 為準', () => {
    expect(lengthWith(100.7)).toBe(100);
    expect(lengthWith(99_999)).toBe(5000);
    const long = 'y'.repeat(6000);
    const out = networkOf(
      compress([net('F', 1000, true, { responseBody: long })], { maxBodyChars: 99_999 }),
    );
    expect(out[0]?.responseBody).toHaveLength(5120);
  });
});

describe('compress：body 截斷', () => {
  it('maxBodyChars 2048 時 5000 字 body 變 2048 字且 bodyTruncated: true', () => {
    const body = 'x'.repeat(5000);
    const out = networkOf(
      compress([net('FAIL1', 1000, true, { responseBody: body, requestBody: body })], OPTS),
    );
    expect(out[0]?.responseBody).toHaveLength(2048);
    expect(out[0]?.requestBody).toHaveLength(2048);
    expect(out[0]?.bodyTruncated).toBe(true);
  });

  it('未超過上限時不截斷、不標 bodyTruncated', () => {
    const out = networkOf(compress([net('FAIL1', 1000, true, { responseBody: 'short' })], OPTS));
    expect(out[0]?.responseBody).toBe('short');
    expect(out[0]?.bodyTruncated).toBeUndefined();
  });

  it('成功 API 的 body 也截斷', () => {
    const body = 'y'.repeat(3000);
    const out = networkOf(
      compress([net('OK1', 1000, false, { responseBody: body }), net('FAIL1', 2000, true)], OPTS),
    );
    expect(out[0]?.responseBody).toHaveLength(2048);
    expect(out[0]?.bodyTruncated).toBe(true);
  });
});

// ── T009：拆出 selectAndMerge／truncateBodies（只追加） ──

describe('selectAndMerge／truncateBodies', () => {
  it('selectAndMerge 不截斷 body', () => {
    const out = selectAndMerge([net('f', 1, true, { responseBody: 'z'.repeat(9000) })]);
    expect((out[0] as NetworkEvent).responseBody).toHaveLength(9000);
    expect((out[0] as NetworkEvent).bodyTruncated).toBeUndefined();
  });

  it('切點落在標籤中間：往前退到標籤開頭', () => {
    const body = `${'a'.repeat(10)}[REDACTED_JWT]tail`;
    for (let max = 11; max < 24; max += 1) {
      const out = truncateBodies([net('f', 1, true, { responseBody: body })], max);
      const res = (out[0] as NetworkEvent).responseBody;
      expect(res, `max=${max}`).toBe('a'.repeat(10));
      expect((out[0] as NetworkEvent).bodyTruncated).toBe(true);
    }
    // 剛好切在標籤結尾：完整保留
    const exact = truncateBodies([net('f', 1, true, { requestBody: body })], 24);
    expect((exact[0] as NetworkEvent).requestBody).toBe(`${'a'.repeat(10)}[REDACTED_JWT]`);
  });

  it('切點前的 `[` 不是標籤：照原切點', () => {
    const body = `[note] ${'b'.repeat(50)}`;
    const out = truncateBodies([net('f', 1, true, { responseBody: body })], 3);
    expect((out[0] as NetworkEvent).responseBody).toBe('[no');
  });

  it('compress＝selectAndMerge 後 truncateBodies', () => {
    const events = [
      net('o', 1, false, { responseBody: 'y'.repeat(3000) }),
      net('f', 2, true, { responseBody: 'z'.repeat(3000) }),
      con('c1', 3, 'error', 'boom'),
      con('c2', 4, 'error', 'boom'),
    ];
    expect(compress(events, { maxBodyChars: 100 })).toEqual(
      truncateBodies(selectAndMerge(events), 100),
    );
  });
});

// ── T056：網路事件一律保留、isContext 廢除（只追加） ──

describe('T056：selectAndMerge 保留所有網路事件', () => {
  it('沒有失敗請求、只有 3 筆成功 API → 輸出 3 筆，皆無 isContext', () => {
    const out = networkOf(
      selectAndMerge([net('OK1', 1000, false), net('OK2', 2000, false), net('OK3', 3000, false)]),
    );
    expect(out.map((e) => e.id)).toEqual(['OK1', 'OK2', 'OK3']);
    for (const e of out) expect(e).not.toHaveProperty('isContext');
  });

  it('OK1、OK2、OK3、FAIL1、OK4、OK5、FAIL2、OK6（打亂輸入）→ 8 筆全在、依時間排序', () => {
    const ids = ['OK1', 'OK2', 'OK3', 'FAIL1', 'OK4', 'OK5', 'FAIL2', 'OK6'];
    const seq = ids.map((id, i) => net(id, (i + 1) * 1000, id.startsWith('FAIL')));
    const shuffled = [seq[5], seq[2], seq[7], seq[0], seq[6], seq[3], seq[1], seq[4]].filter(
      (e): e is NetworkEvent => e !== undefined,
    );
    const out = networkOf(selectAndMerge(shuffled));
    expect(out.map((e) => e.id)).toEqual(ids);
    expect(out.map((e) => e.timestamp)).toEqual([1000, 2000, 3000, 4000, 5000, 6000, 7000, 8000]);
  });

  it('輸入帶 isContext: true（舊資料、偽造）→ 輸出沒有 isContext，且不改動輸入', () => {
    const legacyOk = { ...net('OK1', 1000, false), isContext: true } as NetworkEvent;
    const legacyFail = { ...net('FAIL1', 2000, true), isContext: true } as NetworkEvent;
    const out = networkOf(selectAndMerge([legacyOk, legacyFail]));
    expect(out.map((e) => e.id)).toEqual(['OK1', 'FAIL1']);
    for (const e of out) expect(e).not.toHaveProperty('isContext');
    expect(legacyOk).toHaveProperty('isContext', true);
    // compress（含截斷）也一樣
    for (const e of networkOf(compress([legacyOk], OPTS))) {
      expect(e).not.toHaveProperty('isContext');
    }
  });
});

describe('T060：applyOkBodyBudget 成功 API body 輸出預算', () => {
  /** req＋res 合計 total 字的成功 API（各一半） */
  function okWithBody(id: string, ts: number, total: number, extra: Partial<NetworkEvent> = {}) {
    return net(id, ts, false, {
      requestBody: 'q'.repeat(total / 2),
      responseBody: 'r'.repeat(total / 2),
      ...extra,
    });
  }

  it('10 筆各 5,000 字、預算 30,000：最新 6 筆保留，最舊 4 筆省略；失敗與疑似不受影響、不計入；不改動輸入', () => {
    const events: TimelineEvent[] = [];
    for (let i = 0; i < 10; i++) events.push(okWithBody(`OK${i}`, 1000 * (i + 1), 5000));
    // 中間夾一筆 500 失敗與一筆疑似業務錯誤（各 5,000 字）
    events.splice(
      5,
      0,
      net('FAIL', 5500, true, { requestBody: 'f'.repeat(2500), responseBody: 'F'.repeat(2500) }),
      okWithBody('SUS', 5600, 5000, {
        suspectedBusinessError: true,
        businessCode: '1001',
        bodyTruncated: true,
      }),
    );
    // 最舊那筆也帶 bodyTruncated，確認省略時一併刪除
    (events[0] as NetworkEvent).bodyTruncated = true;
    const snapshot = structuredClone(events);

    const out = networkOf(applyOkBodyBudget(events, 30_000));
    const byId = new Map(out.map((e) => [e.id, e]));
    for (let i = 0; i < 4; i++) {
      const e = byId.get(`OK${i}`)!;
      expect(e.bodyOmitted).toBe(true);
      expect(e).not.toHaveProperty('requestBody');
      expect(e).not.toHaveProperty('responseBody');
      expect(e).not.toHaveProperty('bodyTruncated');
    }
    for (let i = 4; i < 10; i++) {
      const e = byId.get(`OK${i}`)!;
      expect(e).not.toHaveProperty('bodyOmitted');
      expect(e.requestBody).toHaveLength(2500);
      expect(e.responseBody).toHaveLength(2500);
    }
    const fail = byId.get('FAIL')!;
    const sus = byId.get('SUS')!;
    for (const e of [fail, sus]) {
      expect(e).not.toHaveProperty('bodyOmitted');
      expect((e.requestBody?.length ?? 0) + (e.responseBody?.length ?? 0)).toBe(5000);
    }
    expect(sus.bodyTruncated).toBe(true);
    // 順序不變、輸入未被改動
    expect(out.map((e) => e.id)).toEqual(events.map((e) => e.id));
    expect(events).toEqual(snapshot);
    out.forEach((e, i) => expect(e).not.toBe(events[i]));
  });

  it('邊界：合計剛好等於預算時全部保留；多 1 字時最舊一筆省略', () => {
    const events = [okWithBody('A', 1000, 10), okWithBody('B', 2000, 10), okWithBody('C', 3000, 10)];
    const exact = networkOf(applyOkBodyBudget(events, 30));
    expect(exact.filter((e) => e.bodyOmitted)).toHaveLength(0);
    const tight = networkOf(applyOkBodyBudget(events, 29));
    expect(tight.map((e) => e.bodyOmitted === true)).toEqual([true, false, false]);
  });

  it('預算 0：所有一般成功 API 都省略，失敗、中止、疑似保留', () => {
    const events = [
      okWithBody('A', 1000, 10),
      okWithBody('B', 2000, 10),
      net('F', 3000, true, { responseBody: 'x' }),
      okWithBody('AB', 4000, 10, { aborted: true }),
      okWithBody('S', 5000, 10, { suspectedBusinessError: true }),
    ];
    const out = networkOf(applyOkBodyBudget(events, 0));
    expect(out.map((e) => e.bodyOmitted === true)).toEqual([true, true, false, false, false]);
    expect(out[3]!.requestBody).toHaveLength(5);
    expect(out[4]!.responseBody).toHaveLength(5);
  });

  it('超過的那筆之後，更舊的較小事件也一併省略（不跳著塞）；沒有 body 的不標', () => {
    const events = [
      okWithBody('OLD_SMALL', 1000, 2),
      net('NOBODY', 1500, false),
      okWithBody('BIG', 2000, 100),
      okWithBody('NEW', 3000, 10),
    ];
    const out = networkOf(applyOkBodyBudget(events, 50));
    const flags = Object.fromEntries(out.map((e) => [e.id, e.bodyOmitted === true]));
    expect(flags).toEqual({ OLD_SMALL: true, NOBODY: false, BIG: true, NEW: false });
  });

  it('新舊依 timestamp 判斷（輸入未排序也一樣）', () => {
    const events = [okWithBody('NEW', 3000, 10), okWithBody('OLD', 1000, 10)];
    const out = networkOf(applyOkBodyBudget(events, 10));
    expect(out.map((e) => [e.id, e.bodyOmitted === true])).toEqual([
      ['NEW', false],
      ['OLD', true],
    ]);
  });
});
