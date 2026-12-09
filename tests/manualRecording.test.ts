// 手動錄製（T010）：假 chrome（tabs／scripting／storage.session／action），fake timers
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  discardManual,
  getRecStatus,
  handleManualMessage,
  handleTabRemoved,
  isManualRecording,
  toggleManual,
} from '../src/background/manualRecording.ts';
import { getRec, removeRec, setRec, type RecState } from '../src/services/storage.ts';
import { LIMITS, type TimelineEvent } from '../src/types/index.ts';
import type { RecSyncMessage, RuntimeMessage } from '../src/types/messages.ts';

const TAB = 7;
const SELF = { id: 'bugpack', tab: { id: TAB } } as unknown as chrome.runtime.MessageSender;
const INJECT_MODE_KEY = Symbol.for('bugpack.injectMode');

interface ExecuteArgs {
  target: { tabId: number };
  world?: string;
  files?: string[];
  func?: () => void;
  injectImmediately?: boolean;
}

type TabReply = (message: { type: string; startedAt?: number }) => unknown;

function installFakeChrome() {
  /** 依發生順序記下對分頁做的事 */
  const log: string[] = [];
  const data = new Map<string, unknown>();
  const badgeText = new Map<number, string>();
  const badgeColor = new Map<number, string>();
  /** 分頁對各種訊息的回應；丟錯＝沒有接收者 */
  const replies: Record<string, TabReply> = {
    ping: () => {
      throw new Error('Could not establish connection. Receiving end does not exist.');
    },
    startManual: () => ({ ok: true }),
    stopManual: () => ({ ok: true }),
  };
  /** 送出 startManual 當下 rec:<tabId> 是否已寫入 */
  const recAtStart: unknown[] = [];

  const session = {
    get: vi.fn(async (key: string | null) => {
      if (key === null) return Object.fromEntries(structuredClone([...data.entries()]));
      return data.has(key) ? { [key]: structuredClone(data.get(key)) } : {};
    }),
    set: vi.fn(async (items: Record<string, unknown>) => {
      for (const [k, v] of Object.entries(items)) data.set(k, structuredClone(v));
    }),
    remove: vi.fn(async (key: string) => {
      data.delete(key);
    }),
    setAccessLevel: vi.fn<(options: { accessLevel: string }) => Promise<void>>(async () => {}),
  };
  const tabs = {
    sendMessage: vi.fn(async (tabId: number, message: { type: string; startedAt?: number }) => {
      log.push(`send:${message.type}`);
      if (message.type === 'startManual') recAtStart.push(data.get(`rec:${tabId}`));
      const reply = replies[message.type];
      if (!reply) throw new Error('Receiving end does not exist.');
      return reply(message);
    }),
    get: vi.fn(async (tabId: number) => ({ id: tabId, url: 'http://app.test/page' })),
    // T011：停止時發現頁面已跳轉 → 轉 pending 後開預覽分頁
    create: vi.fn(async (props: { url?: string }) => ({ id: 99, url: props.url })),
  };
  const scripting = {
    executeScript: vi.fn(async (args: ExecuteArgs) => {
      log.push(
        args.func ? `exec:func:${args.world}` : `exec:${args.files?.join(',')}:${args.world}`,
      );
      return [];
    }),
  };
  const action = {
    setBadgeText: vi.fn(async ({ tabId, text }: { tabId: number; text: string }) => {
      badgeText.set(tabId, text);
    }),
    getBadgeText: vi.fn(async ({ tabId }: { tabId: number }) => badgeText.get(tabId) ?? ''),
    setBadgeBackgroundColor: vi.fn(async ({ tabId, color }: { tabId: number; color: string }) => {
      badgeColor.set(tabId, color);
    }),
    setBadgeTextColor: vi.fn(async () => {}),
  };
  vi.stubGlobal('chrome', {
    runtime: {
      id: 'bugpack',
      getURL: (path: string) => `chrome-extension://bugpack/${path}`,
    },
    storage: { session },
    tabs,
    scripting,
    action,
  });
  return { log, data, badgeText, badgeColor, replies, recAtStart, session, tabs, scripting, action };
}

let fake: ReturnType<typeof installFakeChrome>;

/** 讓排隊中的非同步工作跑完 */
const settle = () => vi.advanceTimersByTimeAsync(0);

const pongFrom = (dashcam: boolean, lateInjection = false) => () => ({
  type: 'pong',
  lateInjection,
  dashcam,
});

const click = (n: number): TimelineEvent => ({
  id: `c${n}`,
  type: 'click',
  timestamp: 1_000 + n,
  selector: '#boom',
  text: `Click ${n}`,
});

const recState = (startedAt: number, events: TimelineEvent[] = []): RecState => ({
  startedAt,
  meta: { url: 'http://app.test/', viewport: '', userAgent: 'ua', lateInjection: true },
  events,
  dropped: { quota: 0, expired: 0 },
});

const syncMessage = (startedAt: number, patch: Partial<RecSyncMessage> = {}): RecSyncMessage => ({
  type: 'recSync',
  startedAt,
  meta: {
    url: 'http://app.test/checkout?step=2',
    viewport: '1280x720',
    userAgent: 'Mozilla/5.0 Test',
    lateInjection: true,
  },
  events: [click(1)],
  dropped: { quota: 2, expired: 0 },
  ...patch,
});

beforeEach(() => {
  vi.useFakeTimers();
  fake = installFakeChrome();
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  delete (globalThis as unknown as Record<symbol, unknown>)[INJECT_MODE_KEY];
});

describe('toggleManual：開始', () => {
  it('沒注入的分頁：先設旗標，再依序注入 MAIN、ISOLATED，寫入 rec 後送 startManual，徽章 REC', async () => {
    await toggleManual(TAB);

    expect(fake.log).toEqual([
      'send:ping',
      'exec:func:ISOLATED',
      'exec:main-world.js:MAIN',
      'exec:isolated-world.js:ISOLATED',
      'send:startManual',
    ]);
    for (const [args] of fake.scripting.executeScript.mock.calls) {
      expect(args.target).toEqual({ tabId: TAB });
      expect(args.injectImmediately).toBe(true);
    }

    // 旗標函式真的會在它執行的 world 設下 'manual'
    const scope = globalThis as unknown as Record<symbol, unknown>;
    expect(scope[INJECT_MODE_KEY]).toBeUndefined();
    fake.scripting.executeScript.mock.calls[0]![0].func!();
    expect(scope[INJECT_MODE_KEY]).toBe('manual');

    const rec = await getRec(TAB);
    expect(rec).toBeDefined();
    expect(rec!.events).toEqual([]);
    expect(rec!.dropped).toEqual({ quota: 0, expired: 0 });
    // meta 先填 SW 已知的值；臨時注入一定是晚注入
    expect(rec!.meta.url).toBe('http://app.test/page');
    expect(rec!.meta.lateInjection).toBe(true);
    // 送 startManual 時 rec 已經寫入，startedAt 一致
    expect(fake.recAtStart).toHaveLength(1);
    expect((fake.recAtStart[0] as RecState).startedAt).toBe(rec!.startedAt);
    expect(fake.tabs.sendMessage).toHaveBeenLastCalledWith(TAB, {
      type: 'startManual',
      startedAt: rec!.startedAt,
    });
    expect(fake.badgeText.get(TAB)).toBe('REC');
    expect(await isManualRecording(TAB)).toBe(true);
  });

  it('已注入（ping 有回應）：不呼叫 executeScript，只送 startManual', async () => {
    fake.replies.ping = pongFrom(true, false);
    await toggleManual(TAB);

    expect(fake.scripting.executeScript).not.toHaveBeenCalled();
    expect(fake.log).toEqual(['send:ping', 'send:startManual']);
    const rec = await getRec(TAB);
    expect(rec!.meta.lateInjection).toBe(false);
    expect(fake.badgeText.get(TAB)).toBe('REC');
  });

  it('executeScript 失敗（禁止頁面）：flashError，沒有 rec: 鍵，也不送 startManual', async () => {
    fake.scripting.executeScript.mockRejectedValueOnce(new Error('Cannot access chrome:// URL'));
    await toggleManual(TAB);

    expect(fake.badgeText.get(TAB)).toBe('!');
    expect([...fake.data.keys()]).toEqual([]);
    expect(fake.session.set).not.toHaveBeenCalled();
    expect(fake.log).not.toContain('send:startManual');
  });

  it('第二支腳本注入失敗：同樣 flashError、不寫狀態', async () => {
    fake.scripting.executeScript
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([])
      .mockRejectedValueOnce(new Error('Frame was removed'));
    await toggleManual(TAB);

    expect(fake.badgeText.get(TAB)).toBe('!');
    expect([...fake.data.keys()]).toEqual([]);
  });

  it('分頁沒有接下 startManual：刪掉剛寫的 rec，flashError', async () => {
    fake.replies.startManual = () => undefined;
    await toggleManual(TAB);

    expect([...fake.data.keys()]).toEqual([]);
    expect(fake.badgeText.get(TAB)).toBe('!');
  });
});

describe('toggleManual：停止', () => {
  it('已在錄：送 stopManual，成功後刪 rec；非 Dashcam 分頁徽章清空', async () => {
    await toggleManual(TAB);
    fake.replies.ping = pongFrom(false, true);
    fake.log.length = 0;
    await toggleManual(TAB);

    expect(fake.log[0]).toBe('send:stopManual');
    expect(fake.log).not.toContain('send:startManual');
    expect([...fake.data.keys()]).toEqual([]);
    expect(fake.badgeText.get(TAB)).toBe('');
  });

  it('Dashcam 分頁停止後徽章回綠點', async () => {
    fake.replies.ping = pongFrom(true);
    await toggleManual(TAB);
    expect(fake.badgeText.get(TAB)).toBe('REC');
    await toggleManual(TAB);

    expect(fake.badgeText.get(TAB)).toBe('•');
    expect(fake.badgeColor.get(TAB)).toBe('#16a34a');
    expect(await getRec(TAB)).toBeUndefined();
  });

  // T011 改期望（技術長補充：無回應＝頁面已跳轉 → 轉 pending，rec 不再卡住）：
  // 舊：rec 保留給 T011、session.remove 沒被呼叫；新：rec 轉成 navigation pending、rec 刪除、徽章「1」→ 開預覽後恢復
  it('停止時分頁無回應（例如已跳轉）：rec 轉成 navigation pending 並開預覽分頁，rec 不再卡住', async () => {
    await toggleManual(TAB);
    const before = await getRec(TAB);
    fake.replies.stopManual = () => {
      throw new Error('Receiving end does not exist.');
    };
    await toggleManual(TAB);

    expect(await getRec(TAB)).toBeUndefined();
    const packs = [...fake.data.entries()].filter(([key]) => key.startsWith('pending:'));
    expect(packs).toHaveLength(1);
    const pack = packs[0]![1] as { kind: string; tabId: number; meta: { url: string } };
    expect(pack.kind).toBe('navigation');
    expect(pack.tabId).toBe(TAB);
    expect(pack.meta.url).toBe(before!.meta.url);
    expect(fake.tabs.create).toHaveBeenCalledTimes(1);
    expect(fake.tabs.create.mock.calls[0]![0].url).toMatch(
      /^chrome-extension:\/\/bugpack\/src\/preview\/index\.html\?pack=/,
    );
    // 下一次快捷鍵可以重新開始
    fake.replies.stopManual = () => ({ ok: true });
    await toggleManual(TAB);
    expect(fake.log.filter((entry) => entry === 'send:startManual')).toHaveLength(2);
    expect(await getRec(TAB)).toBeDefined();
  });

  it('分頁回 { ok: false }（頁面重新載入過、沒有錄製中的 buffer）：rec 也保留', async () => {
    await toggleManual(TAB);
    fake.replies.stopManual = () => ({ ok: false });
    await toggleManual(TAB);

    expect(await getRec(TAB)).toBeDefined();
  });

  // T029：ISOLATED 明說「這份文件沒有進行中的錄製」＝頁面重新載入過、舊文件的 final 遺失 → 視同 gone
  it("分頁回 { ok: false, reason: 'notRecording' } 且 rec 不是 final：轉 navigation pending、開預覽、rec 被刪", async () => {
    await toggleManual(TAB);
    const before = await getRec(TAB);
    expect(before?.final).toBeUndefined();
    fake.replies.stopManual = () => ({ ok: false, reason: 'notRecording' });
    await toggleManual(TAB);

    expect(await getRec(TAB)).toBeUndefined();
    const packs = [...fake.data.entries()].filter(([key]) => key.startsWith('pending:'));
    expect(packs).toHaveLength(1);
    const pack = packs[0]![1] as { kind: string; tabId: number; meta: { startedAt: number } };
    expect(pack.kind).toBe('navigation');
    expect(pack.tabId).toBe(TAB);
    expect(pack.meta.startedAt).toBe(before!.startedAt);
    expect(fake.tabs.create).toHaveBeenCalledTimes(1);
    expect(fake.tabs.create.mock.calls[0]![0].url).toMatch(
      /^chrome-extension:\/\/bugpack\/src\/preview\/index\.html\?pack=/,
    );
    // rec 不再卡住：下一次快捷鍵重新開始
    fake.replies.stopManual = () => ({ ok: true });
    await toggleManual(TAB);
    expect(fake.log.filter((entry) => entry === 'send:startManual')).toHaveLength(2);
  });

  it.each([
    ['superseded（被較新的擷取取代，錄製還在）', { ok: false, reason: 'superseded' }],
    ['error（打包例外）', { ok: false, reason: 'error' }],
    ['沒有 reason（舊版 content script）', { ok: false }],
    ['不認得的 reason', { ok: false, reason: 'whatever' }],
  ])('分頁回 %s：rec 保留、不產生 pending、不開預覽', async (_label, reply) => {
    await toggleManual(TAB);
    fake.replies.stopManual = () => reply;
    await toggleManual(TAB);

    expect(await getRec(TAB)).toBeDefined();
    expect([...fake.data.keys()].filter((key) => key.startsWith('pending:'))).toEqual([]);
    expect(fake.tabs.create).not.toHaveBeenCalled();
    expect(fake.badgeText.get(TAB)).toBe('REC');
  });

  it('連按兩次不等待：依序開始再停止，不會開始兩次', async () => {
    fake.replies.ping = pongFrom(false, true);
    const first = toggleManual(TAB);
    const second = toggleManual(TAB);
    await Promise.all([first, second]);

    expect(fake.log.filter((entry) => entry !== 'send:ping')).toEqual([
      'send:startManual',
      'send:stopManual',
    ]);
    expect(await getRec(TAB)).toBeUndefined();
  });
});

// T029 刪：原本這裡的 describe('stopManualIfRecording（工具列圖示）') 3 個案例——函式隨 E2E 鉤子 clickAction 一起刪除
// （T012 起圖示改開 Popup，正式版已無呼叫端）。「錄製中 → 停止」「分頁沒回應 → 轉 pending」由上面 toggleManual：停止的案例涵蓋

describe('tabs.onRemoved', () => {
  it('關分頁刪掉 rec:<tabId>，不動別的分頁', async () => {
    await setRec(TAB, recState(100));
    await setRec(8, recState(200));
    handleTabRemoved(TAB);
    await settle();

    expect(await getRec(TAB)).toBeUndefined();
    expect(await getRec(8)).toBeDefined();
  });
});

describe('recSync', () => {
  it('以完整快照覆寫 rec；meta 含 url、viewport、userAgent、lateInjection', async () => {
    await setRec(TAB, recState(500));
    handleManualMessage(syncMessage(500), SELF, vi.fn());
    await settle();

    const rec = await getRec(TAB);
    expect(rec!.meta).toEqual({
      url: 'http://app.test/checkout?step=2',
      viewport: '1280x720',
      userAgent: 'Mozilla/5.0 Test',
      lateInjection: true,
    });
    expect(rec!.events).toEqual([click(1)]);
    expect(rec!.dropped).toEqual({ quota: 2, expired: 0 });
    expect(rec!.final).toBeUndefined();

    // 冪等：同一份再送一次結果相同；下一份快照整個取代
    handleManualMessage(syncMessage(500), SELF, vi.fn());
    await settle();
    expect(await getRec(TAB)).toEqual(rec);
    handleManualMessage(syncMessage(500, { events: [click(1), click(2)] }), SELF, vi.fn());
    await settle();
    expect((await getRec(TAB))!.events).toEqual([click(1), click(2)]);
  });

  // T029：最後同步時間，沒有 pagehide 訊號就轉 pending 時當作結束時間
  it('每次同步記下 syncedAt（收到的時間）；剛開始、還沒同步過的 rec 沒有 syncedAt', async () => {
    vi.setSystemTime(new Date('2026-12-01T10:00:00Z'));
    await toggleManual(TAB);
    const started = (await getRec(TAB))!;
    expect(started.syncedAt).toBeUndefined();

    await vi.advanceTimersByTimeAsync(3_000);
    handleManualMessage(syncMessage(started.startedAt), SELF, vi.fn());
    await settle();
    expect((await getRec(TAB))!.syncedAt).toBe(started.startedAt + 3_000);

    await vi.advanceTimersByTimeAsync(1_000);
    handleManualMessage(syncMessage(started.startedAt), SELF, vi.fn());
    await settle();
    expect((await getRec(TAB))!.syncedAt).toBe(started.startedAt + 4_000);
  });

  it('停止時頁面已不在（gone）：pending 的結束時間＝最後同步時間，不是按停止的當下', async () => {
    vi.setSystemTime(new Date('2026-12-01T10:00:00Z'));
    await toggleManual(TAB);
    const startedAt = (await getRec(TAB))!.startedAt;
    await vi.advanceTimersByTimeAsync(5_000);
    handleManualMessage(syncMessage(startedAt), SELF, vi.fn());
    await settle();
    // 最後一次同步後又過了 8 秒才按停止，分頁已無回應
    await vi.advanceTimersByTimeAsync(8_000);
    fake.replies.stopManual = () => {
      throw new Error('Receiving end does not exist.');
    };
    await toggleManual(TAB);

    const packs = [...fake.data.entries()].filter(([key]) => key.startsWith('pending:'));
    expect(packs).toHaveLength(1);
    const pack = packs[0]![1] as { meta: { startedAt: number; endedAt: number } };
    expect(pack.meta.endedAt).toBe(startedAt + 5_000);
    expect(pack.meta.endedAt).not.toBe(Date.now());
  });

  it('final: true 只記下旗標，rec 還在', async () => {
    await setRec(TAB, recState(500));
    handleManualMessage(syncMessage(500, { final: true }), SELF, vi.fn());
    await settle();

    const rec = await getRec(TAB);
    expect(rec!.final).toBe(true);
    expect(rec!.events).toEqual([click(1)]);
  });

  it('收過 final 之後，遲到的一般同步不可把 final 蓋掉；再來一份 final 仍會覆寫', async () => {
    await setRec(TAB, recState(500));
    handleManualMessage(syncMessage(500, { final: true }), SELF, vi.fn());
    await settle();
    handleManualMessage(syncMessage(500, { events: [click(1), click(2)] }), SELF, vi.fn());
    await settle();

    const rec = await getRec(TAB);
    expect(rec!.final).toBe(true);
    expect(rec!.events).toEqual([click(1)]);

    handleManualMessage(
      syncMessage(500, { final: true, events: [click(1), click(3)] }),
      SELF,
      vi.fn(),
    );
    await settle();
    expect(await getRec(TAB)).toMatchObject({ final: true, events: [click(1), click(3)] });
  });

  it('沒在錄、或 startedAt 對不上（上一輪遲到的同步）：不寫入', async () => {
    handleManualMessage(syncMessage(500), SELF, vi.fn());
    await settle();
    expect([...fake.data.keys()]).toEqual([]);

    await setRec(TAB, recState(900));
    handleManualMessage(syncMessage(500), SELF, vi.fn());
    await settle();
    expect(await getRec(TAB)).toEqual(recState(900));
  });

  it('別的擴充功能、或沒有 sender.tab：不處理', async () => {
    await setRec(TAB, recState(500));
    const other = { id: 'someone-else', tab: { id: TAB } } as chrome.runtime.MessageSender;
    handleManualMessage(syncMessage(500), other, vi.fn());
    handleManualMessage(syncMessage(500), { id: 'bugpack' }, vi.fn());
    await settle();
    expect(await getRec(TAB)).toEqual(recState(500));
  });

  it('壞資料整理後才存：筆數上限 LIMITS.bufferTotal、meta 欄位型別不對補空值', async () => {
    await setRec(TAB, recState(500));
    const many = Array.from({ length: LIMITS.bufferTotal + 20 }, (_, i) => click(i));
    const bad = {
      type: 'recSync',
      startedAt: 500,
      meta: { url: 42, viewport: null, lateInjection: 'yes' },
      events: many,
      dropped: { quota: -3, expired: 'x' },
    } as unknown as RuntimeMessage;
    handleManualMessage(bad, SELF, vi.fn());
    await settle();

    const rec = await getRec(TAB);
    expect(rec!.events).toHaveLength(LIMITS.bufferTotal);
    expect(rec!.events[LIMITS.bufferTotal - 1]).toEqual(click(LIMITS.bufferTotal + 19));
    expect(rec!.meta).toEqual({ url: '', viewport: '', userAgent: '', lateInjection: false });
    expect(rec!.dropped).toEqual({ quota: 0, expired: 0 });
  });
});

describe('訊息方向', () => {
  it.each(['stopManual', 'discardManual', 'startManual'] as const)(
    'SW 收到 %s（SW → ISOLATED 方向的 type）不處理',
    async (type) => {
      await setRec(TAB, recState(500));
      await toggleManualBadge();
      const sendResponse = vi.fn();
      const message = { type, startedAt: 500 } as RuntimeMessage;
      expect(handleManualMessage(message, SELF, sendResponse)).toBeUndefined();
      await settle();

      expect(await getRec(TAB)).toEqual(recState(500));
      expect(fake.badgeText.get(TAB)).toBe('REC');
      expect(sendResponse).not.toHaveBeenCalled();
      expect(fake.tabs.sendMessage).not.toHaveBeenCalled();
    },
  );

  it.each(['manualStoppedByPage', 'manualDiscardedByPage'] as const)(
    '%s：刪 rec 並恢復徽章（非 Dashcam 清空）',
    async (type) => {
      await setRec(TAB, recState(500));
      await toggleManualBadge();
      fake.replies.ping = pongFrom(false, true);
      handleManualMessage({ type }, SELF, vi.fn());
      await settle();

      expect(await getRec(TAB)).toBeUndefined();
      expect(fake.badgeText.get(TAB)).toBe('');
    },
  );

  it('manualStoppedByPage：Dashcam 分頁回綠點；別的擴充功能送來的不處理', async () => {
    await setRec(TAB, recState(500));
    await toggleManualBadge();
    fake.replies.ping = pongFrom(true);
    const other = { id: 'someone-else', tab: { id: TAB } } as chrome.runtime.MessageSender;
    handleManualMessage({ type: 'manualStoppedByPage' }, other, vi.fn());
    await settle();
    expect(await getRec(TAB)).toBeDefined();
    expect(fake.badgeText.get(TAB)).toBe('REC');

    handleManualMessage({ type: 'manualStoppedByPage' }, SELF, vi.fn());
    await settle();
    expect(await getRec(TAB)).toBeUndefined();
    expect(fake.badgeText.get(TAB)).toBe('•');
  });
});

/** 直接把徽章設成 REC（不經過 toggleManual，避免多出 sendMessage 呼叫） */
async function toggleManualBadge(): Promise<void> {
  const { setManualRecording } = await import('../src/background/badge.ts');
  await setManualRecording(TAB);
}

describe('discardManual（T012：Popup「放棄這次錄製」）', () => {
  it('錄製中：送 discardManual 給分頁、刪 rec、徽章清空（非 Dashcam）；不打包、不開預覽', async () => {
    fake.replies.discardManual = () => ({ ok: true });
    fake.replies.ping = pongFrom(false, true);
    await setRec(TAB, recState(500, [click(1)]));
    await toggleManualBadge();

    await discardManual(TAB);
    expect(fake.log.filter((entry) => entry !== 'send:ping')).toEqual(['send:discardManual']);
    expect(await getRec(TAB)).toBeUndefined();
    expect(fake.badgeText.get(TAB)).toBe('');
    expect([...fake.data.keys()].filter((key) => key.startsWith('pending:'))).toEqual([]);
  });

  it('Dashcam 分頁：放棄後徽章回綠點', async () => {
    fake.replies.discardManual = () => ({ ok: true });
    fake.replies.ping = pongFrom(true);
    await setRec(TAB, recState(500));
    await toggleManualBadge();

    await discardManual(TAB);
    expect(await getRec(TAB)).toBeUndefined();
    expect(fake.badgeText.get(TAB)).toBe('•');
  });

  it('分頁沒回應（已跳轉、已關閉）：照樣刪 rec，不轉成待取回打包', async () => {
    await setRec(TAB, recState(500, [click(1)]));
    await toggleManualBadge();

    await discardManual(TAB);
    expect(await getRec(TAB)).toBeUndefined();
    expect([...fake.data.keys()].filter((key) => key.startsWith('pending:'))).toEqual([]);
  });

  it('沒在錄：不送訊息、不動徽章', async () => {
    await discardManual(TAB);
    expect(fake.tabs.sendMessage).not.toHaveBeenCalled();
    expect(fake.badgeText.has(TAB)).toBe(false);
  });

  it('放棄後再按快捷鍵：重新開始（不會變成停止）', async () => {
    fake.replies.discardManual = () => ({ ok: true });
    await toggleManual(TAB);
    await discardManual(TAB);
    fake.log.length = 0;
    await toggleManual(TAB);
    expect(fake.log).toContain('send:startManual');
    expect(fake.log).not.toContain('send:stopManual');
  });
});

describe('getRecStatus', () => {
  it('錄製中回 startedAt 與事件數；沒在錄只回 recording: false', async () => {
    expect(await getRecStatus(TAB)).toEqual({ recording: false });
    await setRec(TAB, recState(500, [click(1), click(2)]));
    expect(await getRecStatus(TAB)).toEqual({ recording: true, startedAt: 500, eventCount: 2 });
  });

  it('訊息 getRecStatus { tabId }：非同步回應（回傳 true 保持通道）；Popup 沒有 sender.tab 也能查', async () => {
    await setRec(TAB, recState(500, [click(1)]));
    const sendResponse = vi.fn();
    const popup = { id: 'bugpack' } as chrome.runtime.MessageSender;
    expect(handleManualMessage({ type: 'getRecStatus', tabId: TAB }, popup, sendResponse)).toBe(
      true,
    );
    await settle();
    expect(sendResponse).toHaveBeenCalledWith({ recording: true, startedAt: 500, eventCount: 1 });
  });

  it('content script（有 sender.tab）送 getRecStatus：不處理、不回應（不能查別的分頁）', async () => {
    await setRec(8, recState(500, [click(1)]));
    const sendResponse = vi.fn();
    expect(
      handleManualMessage({ type: 'getRecStatus', tabId: 8 }, SELF, sendResponse),
    ).toBeUndefined();
    await settle();
    expect(sendResponse).not.toHaveBeenCalled();
  });
});

describe('storage：rec 讀寫', () => {
  it('存取層級維持 TRUSTED_CONTEXTS；removeRec 後讀不到', async () => {
    await setRec(TAB, recState(100));
    expect(fake.session.setAccessLevel).toHaveBeenCalledWith({ accessLevel: 'TRUSTED_CONTEXTS' });
    expect(fake.data.has(`rec:${TAB}`)).toBe(true);
    await removeRec(TAB);
    expect(await getRec(TAB)).toBeUndefined();
  });

  it('格式壞掉的 rec 當作沒在錄', async () => {
    fake.data.set(`rec:${TAB}`, { startedAt: 'x' });
    expect(await getRec(TAB)).toBeUndefined();
    expect(await isManualRecording(TAB)).toBe(false);
  });

  it('配額不足：刪最舊的一筆 pending 後重試成功，事件不動', async () => {
    fake.data.set('pending:old', { createdAt: 10 });
    fake.data.set('pending:new', { createdAt: 20 });
    fake.session.set.mockRejectedValueOnce(new Error('Session storage quota bytes exceeded.'));
    const written = await setRec(TAB, recState(100, [click(1), click(2)]));

    expect(fake.data.has('pending:old')).toBe(false);
    expect(fake.data.has('pending:new')).toBe(true);
    expect(written.events).toHaveLength(2);
    expect((await getRec(TAB))!.events).toHaveLength(2);
  });

  it('刪了 pending 仍不足：截掉較舊的一半事件，計入 dropped.quota', async () => {
    fake.data.set('pending:old', { createdAt: 10 });
    const quota = new Error('QUOTA_BYTES quota exceeded');
    fake.session.set.mockRejectedValueOnce(quota).mockRejectedValueOnce(quota);
    const events = [click(1), click(2), click(3), click(4), click(5)];
    const written = await setRec(TAB, recState(100, events));

    expect(written.events).toEqual([click(4), click(5)]);
    expect(written.dropped).toEqual({ quota: 3, expired: 0 });
    expect(await getRec(TAB)).toEqual(written);
  });

  it('不是配額的寫入錯誤直接往外拋，不刪 pending、不截事件', async () => {
    fake.data.set('pending:old', { createdAt: 10 });
    fake.session.set.mockRejectedValueOnce(new Error('disk on fire'));
    await expect(setRec(TAB, recState(100, [click(1)]))).rejects.toThrow('disk on fire');
    expect(fake.data.has('pending:old')).toBe(true);
  });
});
