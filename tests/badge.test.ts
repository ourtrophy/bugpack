// 徽章狀態（T019，D003 第 12 項）：假 chrome.action／chrome.tabs／chrome.storage.session、fake timers
// 每個案例重新載入 badge.ts：頂層監聽掛在新的假 chrome 上，記憶體裡的 flashUntil 也是新的
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { PENDING_TTL_MS } from '../src/background/pendingPack.ts';

type BadgeModule = typeof import('../src/background/badge.ts');
type Listener = (...args: unknown[]) => void;

const TAB = 7;

function fakeEvent() {
  const listeners: Listener[] = [];
  return {
    listeners,
    addListener: vi.fn((listener: Listener) => listeners.push(listener)),
    fire: (...args: unknown[]) => listeners.forEach((listener) => listener(...args)),
  };
}

function installFakeChrome() {
  const data = new Map<string, unknown>();
  const badgeText = new Map<number, string>();
  const badgeColor = new Map<number, string>();
  const titles = new Map<number, string>();
  /** ping 的回應：undefined 表示分頁沒有接收者 */
  let pong: { type: 'pong'; dashcam: boolean } | undefined;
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
    setAccessLevel: vi.fn(async () => {}),
  };
  const events = { updated: fakeEvent(), removed: fakeEvent() };
  const tabs = {
    sendMessage: vi.fn(async () => {
      if (!pong) throw new Error('Receiving end does not exist.');
      return pong;
    }),
    onUpdated: events.updated,
    onRemoved: events.removed,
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
    // T028：滑鼠提示（假 chrome 沒有 i18n，t() 回傳 key 本身）
    setTitle: vi.fn(async ({ tabId, title }: { tabId: number; title: string }) => {
      titles.set(tabId, title);
    }),
  };
  vi.stubGlobal('chrome', { action, tabs, storage: { session } });
  return {
    data,
    badgeText,
    badgeColor,
    titles,
    events,
    tabs,
    action,
    setPong: (dashcam: boolean | undefined) => {
      pong = dashcam === undefined ? undefined : { type: 'pong', dashcam };
    },
  };
}

let fake: ReturnType<typeof installFakeChrome>;
let badge: BadgeModule;

function putRec(tabId: number) {
  fake.data.set(`rec:${tabId}`, {
    startedAt: Date.now(),
    meta: { url: 'http://app.test/', viewport: '', userAgent: '', lateInjection: false },
    events: [],
    dropped: { quota: 0, expired: 0 },
  });
}

function putPending(
  packId: string,
  tabId: number,
  kind: 'navigation' | 'fallback',
  extra: { createdAt?: number; retrieved?: boolean } = {},
) {
  fake.data.set(`pending:${packId}`, {
    packId,
    tabId,
    kind,
    createdAt: extra.createdAt ?? Date.now(),
    events: [],
    meta: {
      url: 'http://app.test/',
      viewport: '',
      userAgent: '',
      lateInjection: false,
      startedAt: 1,
      endedAt: 2,
      dropped: { quota: 0, expired: 0 },
    },
    ...(extra.retrieved === undefined ? {} : { retrieved: extra.retrieved }),
  });
}

/** 推進假時間到「第 ms 毫秒」（以 flash 開始為 0） */
let t0 = 0;
async function advanceTo(ms: number) {
  await vi.advanceTimersByTimeAsync(t0 + ms - Date.now());
}

beforeEach(async () => {
  vi.useFakeTimers();
  vi.setSystemTime(1_000_000);
  t0 = Date.now();
  fake = installFakeChrome();
  vi.resetModules();
  badge = await import('../src/background/badge.ts');
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe('flashError 到期後依狀態恢復（修正 1）', () => {
  it('Dashcam 分頁（ping 回 dashcam: true）：3 秒後回綠點', async () => {
    fake.setPong(true);
    await badge.setRecording(TAB);
    await badge.flashError(TAB);
    expect(fake.badgeText.get(TAB)).toBe('!');
    await advanceTo(2_999);
    expect(fake.badgeText.get(TAB)).toBe('!');
    await advanceTo(3_000);
    expect(fake.badgeText.get(TAB)).toBe('•');
    expect(fake.badgeColor.get(TAB)).toBe('#16a34a');
  });

  it('非 Dashcam 分頁（沒有接收者，或 ping 回 dashcam: false）：3 秒後清空', async () => {
    await badge.flashError(TAB);
    await advanceTo(3_000);
    expect(fake.badgeText.get(TAB)).toBe('');

    fake.setPong(false);
    await badge.flashError(TAB);
    await vi.advanceTimersByTimeAsync(3_000);
    expect(fake.badgeText.get(TAB)).toBe('');
  });

  it('錄製中（有 rec:）：到期後回 REC', async () => {
    fake.setPong(true);
    putRec(TAB);
    await badge.flashError(TAB);
    await advanceTo(3_000);
    expect(fake.badgeText.get(TAB)).toBe('REC');
  });

  it('有未取回的 navigation pending：到期後回「1」', async () => {
    fake.setPong(true);
    putPending('p1', TAB, 'navigation');
    await badge.flashError(TAB);
    await advanceTo(3_000);
    expect(fake.badgeText.get(TAB)).toBe('1');
  });

  it('優先順序：同時有 rec: 與 navigation pending → REC（錄製中更要緊）', async () => {
    putRec(TAB);
    putPending('p1', TAB, 'navigation');
    await badge.flashError(TAB);
    await advanceTo(3_000);
    expect(fake.badgeText.get(TAB)).toBe('REC');
  });

  // T028：原本串接在同一個案例裡的 4 種情況改成 it.each（每種情況各自全新的假 chrome，期望值不變）
  it.each([
    ['只有 fallback pending', () => putPending('fb', TAB, 'fallback')],
    ['別分頁的 navigation', () => putPending('other', TAB + 1, 'navigation')],
    ['已取回的 navigation', () => putPending('done', TAB, 'navigation', { retrieved: true })],
    [
      '已過期的 navigation',
      () => putPending('old', TAB, 'navigation', { createdAt: Date.now() - PENDING_TTL_MS }),
    ],
  ])('%s：不是「1」', async (_label, setup) => {
    fake.setPong(true);
    setup();
    await badge.flashError(TAB);
    await advanceTo(3_000);
    expect(fake.badgeText.get(TAB)).toBe('•');
  });

  it('3 秒內徽章已被改成別的（例如開始錄製變 REC）就不動它', async () => {
    await badge.flashError(TAB);
    await badge.setManualRecording(TAB);
    await advanceTo(3_000);
    expect(fake.badgeText.get(TAB)).toBe('REC');
  });
});

describe('3 秒內連按兩次（修正 2）', () => {
  it('第 0 秒與第 2 秒各 flashError：第 3.5 秒仍是「!」、第 5.1 秒才恢復', async () => {
    fake.setPong(true);
    await badge.flashError(TAB);
    await advanceTo(2_000);
    await badge.flashError(TAB);
    await advanceTo(3_500);
    expect(fake.badgeText.get(TAB)).toBe('!');
    await advanceTo(4_999);
    expect(fake.badgeText.get(TAB)).toBe('!');
    await advanceTo(5_100);
    expect(fake.badgeText.get(TAB)).toBe('•');
    expect(badge.getFlashUntil(TAB)).toBeUndefined();
  });

  it('T028：到期回呼在 pingTab 等待期間又 flashError → 第一個回呼不寫入，第二個「!」完整顯示 3 秒', async () => {
    let answerPing: (pong: { type: 'pong'; dashcam: boolean }) => void = () => {};
    fake.tabs.sendMessage.mockImplementationOnce(
      () =>
        new Promise<{ type: 'pong'; dashcam: boolean }>((resolve) => {
          answerPing = resolve;
        }),
    );
    await badge.flashError(TAB);
    // 第 3 秒：第一個回呼開始恢復，卡在 pingTab
    await advanceTo(3_000);
    expect(fake.tabs.sendMessage).toHaveBeenCalledTimes(1);
    expect(fake.badgeText.get(TAB)).toBe('!');
    // ping 還沒回來時又閃一次（到期為第 6 秒）
    await badge.flashError(TAB);
    answerPing({ type: 'pong', dashcam: true });
    await vi.advanceTimersByTimeAsync(0);
    expect(fake.badgeText.get(TAB)).toBe('!');
    fake.setPong(true);
    await advanceTo(5_999);
    expect(fake.badgeText.get(TAB)).toBe('!');
    await advanceTo(6_000);
    expect(fake.badgeText.get(TAB)).toBe('•');
  });
});

describe('T039：閃爍代號（只有最新一次 flashError 的流程能動徽章）', () => {
  /** 恢復寫入的 setBadgeText 次數（排除寫「!」的那幾次） */
  function restoreWrites(): number {
    return fake.action.setBadgeText.mock.calls.filter(([arg]) => arg.text !== '!').length;
  }

  it('① pingTab 卡超過 3 秒：B 恢復完成後 A 的 ping 才回來 → A 不再寫徽章', async () => {
    let answerPing: (pong: { type: 'pong'; dashcam: boolean }) => void = () => {};
    fake.tabs.sendMessage.mockImplementationOnce(
      () =>
        new Promise<{ type: 'pong'; dashcam: boolean }>((resolve) => {
          answerPing = resolve;
        }),
    );
    fake.setPong(true);
    // A：第 0 秒閃爍，第 3 秒開始恢復並卡在 pingTab
    await badge.flashError(TAB);
    await advanceTo(3_000);
    expect(fake.tabs.sendMessage).toHaveBeenCalledTimes(1);
    expect(fake.badgeText.get(TAB)).toBe('!');
    // B：A 卡住期間閃爍，第 6 秒到期並恢復完成（ping 回 dashcam: true → 綠點）
    await badge.flashError(TAB);
    await advanceTo(6_000);
    expect(fake.tabs.sendMessage).toHaveBeenCalledTimes(2);
    expect(fake.badgeText.get(TAB)).toBe('•');
    expect(badge.getFlashUntil(TAB)).toBeUndefined();
    const textCalls = fake.action.setBadgeText.mock.calls.length;
    const colorCalls = fake.action.setBadgeBackgroundColor.mock.calls.length;
    // A 的 ping 這時才回來（回「不是 Dashcam」：若 A 還能寫，會把綠點清空）
    answerPing({ type: 'pong', dashcam: false });
    await vi.advanceTimersByTimeAsync(0);
    expect(fake.action.setBadgeText).toHaveBeenCalledTimes(textCalls);
    expect(fake.action.setBadgeBackgroundColor).toHaveBeenCalledTimes(colorCalls);
    expect(fake.badgeText.get(TAB)).toBe('•');
  });

  it('② 同毫秒連閃兩次：推進 3 秒後只恢復一次', async () => {
    // 第一個進入 pingTab 的恢復先卡住：兩個計時器若都去恢復，第二個檢查徽章時仍是「!」，會各寫一次
    let answerPing: (pong: { type: 'pong'; dashcam: boolean }) => void = () => {};
    fake.tabs.sendMessage.mockImplementationOnce(
      () =>
        new Promise<{ type: 'pong'; dashcam: boolean }>((resolve) => {
          answerPing = resolve;
        }),
    );
    fake.setPong(true);
    vi.setSystemTime(2_000_000);
    t0 = Date.now();
    await badge.flashError(TAB);
    await badge.flashError(TAB);
    expect(Date.now()).toBe(t0);
    expect(restoreWrites()).toBe(0);
    await advanceTo(3_000);
    answerPing({ type: 'pong', dashcam: true });
    await vi.advanceTimersByTimeAsync(0);
    expect(fake.badgeText.get(TAB)).toBe('•');
    expect(restoreWrites()).toBe(1);
    expect(badge.getFlashUntil(TAB)).toBeUndefined();
  });

  it('③ T048：setBadge 進行中又 flashError → 只有第二次排了恢復計時器', async () => {
    // A 寫「!」時卡在 setBadgeBackgroundColor（setBadge 的第一步）
    let releaseA: () => void = () => {};
    fake.action.setBadgeBackgroundColor.mockImplementationOnce(
      () =>
        new Promise<void>((resolve) => {
          releaseA = resolve;
        }),
    );
    fake.setPong(true);
    const flashA = badge.flashError(TAB);
    await vi.advanceTimersByTimeAsync(0);
    expect(vi.getTimerCount()).toBe(0);
    // B：A 還卡在 setBadge 時閃爍，B 排好自己的計時器
    await badge.flashError(TAB);
    expect(vi.getTimerCount()).toBe(1);
    // A 的 setBadge 這時才完成：代號已不是最新，不再排計時器
    releaseA();
    await flashA;
    expect(vi.getTimerCount()).toBe(1);
    expect(fake.badgeText.get(TAB)).toBe('!');
    // T064：閃爍期間有截止時間
    expect(badge.getFlashUntil(TAB)).toEqual(expect.any(Number));
    await advanceTo(3_000);
    expect(fake.badgeText.get(TAB)).toBe('•');
    expect(restoreWrites()).toBe(1);
    expect(vi.getTimerCount()).toBe(0);
    // T064：恢復後截止時間要清掉
    expect(badge.getFlashUntil(TAB)).toBeUndefined();
  });
});

describe('徽章滑鼠提示（T028，R010 #1(b)）', () => {
  it('setPending 後標題是 badgePendingTitle；clearPending 恢復後是 actionTitle', async () => {
    await badge.setPending(TAB);
    expect(fake.titles.get(TAB)).toBe('badgePendingTitle');
    await badge.clearPending(TAB, false);
    expect(fake.badgeText.get(TAB)).toBe('');
    expect(fake.titles.get(TAB)).toBe('actionTitle');

    await badge.setPending(TAB);
    await badge.clearPending(TAB, true);
    expect(fake.badgeText.get(TAB)).toBe('•');
    expect(fake.titles.get(TAB)).toBe('actionTitle');
  });

  it('從「1」變 REC 或綠點：標題改回 actionTitle', async () => {
    await badge.setPending(TAB);
    await badge.setManualRecording(TAB);
    expect(fake.titles.get(TAB)).toBe('actionTitle');

    await badge.setPending(TAB);
    await badge.setRecording(TAB);
    expect(fake.titles.get(TAB)).toBe('actionTitle');
  });

  it('「!」到期恢復成「1」設 badgePendingTitle；恢復成空白設 actionTitle', async () => {
    putPending('p1', TAB, 'navigation');
    await badge.flashError(TAB);
    await advanceTo(3_000);
    expect(fake.badgeText.get(TAB)).toBe('1');
    expect(fake.titles.get(TAB)).toBe('badgePendingTitle');

    fake.data.clear();
    await badge.flashError(TAB);
    await advanceTo(6_000);
    expect(fake.badgeText.get(TAB)).toBe('');
    expect(fake.titles.get(TAB)).toBe('actionTitle');
  });

  it('setTitle 失敗（分頁已關）吞掉，不丟錯', async () => {
    fake.action.setTitle.mockRejectedValue(new Error('No tab with id: 7'));
    await expect(badge.setPending(TAB)).resolves.toBeUndefined();
    await expect(badge.clearPending(TAB, false)).resolves.toBeUndefined();
  });
});

describe('分頁事件（badge.ts 自掛監聽）', () => {
  it('載入時就同步註冊 tabs.onUpdated 與 tabs.onRemoved', () => {
    expect(fake.events.updated.addListener).toHaveBeenCalledTimes(1);
    expect(fake.events.removed.addListener).toHaveBeenCalledTimes(1);
  });

  it('onUpdated(complete)：徽章空、沒在錄、有 navigation pending → 「1」', async () => {
    putPending('p1', TAB, 'navigation');
    fake.events.updated.fire(TAB, { status: 'complete' });
    await vi.advanceTimersByTimeAsync(0);
    expect(fake.badgeText.get(TAB)).toBe('1');
    expect(fake.badgeColor.get(TAB)).toBe('#2563eb');
  });

  // T028：原本串接的 3 種情況改成 it.each；每種情況的資料與原本執行到那一步時相同，期望值不變
  it.each([
    ['只有 fallback', () => putPending('fb', TAB, 'fallback'), ''],
    [
      '正在錄（同時有 navigation pending）',
      () => {
        putPending('fb', TAB, 'fallback');
        putPending('p1', TAB, 'navigation');
        putRec(TAB);
      },
      '',
    ],
    [
      '徽章不是空的（有 navigation pending、沒在錄）',
      () => {
        putPending('fb', TAB, 'fallback');
        putPending('p1', TAB, 'navigation');
        fake.badgeText.set(TAB, '•');
      },
      '•',
    ],
  ])('onUpdated(complete)：%s → 不設「1」', async (_label, setup, expected) => {
    setup();
    fake.events.updated.fire(TAB, { status: 'complete' });
    await vi.advanceTimersByTimeAsync(0);
    expect(fake.badgeText.get(TAB) ?? '').toBe(expected);
  });

  it('onUpdated(loading) 不動徽章、不送 ping', async () => {
    putPending('p1', TAB, 'navigation');
    fake.events.updated.fire(TAB, { status: 'loading' });
    await vi.advanceTimersByTimeAsync(0);
    expect(fake.badgeText.get(TAB) ?? '').toBe('');
    expect(fake.tabs.sendMessage).not.toHaveBeenCalled();
  });

  it('onRemoved：清掉記憶體的 flashUntil', async () => {
    await badge.flashError(TAB);
    expect(badge.getFlashUntil(TAB)).toBe(t0 + badge.ERROR_FLASH_MS);
    fake.events.removed.fire(TAB, {});
    expect(badge.getFlashUntil(TAB)).toBeUndefined();
  });
});

describe('與 pendingPack 的常數一致', () => {
  it('NAVIGATION_PENDING_TTL_MS 等於 PENDING_TTL_MS（兩模組不可互相 import）', () => {
    expect(badge.NAVIGATION_PENDING_TTL_MS).toBe(PENDING_TTL_MS);
  });
});
