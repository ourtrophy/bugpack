// 待取回打包（T011）：假 chrome（tabs／storage.session／action／runtime），fake timers
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { onManualShortcut } from '../src/background/commands.ts';
import {
  handleManualMessage,
  handleTabRemoved,
  toggleManual,
} from '../src/background/manualRecording.ts';
import {
  discardPending,
  finalArrived,
  forgetTab,
  getNavigationPending,
  handlePendingMessage,
  handleTabUpdated,
  NAVIGATION_SETTLE_MS,
  openPending,
  PENDING_TTL_MS,
  purgeExpired,
  saveFallbackPack,
} from '../src/background/pendingPack.ts';
import { handleDrawerLinkMessage, isOpenPreviewMeta } from '../src/background/drawerLinks.ts';
import {
  getPending,
  getRec,
  getShot,
  listPending,
  setPending,
  setRec,
  type PendingPack,
  type RecState,
} from '../src/services/storage.ts';
import { enqueueForTab } from '../src/background/tabSerial.ts';
import { LIMITS, type TimelineEvent } from '../src/types/index.ts';
import type { OpenPreviewMeta, RecSyncMessage, RuntimeMessage } from '../src/types/messages.ts';

const TAB = 7;
const OTHER_TAB = 8;
const SELF = { id: 'bugpack', tab: { id: TAB } } as unknown as chrome.runtime.MessageSender;

type TabReply = (message: { type: string }) => unknown;

function installFakeChrome() {
  const log: string[] = [];
  const data = new Map<string, unknown>();
  const badgeText = new Map<number, string>();
  const badgeColor = new Map<number, string>();
  const closedTabs = new Set<number>();
  /** 是否讓 session.set 丟配額錯誤（回傳 true 就丟） */
  let quota: (items: Record<string, unknown>) => boolean = () => false;
  const replies: Record<string, TabReply> = {
    ping: () => {
      throw new Error('Could not establish connection. Receiving end does not exist.');
    },
    startManual: () => ({ ok: true }),
    stopManual: () => ({ ok: true }),
  };
  const session = {
    get: vi.fn(async (key: string | null) => {
      if (key === null) return Object.fromEntries(structuredClone([...data.entries()]));
      return data.has(key) ? { [key]: structuredClone(data.get(key)) } : {};
    }),
    set: vi.fn(async (items: Record<string, unknown>) => {
      if (quota(items)) throw new Error('QUOTA_BYTES quota exceeded');
      for (const [k, v] of Object.entries(items)) data.set(k, structuredClone(v));
    }),
    remove: vi.fn(async (key: string) => {
      data.delete(key);
    }),
    setAccessLevel: vi.fn(async () => {}),
  };
  const tabs = {
    sendMessage: vi.fn(async (_tabId: number, message: { type: string }) => {
      log.push(`send:${message.type}`);
      const reply = replies[message.type];
      if (!reply) throw new Error('Receiving end does not exist.');
      return reply(message);
    }),
    get: vi.fn(async (tabId: number) => {
      if (closedTabs.has(tabId)) throw new Error(`No tab with id: ${tabId}.`);
      return { id: tabId, url: 'http://app.test/page' };
    }),
    create: vi.fn(async (props: { url?: string }) => ({ id: 99, url: props.url })),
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
    runtime: { id: 'bugpack', getURL: (path: string) => `chrome-extension://bugpack/${path}` },
    storage: { session },
    tabs,
    scripting: { executeScript: vi.fn(async () => []) },
    action,
  });
  return {
    log,
    data,
    badgeText,
    badgeColor,
    closedTabs,
    replies,
    session,
    tabs,
    action,
    setQuota: (fn: typeof quota) => {
      quota = fn;
    },
  };
}

let fake: ReturnType<typeof installFakeChrome>;

const settle = () => vi.advanceTimersByTimeAsync(0);

const click = (n: number): TimelineEvent => ({
  id: `c${n}`,
  type: 'click',
  timestamp: 1_000 + n,
  selector: '#boom',
  text: `Click ${n}`,
});

const META = {
  url: 'http://app.test/checkout?step=2',
  viewport: '1280x720',
  userAgent: 'Mozilla/5.0 Test',
  lateInjection: true,
};

const recState = (startedAt: number, events: TimelineEvent[] = [click(1)]): RecState => ({
  startedAt,
  meta: { ...META },
  events,
  dropped: { quota: 1, expired: 0 },
});

const finalSync = (
  startedAt: number,
  events: TimelineEvent[] = [click(1), click(2)],
): RecSyncMessage => ({
  type: 'recSync',
  startedAt,
  meta: { ...META },
  events,
  dropped: { quota: 1, expired: 0 },
  final: true,
});

/** 模擬 SW 入口：同一則訊息依序交給兩個監聽（與 src/background/index.ts 的註冊順序相同） */
function deliver(message: RuntimeMessage, sender = SELF): void {
  handleManualMessage(message, sender, () => {});
  handlePendingMessage(message, sender);
}

const pendingKeys = () => [...fake.data.keys()].filter((key) => key.startsWith('pending:'));

const pack = (patch: Partial<PendingPack> & Pick<PendingPack, 'packId'>): PendingPack => ({
  tabId: TAB,
  kind: 'navigation',
  createdAt: Date.now(),
  events: [click(9)],
  meta: { ...META, startedAt: 1, endedAt: 2, dropped: { quota: 0, expired: 0 } },
  ...patch,
});

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date('2026-12-01T10:00:00Z'));
  fake = installFakeChrome();
  // final 記號在模組記憶體裡：每個測試從乾淨的狀態開始
  forgetTab(TAB);
  forgetTab(OTHER_TAB);
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe('主訊號：recSync final 後 250ms', () => {
  it('分頁仍在 → 轉 navigation pending、刪 rec:、徽章藍底「1」；pack.meta.url 等於 rec 的 meta.url', async () => {
    const startedAt = Date.now() - 15_000;
    await setRec(TAB, recState(startedAt));
    deliver(finalSync(startedAt));
    await settle();
    const rec = await getRec(TAB);
    expect(rec?.final).toBe(true);

    // 250ms 之前還沒轉
    await vi.advanceTimersByTimeAsync(NAVIGATION_SETTLE_MS - 1);
    expect(pendingKeys()).toEqual([]);
    await vi.advanceTimersByTimeAsync(1);

    expect(await getRec(TAB)).toBeUndefined();
    const packs = await listPending();
    expect(packs).toHaveLength(1);
    const created = packs[0]!;
    expect(created.kind).toBe('navigation');
    expect(created.tabId).toBe(TAB);
    expect(created.meta.url).toBe(rec!.meta.url);
    expect(created.meta).toMatchObject({
      viewport: '1280x720',
      userAgent: 'Mozilla/5.0 Test',
      lateInjection: true,
      startedAt,
      dropped: { quota: 1, expired: 0 },
    });
    // 結束時間＝收到 final 的時間：跳轉前 15 秒
    expect(Math.round((created.meta.endedAt - created.meta.startedAt) / 1000)).toBe(15);
    expect(created.events.map((event) => event.id)).toEqual(['c1', 'c2']);
    expect(fake.badgeText.get(TAB)).toBe('1');
    expect(fake.badgeColor.get(TAB)).toBe('#2563eb');
  });

  it('轉存完成後清掉同一輪的 final 記號；別輪的記號不動', async () => {
    await setRec(TAB, recState(100));
    deliver(finalSync(100));
    await settle();
    expect(finalArrived(TAB, 100)).toBe(true);
    await vi.advanceTimersByTimeAsync(NAVIGATION_SETTLE_MS);
    expect(pendingKeys()).toHaveLength(1);
    expect(finalArrived(TAB, 100)).toBe(false);

    // 遲到的上一輪 final（startedAt 對不上）在備援轉存時不被誤清
    await setRec(TAB, recState(300));
    handlePendingMessage(finalSync(200), SELF);
    handleTabUpdated(TAB, { status: 'loading' });
    await vi.advanceTimersByTimeAsync(NAVIGATION_SETTLE_MS);
    expect(await getRec(TAB)).toBeUndefined();
    expect(finalArrived(TAB, 200)).toBe(true);
  });

  it('250ms 內 onRemoved（關分頁）→ 不產生 pending', async () => {
    await setRec(TAB, recState(100));
    deliver(finalSync(100));
    await settle();
    fake.closedTabs.add(TAB);
    handleTabRemoved(TAB);
    await vi.advanceTimersByTimeAsync(NAVIGATION_SETTLE_MS * 2);

    expect(pendingKeys()).toEqual([]);
    expect(await getRec(TAB)).toBeUndefined();
    expect(fake.badgeText.get(TAB)).not.toBe('1');
  });

  it('分頁已不存在（tabs.get 失敗）但 rec 還在：不轉 pending', async () => {
    await setRec(TAB, recState(100));
    deliver(finalSync(100));
    fake.closedTabs.add(TAB);
    await vi.advanceTimersByTimeAsync(NAVIGATION_SETTLE_MS);
    expect(pendingKeys()).toEqual([]);
  });

  it('final 的 startedAt 與目前的錄製對不上（上一輪遲到）：不轉', async () => {
    await setRec(TAB, recState(200));
    deliver(finalSync(100));
    await vi.advanceTimersByTimeAsync(NAVIGATION_SETTLE_MS);
    expect(pendingKeys()).toEqual([]);
    expect(await getRec(TAB)).toBeDefined();
  });

  it('別的擴充功能送來的 final 不處理', async () => {
    await setRec(TAB, recState(100));
    handlePendingMessage(finalSync(100), {
      id: 'evil',
      tab: { id: TAB },
    } as unknown as chrome.runtime.MessageSender);
    await vi.advanceTimersByTimeAsync(NAVIGATION_SETTLE_MS);
    expect(pendingKeys()).toEqual([]);
  });
});

describe('備援：tabs.onUpdated(loading)', () => {
  it('ping 有回應（SPA pushState、舊文件還在）→ 不轉，仍在錄', async () => {
    await setRec(TAB, recState(100));
    fake.replies.ping = () => ({ type: 'pong', lateInjection: true, dashcam: false });
    handleTabUpdated(TAB, { status: 'loading' });
    await vi.advanceTimersByTimeAsync(NAVIGATION_SETTLE_MS);

    expect(pendingKeys()).toEqual([]);
    expect(await getRec(TAB)).toBeDefined();
  });

  it('ping 無回應（舊文件已不在）→ 轉 navigation pending、徽章「1」', async () => {
    await setRec(TAB, recState(100));
    handleTabUpdated(TAB, { status: 'loading' });
    await settle();
    // 也是等 250ms 合併
    expect(pendingKeys()).toEqual([]);
    await vi.advanceTimersByTimeAsync(NAVIGATION_SETTLE_MS);

    expect(await getRec(TAB)).toBeUndefined();
    const nav = await getNavigationPending(TAB);
    expect(nav?.meta.url).toBe(META.url);
    expect(fake.badgeText.get(TAB)).toBe('1');
  });

  it('分頁已不存在（tabs.get 失敗）但 rec 還在、ping 無回應：不轉 pending（與主訊號對稱）', async () => {
    await setRec(TAB, recState(100));
    handleTabUpdated(TAB, { status: 'loading' });
    fake.closedTabs.add(TAB);
    await vi.advanceTimersByTimeAsync(NAVIGATION_SETTLE_MS);
    expect(pendingKeys()).toEqual([]);
    expect(fake.badgeText.get(TAB)).not.toBe('1');
  });

  it('沒在錄：loading 什麼都不做', async () => {
    handleTabUpdated(TAB, { status: 'loading' });
    await vi.advanceTimersByTimeAsync(NAVIGATION_SETTLE_MS);
    expect(pendingKeys()).toEqual([]);
    expect(fake.log).toEqual([]);
  });

  it('主訊號與備援同時到：只產生一筆 pending', async () => {
    await setRec(TAB, recState(100));
    deliver(finalSync(100));
    handleTabUpdated(TAB, { status: 'loading' });
    await vi.advanceTimersByTimeAsync(NAVIGATION_SETTLE_MS * 2);
    expect(pendingKeys()).toHaveLength(1);
  });

  // T029 刪：原案例「載入完成（complete）：有未取回的 navigation → 補回「1」」（期望徽章為「1」）。
  // refreshBadgeAfterLoad 已移除，補「1」改由 badge.ts 的 handleBadgeTabUpdated 負責，
  // 對應 tests/badge.test.ts「onUpdated(complete)：徽章空、沒在錄、有 navigation pending → 「1」」
  it('載入完成（complete）：pendingPack 不再寫徽章（T029：補「1」統一交給 badge.ts）', async () => {
    await setPending(pack({ packId: 'a' }));
    handleTabUpdated(TAB, { status: 'complete' });
    await vi.advanceTimersByTimeAsync(NAVIGATION_SETTLE_MS * 2);
    expect(fake.badgeText.get(TAB)).toBeUndefined();
    expect(fake.action.setBadgeText).not.toHaveBeenCalled();
    expect(fake.log).toEqual([]);
  });

  // ── T029：pong.recording 分辨整頁跳轉與 SPA ──

  it('ping 回 recording: false（新文件已載入、沒有這次錄製；final 遺失）→ 轉 navigation pending、徽章「1」', async () => {
    await setRec(TAB, recState(100));
    fake.replies.ping = () => ({
      type: 'pong',
      lateInjection: false,
      dashcam: true,
      recording: false,
    });
    handleTabUpdated(TAB, { status: 'loading' });
    await vi.advanceTimersByTimeAsync(NAVIGATION_SETTLE_MS);

    expect(await getRec(TAB)).toBeUndefined();
    const nav = await getNavigationPending(TAB);
    expect(nav?.kind).toBe('navigation');
    expect(nav?.events.map((event) => event.id)).toEqual(['c1']);
    expect(fake.badgeText.get(TAB)).toBe('1');
  });

  it('ping 回 recording: true（SPA 的 pushState，舊文件還在錄）→ 不轉', async () => {
    await setRec(TAB, recState(100));
    fake.replies.ping = () => ({
      type: 'pong',
      lateInjection: false,
      dashcam: true,
      recording: true,
    });
    handleTabUpdated(TAB, { status: 'loading' });
    await vi.advanceTimersByTimeAsync(NAVIGATION_SETTLE_MS);

    expect(pendingKeys()).toEqual([]);
    expect(await getRec(TAB)).toBeDefined();
  });

  it('ping 回應沒有 recording 欄位（舊版 content script）→ 沿用舊判斷，不轉', async () => {
    await setRec(TAB, recState(100));
    fake.replies.ping = () => ({ type: 'pong', lateInjection: false, dashcam: true });
    handleTabUpdated(TAB, { status: 'loading' });
    await vi.advanceTimersByTimeAsync(NAVIGATION_SETTLE_MS);

    expect(pendingKeys()).toEqual([]);
    expect(await getRec(TAB)).toBeDefined();
  });

  // ── T029：結束時間用最後同步時間 ──

  it('rec.syncedAt 比現在早 2 秒：loading 備援轉出的 pending meta.endedAt === rec.syncedAt', async () => {
    const syncedAt = Date.now() - 2_000;
    await setRec(TAB, { ...recState(syncedAt - 10_000), syncedAt });
    handleTabUpdated(TAB, { status: 'loading' });
    await vi.advanceTimersByTimeAsync(NAVIGATION_SETTLE_MS);

    const nav = (await getNavigationPending(TAB))!;
    expect(nav.meta.endedAt).toBe(syncedAt);
    expect(nav.meta.endedAt - nav.meta.startedAt).toBe(10_000);
    // createdAt（TTL 起算）仍是轉存當下
    expect(nav.createdAt).toBe(Date.now());
  });

  it('沒有 syncedAt（還沒同步過）：退回轉存當下的時間', async () => {
    await setRec(TAB, recState(Date.now() - 10_000));
    handleTabUpdated(TAB, { status: 'loading' });
    await vi.advanceTimersByTimeAsync(NAVIGATION_SETTLE_MS);

    const nav = (await getNavigationPending(TAB))!;
    expect(nav.meta.endedAt).toBe(Date.now());
  });

  it('主訊號（final）照舊用 final 到達的時間，不用 syncedAt', async () => {
    const startedAt = Date.now() - 15_000;
    await setRec(TAB, { ...recState(startedAt), syncedAt: startedAt + 1_000 });
    const arrivedAt = Date.now();
    deliver(finalSync(startedAt));
    await vi.advanceTimersByTimeAsync(NAVIGATION_SETTLE_MS);

    const nav = (await getNavigationPending(TAB))!;
    expect(nav.meta.endedAt).toBe(arrivedAt);
  });
});

describe('T029：discardPack（預覽分頁 → SW）', () => {
  const PREVIEW_TAB = {
    id: 'bugpack',
    tab: { id: 55 },
    url: 'chrome-extension://bugpack/src/preview/index.html?pack=p1',
  } as unknown as chrome.runtime.MessageSender;
  const discardMsg = (packId: unknown): RuntimeMessage =>
    ({ type: 'discardPack', packId }) as RuntimeMessage;

  it('擴充功能頁面送來：刪掉該 pack、恢復徽章，刪完才回 { ok: true }；回傳 true 保持通道', async () => {
    await setPending(pack({ packId: 'p1' }));
    await setPending(pack({ packId: 'other', tabId: OTHER_TAB }));
    fake.badgeText.set(TAB, '1');
    const sendResponse = vi.fn();

    expect(handlePendingMessage(discardMsg('p1'), PREVIEW_TAB, sendResponse)).toBe(true);
    // 還沒刪完不回應
    expect(sendResponse).not.toHaveBeenCalled();
    await settle();

    expect(sendResponse).toHaveBeenCalledTimes(1);
    expect(sendResponse).toHaveBeenCalledWith({ ok: true });
    expect(await getPending('p1')).toBeUndefined();
    expect(await getPending('other')).toBeDefined();
    expect(fake.badgeText.get(TAB)).toBe('');
  });

  it('沒有 sender.tab 的擴充功能頁面（例如 Popup）也接受', async () => {
    await setPending(pack({ packId: 'p1' }));
    const sendResponse = vi.fn();
    const popup = { id: 'bugpack' } as unknown as chrome.runtime.MessageSender;
    expect(handlePendingMessage(discardMsg('p1'), popup, sendResponse)).toBe(true);
    await settle();
    expect(sendResponse).toHaveBeenCalledWith({ ok: true });
    expect(await getPending('p1')).toBeUndefined();
  });

  it('content script 送來的（sender.url 是網頁）被拒：不回應、pending 仍在、徽章不動', async () => {
    await setPending(pack({ packId: 'p1' }));
    fake.badgeText.set(TAB, '1');
    const sendResponse = vi.fn();
    const contentScript = {
      id: 'bugpack',
      tab: { id: TAB },
      url: 'http://app.test/page',
    } as unknown as chrome.runtime.MessageSender;

    expect(handlePendingMessage(discardMsg('p1'), contentScript, sendResponse)).toBeUndefined();
    expect(handlePendingMessage(discardMsg('p1'), SELF, sendResponse)).toBeUndefined();
    await settle();

    expect(sendResponse).not.toHaveBeenCalled();
    expect(await getPending('p1')).toBeDefined();
    expect(fake.badgeText.get(TAB)).toBe('1');
  });

  it('別的擴充功能、或 packId 不是非空字串：不處理', async () => {
    await setPending(pack({ packId: 'p1' }));
    const sendResponse = vi.fn();
    const foreign = { ...PREVIEW_TAB, id: 'evil' } as unknown as chrome.runtime.MessageSender;
    expect(handlePendingMessage(discardMsg('p1'), foreign, sendResponse)).toBeUndefined();
    expect(handlePendingMessage(discardMsg(''), PREVIEW_TAB, sendResponse)).toBeUndefined();
    expect(handlePendingMessage(discardMsg(42), PREVIEW_TAB, sendResponse)).toBeUndefined();
    await settle();
    expect(sendResponse).not.toHaveBeenCalled();
    expect(await getPending('p1')).toBeDefined();
  });

  it('刪除失敗：回 { ok: false }（預覽分頁不會誤切到「已丟掉」）', async () => {
    await setPending(pack({ packId: 'p1' }));
    fake.session.remove.mockRejectedValueOnce(new Error('boom'));
    const sendResponse = vi.fn();
    expect(handlePendingMessage(discardMsg('p1'), PREVIEW_TAB, sendResponse)).toBe(true);
    await settle();
    expect(sendResponse).toHaveBeenCalledWith({ ok: false });
    expect(await getPending('p1')).toBeDefined();
  });
});

describe('TTL、覆蓋與 kind', () => {
  it('寫入前清掉 30 分鐘過期的 pending（不分 kind）；未過期的留著', async () => {
    const now = Date.now();
    await setPending(pack({ packId: 'old', tabId: OTHER_TAB, createdAt: now - PENDING_TTL_MS }));
    await setPending(
      pack({
        packId: 'oldfb',
        tabId: OTHER_TAB,
        kind: 'fallback',
        createdAt: now - PENDING_TTL_MS - 1,
      }),
    );
    await setPending(
      pack({ packId: 'fresh', tabId: OTHER_TAB, createdAt: now - PENDING_TTL_MS + 1_000 }),
    );
    await setRec(TAB, recState(100));
    deliver(finalSync(100));
    await vi.advanceTimersByTimeAsync(NAVIGATION_SETTLE_MS);

    expect(await getPending('old')).toBeUndefined();
    expect(await getPending('oldfb')).toBeUndefined();
    expect(await getPending('fresh')).toBeDefined();
    expect(pendingKeys()).toHaveLength(2);
  });

  it('過期的 navigation 讀不到（getNavigationPending 視為沒有）', async () => {
    await setPending(pack({ packId: 'old', createdAt: Date.now() - PENDING_TTL_MS }));
    expect(await getNavigationPending(TAB)).toBeUndefined();
  });

  it('同分頁第二個 navigation 覆蓋第一個；別的分頁的不動', async () => {
    await setPending(pack({ packId: 'other', tabId: OTHER_TAB }));
    await setRec(TAB, recState(100));
    deliver(finalSync(100));
    await vi.advanceTimersByTimeAsync(NAVIGATION_SETTLE_MS);
    const first = await getNavigationPending(TAB);

    await setRec(TAB, recState(500));
    deliver(finalSync(500, [click(5)]));
    await vi.advanceTimersByTimeAsync(NAVIGATION_SETTLE_MS);
    const second = await getNavigationPending(TAB);

    expect(second?.packId).not.toBe(first?.packId);
    expect(await getPending(first!.packId)).toBeUndefined();
    expect(second?.events.map((event) => event.id)).toEqual(['c5']);
    expect(await getPending('other')).toBeDefined();
    expect((await listPending('navigation')).filter((p) => p.tabId === TAB)).toHaveLength(1);
  });

  it('同分頁已有 fallback pack 時產生 navigation pack：fallback 不被覆蓋', async () => {
    await setPending(pack({ packId: 'fb', kind: 'fallback' }));
    await setRec(TAB, recState(100));
    deliver(finalSync(100));
    await vi.advanceTimersByTimeAsync(NAVIGATION_SETTLE_MS);

    expect(await getPending('fb')).toBeDefined();
    expect(await listPending('fallback')).toHaveLength(1);
    expect(await listPending('navigation')).toHaveLength(1);
    expect(fake.badgeText.get(TAB)).toBe('1');
  });

  it('只有 fallback：徽章不是「1」、圖示不會開預覽（不參與取回）', async () => {
    await setPending(pack({ packId: 'fb', kind: 'fallback' }));
    handleTabUpdated(TAB, { status: 'complete' });
    await settle();
    expect(fake.badgeText.get(TAB) ?? '').not.toBe('1');
    expect(await getNavigationPending(TAB)).toBeUndefined();
    expect(await openPending(TAB)).toBe(false);
    expect(fake.tabs.create).not.toHaveBeenCalled();
  });

  it('listPending 依 kind 篩選、依 createdAt 排序，格式壞掉的略過', async () => {
    await setPending(pack({ packId: 'b', createdAt: 20 }));
    await setPending(pack({ packId: 'a', createdAt: 10, kind: 'fallback' }));
    fake.data.set('pending:bad', { packId: 'bad' });
    expect((await listPending()).map((p) => p.packId)).toEqual(['a', 'b']);
    expect((await listPending('navigation')).map((p) => p.packId)).toEqual(['b']);
    expect(await getPending('bad')).toBeUndefined();
  });
});

describe('取回與丟掉', () => {
  it('openPending：開 preview?pack=<id>，標記已取回並恢復徽章；打包保留（重新整理仍可看）', async () => {
    await setPending(pack({ packId: 'p1' }));
    fake.badgeText.set(TAB, '1');

    expect(await openPending(TAB)).toBe(true);
    expect(fake.tabs.create).toHaveBeenCalledWith({
      url: 'chrome-extension://bugpack/src/preview/index.html?pack=p1',
    });
    expect((await getPending('p1'))?.retrieved).toBe(true);
    expect(fake.badgeText.get(TAB)).toBe('');
    // 已取回：載入完成不再補「1」
    handleTabUpdated(TAB, { status: 'complete' });
    await settle();
    expect(fake.badgeText.get(TAB)).toBe('');
  });

  it('openPending：Dashcam 分頁恢復成綠點', async () => {
    await setPending(pack({ packId: 'p1' }));
    fake.badgeText.set(TAB, '1');
    fake.replies.ping = () => ({ type: 'pong', lateInjection: false, dashcam: true });
    await openPending(TAB);
    expect(fake.badgeText.get(TAB)).toBe('•');
  });

  it('discardPending：刪掉 navigation 並清徽章；徽章已不是「1」（例如 REC）就不動', async () => {
    await setPending(pack({ packId: 'p1' }));
    fake.badgeText.set(TAB, '1');
    await discardPending('p1');
    expect(await getPending('p1')).toBeUndefined();
    expect(fake.badgeText.get(TAB)).toBe('');

    await setPending(pack({ packId: 'p2' }));
    fake.badgeText.set(TAB, 'REC');
    await discardPending('p2');
    expect(fake.badgeText.get(TAB)).toBe('REC');
  });

  it('discardPending fallback：不動徽章', async () => {
    await setPending(pack({ packId: 'fb', kind: 'fallback' }));
    fake.badgeText.set(TAB, '1');
    await discardPending('fb');
    expect(await getPending('fb')).toBeUndefined();
    expect(fake.badgeText.get(TAB)).toBe('1');
  });
});

describe('停止（toggleManual）遇到跳轉：區分頁面已跳轉與打包例外（T010 審查遺留）', () => {
  it('分頁回 { ok: false } 且 rec 不是 final（本頁仍在錄、打包例外）：保留 rec，不轉 pending', async () => {
    await toggleManual(TAB);
    fake.replies.stopManual = () => ({ ok: false });
    await toggleManual(TAB);

    expect(await getRec(TAB)).toBeDefined();
    expect(pendingKeys()).toEqual([]);
    expect(fake.tabs.create).not.toHaveBeenCalled();
  });

  it('分頁回 { ok: false } 但 rec 已是 final（跳轉後新頁面沒有錄製）：轉 pending、開預覽', async () => {
    await toggleManual(TAB);
    const rec = (await getRec(TAB))!;
    await setRec(TAB, { ...rec, final: true });
    fake.replies.stopManual = () => ({ ok: false });
    await toggleManual(TAB);

    expect(await getRec(TAB)).toBeUndefined();
    expect(pendingKeys()).toHaveLength(1);
    expect(fake.tabs.create).toHaveBeenCalledTimes(1);
  });

  it('停止打包途中剛好 pagehide（final 先到、ok 後到）：finish 不刪 final 的 rec，250ms 後轉 pending', async () => {
    await toggleManual(TAB);
    const startedAt = (await getRec(TAB))!.startedAt;
    let release!: () => void;
    fake.replies.stopManual = () =>
      new Promise((resolve) => {
        release = () => resolve({ ok: true });
      });
    const stopping = toggleManual(TAB);
    await settle();
    // 打包途中 pagehide：最後一批到達
    deliver(finalSync(startedAt));
    release();
    await stopping;
    await settle();
    // final 寫進 rec，沒被 finish 刪掉
    expect((await getRec(TAB))?.final).toBe(true);

    await vi.advanceTimersByTimeAsync(NAVIGATION_SETTLE_MS);
    expect(await getRec(TAB)).toBeUndefined();
    const nav = await getNavigationPending(TAB);
    expect(nav?.events.map((event) => event.id)).toEqual(['c1', 'c2']);
    expect(fake.badgeText.get(TAB)).toBe('1');
  });

  // T012 改（D003 第 11、13 項）：原案例「…再按快捷鍵：重新開始錄製（rec 不再卡住）」期望第一次按就
  // 送 startManual、rec 存在、徽章 REC；改為第一次按 → 開啟打包、不送 startManual，取回後再按才開始錄製
  it('跳轉轉存後同一分頁再按快捷鍵：先開啟打包、不開始錄製；取回後再按 → 開始錄製（rec 不再卡住）', async () => {
    await toggleManual(TAB);
    const startedAt = (await getRec(TAB))!.startedAt;
    deliver(finalSync(startedAt));
    await vi.advanceTimersByTimeAsync(NAVIGATION_SETTLE_MS);
    expect(await getRec(TAB)).toBeUndefined();
    const nav = (await getNavigationPending(TAB))!;

    // 第一次按：openPending（開預覽分頁、標記已取回、徽章恢復），不送 startManual、不建立 rec
    fake.log.length = 0;
    await onManualShortcut(TAB);
    expect(fake.tabs.create).toHaveBeenCalledTimes(1);
    expect(fake.tabs.create).toHaveBeenCalledWith({
      url: `chrome-extension://bugpack/src/preview/index.html?pack=${nav.packId}`,
    });
    expect(fake.log).not.toContain('send:startManual');
    expect(await getRec(TAB)).toBeUndefined();
    expect((await getNavigationPending(TAB))?.retrieved).toBe(true);
    expect(fake.badgeText.get(TAB)).toBe('');

    // 已取回：再按 → 開始錄製、徽章 REC，不再開預覽
    await onManualShortcut(TAB);
    expect(fake.tabs.create).toHaveBeenCalledTimes(1);
    expect(fake.log).toContain('send:startManual');
    expect(await getRec(TAB)).toBeDefined();
    expect(fake.badgeText.get(TAB)).toBe('REC');
  });

  it('跳轉打包丟掉後再按快捷鍵 → 開始錄製、徽章 REC（T012）', async () => {
    await setPending(pack({ packId: 'p1' }));
    await discardPending('p1');

    await onManualShortcut(TAB);
    expect(fake.tabs.create).not.toHaveBeenCalled();
    expect(fake.log).toContain('send:startManual');
    expect(await getRec(TAB)).toBeDefined();
    expect(fake.badgeText.get(TAB)).toBe('REC');
  });

  it('只有 fallback pending、或待取回打包屬於別的分頁 → 快捷鍵照常開始錄製（T012）', async () => {
    await setPending(pack({ packId: 'fb', kind: 'fallback' }));
    await setPending(pack({ packId: 'other', tabId: OTHER_TAB }));

    await onManualShortcut(TAB);
    expect(fake.tabs.create).not.toHaveBeenCalled();
    expect(fake.log).toContain('send:startManual');
    expect(await getRec(TAB)).toBeDefined();
    expect(fake.badgeText.get(TAB)).toBe('REC');
    // 別的分頁那筆沒被動到
    expect((await getPending('other'))?.retrieved).toBeUndefined();
  });

  it('待取回打包已過期 → 快捷鍵照常開始錄製（T012）', async () => {
    await setPending(pack({ packId: 'old', createdAt: Date.now() - PENDING_TTL_MS }));

    await onManualShortcut(TAB);
    expect(fake.tabs.create).not.toHaveBeenCalled();
    expect(await getRec(TAB)).toBeDefined();
  });

  it('還有未取回的跳轉打包時，新錄製停止後徽章回「1」', async () => {
    await setPending(pack({ packId: 'p1' }));
    await toggleManual(TAB);
    await toggleManual(TAB);
    expect(fake.badgeText.get(TAB)).toBe('1');
  });
});

describe('storage：pending 配額不足（architecture 第 5 節）', () => {
  it('先刪最舊的一筆 pending 重試；仍不足就截掉較舊的一半事件並計入 meta.dropped.quota', async () => {
    await setPending(pack({ packId: 'oldest', tabId: OTHER_TAB, createdAt: 1 }));
    // 新打包事件超過 2 筆就寫不進去
    fake.setQuota((items) =>
      Object.values(items).some(
        (value) =>
          (value as { events?: unknown[] }).events !== undefined &&
          (value as { events: unknown[] }).events.length > 2,
      ),
    );
    const written = await setPending(
      pack({ packId: 'big', events: [click(1), click(2), click(3), click(4), click(5)] }),
    );

    expect(await getPending('oldest')).toBeUndefined();
    expect(written.events.map((event) => event.id)).toEqual(['c4', 'c5']);
    expect(written.meta.dropped.quota).toBe(3);
    expect((await getPending('big'))?.events).toHaveLength(2);
  });

  it('不是配額的錯誤直接往外拋', async () => {
    fake.setQuota(() => {
      throw new Error('boom');
    });
    await expect(setPending(pack({ packId: 'x' }))).rejects.toThrow('boom');
  });
});

describe('T018：複製失敗備援（fallback pack）與設定頁連結', () => {
  const FALLBACK_META: OpenPreviewMeta = {
    ...META,
    mode: 'dashcam',
    durationSec: 15,
    notCaptured: [],
    dropped: { quota: 2, expired: 1 },
    note: '按儲存後白屏',
    preset: 'backend',
  };
  const openPreviewMsg = (meta: unknown = FALLBACK_META): RuntimeMessage =>
    ({ type: 'openPreview', events: [click(1), click(2)], meta }) as RuntimeMessage;

  it('saveFallbackPack：kind === fallback、帶原始事件與備註／預設／模式；Duration 以起訖倒推相同秒數', async () => {
    const written = await saveFallbackPack(TAB, [click(1)], FALLBACK_META);
    expect(written.kind).toBe('fallback');
    expect(written.tabId).toBe(TAB);
    const stored = await getPending(written.packId);
    expect(stored?.kind).toBe('fallback');
    expect(stored?.events.map((event) => event.id)).toEqual(['c1']);
    expect(stored?.meta).toMatchObject({
      url: META.url,
      note: '按儲存後白屏',
      preset: 'backend',
      mode: 'dashcam',
      dropped: { quota: 2, expired: 1 },
    });
    expect((stored!.meta.endedAt - stored!.meta.startedAt) / 1000).toBe(15);
  });

  it('不觸發徽章「1」、不覆蓋同分頁的 navigation pack；navigation 仍可取回', async () => {
    await setRec(TAB, recState(100));
    deliver(finalSync(100));
    await vi.advanceTimersByTimeAsync(NAVIGATION_SETTLE_MS);
    const nav = await getNavigationPending(TAB);
    expect(nav).toBeDefined();
    // 先清掉徽章，確認 fallback 不會把它設成「1」
    fake.badgeText.set(TAB, '');
    fake.badgeText.set(OTHER_TAB, '');

    await saveFallbackPack(TAB, [click(3)], FALLBACK_META);
    await saveFallbackPack(OTHER_TAB, [click(4)], FALLBACK_META);
    expect(fake.badgeText.get(TAB)).toBe('');
    expect(fake.badgeText.get(OTHER_TAB)).toBe('');
    expect((await getNavigationPending(TAB))?.packId).toBe(nav!.packId);
    expect(await listPending('navigation')).toHaveLength(1);
    expect(await listPending('fallback')).toHaveLength(2);
    expect(await getNavigationPending(OTHER_TAB)).toBeUndefined();
  });

  it('openPreview 訊息：存 fallback 後開 preview?pack=<id>；徽章不是「1」', async () => {
    handleDrawerLinkMessage(openPreviewMsg(), SELF);
    await settle();
    const [fallback] = await listPending('fallback');
    expect(fallback?.tabId).toBe(TAB);
    expect(fallback?.events.map((event) => event.id)).toEqual(['c1', 'c2']);
    expect(fake.tabs.create).toHaveBeenCalledTimes(1);
    expect(fake.tabs.create).toHaveBeenCalledWith({
      url: `chrome-extension://bugpack/src/preview/index.html?pack=${encodeURIComponent(fallback!.packId)}`,
    });
    expect(fake.badgeText.get(TAB) ?? '').not.toBe('1');
  });

  it('openOptions 訊息：開設定頁 #redaction', async () => {
    handleDrawerLinkMessage({ type: 'openOptions', section: 'redaction' }, SELF);
    await settle();
    expect(fake.tabs.create).toHaveBeenCalledWith({
      url: 'chrome-extension://bugpack/src/options/index.html#redaction',
    });
  });

  it('openOptions 訊息：output 開設定頁 #output（T084）', async () => {
    handleDrawerLinkMessage({ type: 'openOptions', section: 'output' }, SELF);
    await settle();
    expect(fake.tabs.create.mock.calls).toEqual([
      [{ url: 'chrome-extension://bugpack/src/options/index.html#output' }],
    ]);
  });

  it('別的擴充功能、不是來自分頁、或格式壞掉的訊息：一律不處理', async () => {
    const foreign = { id: 'evil', tab: { id: TAB } } as unknown as chrome.runtime.MessageSender;
    const noTab = { id: 'bugpack' } as unknown as chrome.runtime.MessageSender;
    handleDrawerLinkMessage(openPreviewMsg(), foreign);
    handleDrawerLinkMessage({ type: 'openOptions', section: 'redaction' }, foreign);
    handleDrawerLinkMessage(openPreviewMsg(), noTab);
    handleDrawerLinkMessage({ type: 'openOptions', section: 'redaction' }, noTab);
    handleDrawerLinkMessage(openPreviewMsg({ ...FALLBACK_META, preset: 'evil' }), SELF);
    handleDrawerLinkMessage(openPreviewMsg({ ...FALLBACK_META, mode: 'x' }), SELF);
    handleDrawerLinkMessage(openPreviewMsg(null), SELF);
    handleDrawerLinkMessage(
      { type: 'openOptions', section: 'other' } as unknown as RuntimeMessage,
      SELF,
    );
    await settle();
    expect(fake.tabs.create).not.toHaveBeenCalled();
    expect(pendingKeys()).toHaveLength(0);
  });

  // ── T029（T018 審查建議）：失敗要回覆、dropped 要是有限非負數 ──

  it('openPreview 成功：分頁開了才回 { ok: true }；回傳 true 保持通道', async () => {
    const sendResponse = vi.fn();
    expect(handleDrawerLinkMessage(openPreviewMsg(), SELF, sendResponse)).toBe(true);
    expect(sendResponse).not.toHaveBeenCalled();
    await settle();
    expect(sendResponse).toHaveBeenCalledTimes(1);
    expect(sendResponse).toHaveBeenCalledWith({ ok: true });
    expect(fake.tabs.create).toHaveBeenCalledTimes(1);
  });

  it('openPreview 存不進去（配額不足）：回 { ok: false }、不開分頁、不留 fallback', async () => {
    fake.setQuota(() => true);
    const sendResponse = vi.fn();
    expect(handleDrawerLinkMessage(openPreviewMsg(), SELF, sendResponse)).toBe(true);
    await settle();
    expect(sendResponse).toHaveBeenCalledTimes(1);
    expect(sendResponse).toHaveBeenCalledWith({ ok: false });
    expect(fake.tabs.create).not.toHaveBeenCalled();
    expect(pendingKeys()).toHaveLength(0);
  });

  it('openPreview 開不了分頁（tabs.create 失敗）：回 { ok: false }', async () => {
    fake.tabs.create.mockRejectedValueOnce(new Error('No current window'));
    const sendResponse = vi.fn();
    handleDrawerLinkMessage(openPreviewMsg(), SELF, sendResponse);
    await settle();
    expect(sendResponse).toHaveBeenCalledWith({ ok: false });
  });

  it('openPreview 開不了分頁：刪掉剛存的 fallback，別的打包不動', async () => {
    // 另一個分頁先存好一份 fallback：不該被這次失敗的清理波及
    await saveFallbackPack(OTHER_TAB, [click(9)], FALLBACK_META);
    const kept = (await listPending('fallback')).map((pack) => pack.packId);
    expect(kept).toHaveLength(1);

    fake.tabs.create.mockRejectedValueOnce(new Error('No current window'));
    const sendResponse = vi.fn();
    handleDrawerLinkMessage(openPreviewMsg(), SELF, sendResponse);
    await settle();
    expect(sendResponse).toHaveBeenCalledWith({ ok: false });
    expect(fake.tabs.create).toHaveBeenCalledTimes(1);
    expect((await listPending('fallback')).map((pack) => pack.packId)).toEqual(kept);
  });

  it('openPreview 格式壞掉：回 { ok: false }（抽屜不會停在處理中），不存不開', async () => {
    const sendResponse = vi.fn();
    handleDrawerLinkMessage(
      openPreviewMsg({ ...FALLBACK_META, preset: 'evil' }),
      SELF,
      sendResponse,
    );
    await settle();
    expect(sendResponse).toHaveBeenCalledWith({ ok: false });
    expect(fake.tabs.create).not.toHaveBeenCalled();
    expect(pendingKeys()).toHaveLength(0);
  });

  it.each([
    ['quota 為 NaN', { quota: Number.NaN, expired: 0 }],
    ['quota 為 Infinity', { quota: Number.POSITIVE_INFINITY, expired: 0 }],
    ['quota 為負數', { quota: -1, expired: 0 }],
    ['expired 為 NaN', { quota: 0, expired: Number.NaN }],
    ['expired 為 -Infinity', { quota: 0, expired: Number.NEGATIVE_INFINITY }],
    ['expired 為負數', { quota: 0, expired: -3 }],
  ])('isOpenPreviewMeta：dropped 的 %s 不通過', (_label, dropped) => {
    expect(isOpenPreviewMeta({ ...FALLBACK_META, dropped })).toBe(false);
  });

  it('isOpenPreviewMeta：dropped 為 0 或正的有限數通過', () => {
    expect(isOpenPreviewMeta({ ...FALLBACK_META, dropped: { quota: 0, expired: 0 } })).toBe(true);
    expect(isOpenPreviewMeta({ ...FALLBACK_META, dropped: { quota: 7, expired: 120 } })).toBe(true);
  });

  it('isOpenPreviewMeta：完整的 meta 通過、缺欄位不通過', () => {
    expect(isOpenPreviewMeta(FALLBACK_META)).toBe(true);
    const withoutNote: Record<string, unknown> = { ...FALLBACK_META };
    delete withoutNote.note;
    expect(isOpenPreviewMeta(withoutNote)).toBe(false);
    expect(isOpenPreviewMeta({ ...FALLBACK_META, notCaptured: [1] })).toBe(false);
  });

  // ── T080：帶截圖 ──

  const DATA_URL = 'data:image/jpeg;base64,AAAA';
  const isShot = (items: Record<string, unknown>) =>
    Object.keys(items).some((key) => key.startsWith('shot:'));

  /** 送 openPreview 並等處理完；回傳抽屜收到的回覆與存下的 fallback */
  async function openPreview(shot: unknown, meta: object = {}) {
    const sendResponse = vi.fn();
    const message = {
      ...openPreviewMsg({ ...FALLBACK_META, ...meta }),
      shot,
    } as unknown as RuntimeMessage;
    handleDrawerLinkMessage(message, SELF, sendResponse);
    await settle();
    return { reply: sendResponse.mock.calls, saved: (await listPending('fallback'))[0] };
  }

  it('T080：帶圖與 copyStep：開分頁之前就存好圖，copyStep 寫進 pending.meta', async () => {
    let shotsAtOpen = 0;
    fake.tabs.create.mockImplementationOnce(async () => {
      shotsAtOpen = [...fake.data.keys()].filter((key) => key.startsWith('shot:')).length;
      return { id: 99, url: undefined };
    });
    const { reply, saved } = await openPreview(
      { dataUrl: DATA_URL, kind: 'capture' },
      { copyStep: 'image' },
    );
    expect(reply).toEqual([[{ ok: true }]]);
    expect(shotsAtOpen).toBe(1);
    expect(saved?.meta.copyStep).toBe('image');
    expect(await getShot(saved!.packId)).toMatchObject({
      status: 'ok',
      kind: 'capture',
      dataUrl: DATA_URL,
    });
  });

  it.each<[string, unknown]>([
    ['沒帶', undefined],
    ['不是物件', DATA_URL],
    ['不是 JPEG', { dataUrl: 'data:image/png;base64,AAAA', kind: 'capture' }],
    ['不是字串', { dataUrl: 1, kind: 'capture' }],
    [
      '過長',
      {
        dataUrl: 'data:image/jpeg;base64,'.padEnd(LIMITS.shotMaxChars + 1, 'A'),
        kind: 'capture',
      },
    ],
    ['kind 不合法', { dataUrl: DATA_URL, kind: 'evil' }],
  ])('T080：圖%s → 沒有圖但仍開分頁；帶 copyStep 則算失敗', async (_name, shot) => {
    const { reply, saved } = await openPreview(shot);
    expect(reply).toEqual([[{ ok: true }]]);
    expect(await getShot(saved!.packId)).toBeUndefined();
    expect(fake.tabs.create).toHaveBeenCalledTimes(1);

    await discardPending(saved!.packId);
    const image = await openPreview(shot, { copyStep: 'image' });
    expect(image.reply).toEqual([[{ ok: false }]]);
    expect(image.saved).toBeUndefined();
    expect(fake.tabs.create).toHaveBeenCalledTimes(1);
  });

  it('T080：長度剛好等於上限的圖可以存', async () => {
    const dataUrl = 'data:image/jpeg;base64,'.padEnd(LIMITS.shotMaxChars, 'A');
    const { saved } = await openPreview({ dataUrl, kind: 'capture' });
    expect((await getShot(saved!.packId))?.status).toBe('ok');
  });

  it('T080：圖存不進去：沒帶 copyStep 仍開分頁；帶 copyStep 回失敗、不開分頁、pending 已刪', async () => {
    fake.setQuota((items) => isShot(items) && JSON.stringify(items).includes(DATA_URL));
    const shot = { dataUrl: DATA_URL, kind: 'capture' };
    const text = await openPreview(shot);
    expect(text.reply).toEqual([[{ ok: true }]]);
    expect((await getShot(text.saved!.packId))?.status).toBe('failed');
    expect(fake.tabs.create).toHaveBeenCalledTimes(1);
    await discardPending(text.saved!.packId);

    const image = await openPreview(shot, { copyStep: 'image' });
    expect(image.reply).toEqual([[{ ok: false }]]);
    expect(fake.tabs.create).toHaveBeenCalledTimes(1);
    expect(fake.data.size).toBe(0);
  });

  it('T080：copyStep 不是 image 的 meta 不通過', () => {
    expect(isOpenPreviewMeta({ ...FALLBACK_META, copyStep: 'image' })).toBe(true);
    expect(isOpenPreviewMeta({ ...FALLBACK_META, copyStep: 'text' })).toBe(false);
  });
});

describe('T080：換頁後取回補拍', () => {
  const DATA_URL = 'data:image/jpeg;base64,BBBB';
  /** 分頁目前的網址；undefined＝讀不到 */
  let url: string | undefined;
  let settings: Record<string, unknown>;
  const captureVisibleTab = vi.fn<() => Promise<string>>();
  /** 送到網頁的 shotUi */
  const shotUi = () =>
    fake.tabs.sendMessage.mock.calls
      .map(([, message]) => message as { type: string; hidden?: boolean; token?: string })
      .filter(({ type }) => type === 'shotUi');

  beforeEach(async () => {
    url = 'http://app.test/new-page';
    settings = {};
    captureVisibleTab.mockReset().mockImplementation(async () => DATA_URL);
    fake.tabs.get.mockImplementation(
      async (id) =>
        ({ id, url, active: true, windowId: 1 }) as unknown as { id: number; url: string },
    );
    Object.assign(fake.tabs, {
      captureVisibleTab,
      onActivated: { addListener: vi.fn(), removeListener: vi.fn() },
    });
    Object.assign(chrome.storage, { local: { get: async () => ({ settings }) } });
    fake.replies.shotUi = () => ({ ok: true });
    await setPending(pack({ packId: 'p1' }));
  });

  const expectOpened = (times = 1) => expect(fake.tabs.create).toHaveBeenCalledTimes(times);

  it('同主機：藏 UI → 拍照 → 以同一個 token 還原；開分頁前已標記取回並存好圖', async () => {
    let atOpen: unknown;
    fake.tabs.create.mockImplementationOnce(async () => {
      atOpen = { shot: await getShot('p1'), retrieved: (await getPending('p1'))?.retrieved };
      return { id: 99, url: undefined };
    });
    expect(await openPending(TAB)).toBe(true);
    expect(atOpen).toMatchObject({
      shot: { status: 'ok', kind: 'afterNavigation', dataUrl: DATA_URL },
      retrieved: true,
    });
    const [hide, show] = shotUi();
    expect(shotUi()).toHaveLength(2);
    expect(hide).toMatchObject({ hidden: true, token: expect.stringMatching(/.{8,}/) });
    expect(show).toEqual({ ...hide, hidden: false });
  });

  it('第二次取回：再開一頁，沿用同一張、不重拍', async () => {
    await openPending(TAB);
    await openPending(TAB);
    expectOpened(2);
    expect(captureVisibleTab).toHaveBeenCalledTimes(1);
    expect((await getShot('p1'))?.dataUrl).toBe(DATA_URL);
  });

  it('設定關閉：不拍、不存紀錄，仍開預覽頁', async () => {
    settings = { attachScreenshot: false };
    await openPending(TAB);
    expectOpened();
    expect(captureVisibleTab).not.toHaveBeenCalled();
    expect(shotUi()).toHaveLength(0);
    expect(await getShot('p1')).toBeUndefined();
  });

  it('讀設定失敗：不知道有沒有關閉，不拍、不存紀錄，仍開預覽頁', async () => {
    Object.assign(chrome.storage, {
      local: { get: () => Promise.reject(new Error('storage broken')) },
    });
    expect(await openPending(TAB)).toBe(true);
    expectOpened();
    expect(captureVisibleTab).toHaveBeenCalledTimes(0);
    expect(shotUi()).toHaveLength(0);
    expect(fake.data.has('shot:p1')).toBe(false);
  });

  it.each<[string, string | undefined, string]>([
    ['主機不同', 'http://evil.test/', 'otherSite'],
    ['連接埠不同', 'http://app.test:8080/', 'otherSite'],
    ['讀不到網址', undefined, 'failed'],
    ['網址無法解析', 'not a url', 'failed'],
  ])('%s：不拍也不動網頁的 UI，仍開預覽頁', async (_name, current, status) => {
    url = current;
    await openPending(TAB);
    expectOpened();
    expect(captureVisibleTab).not.toHaveBeenCalled();
    expect(shotUi()).toHaveLength(0);
    expect((await getShot('p1'))?.status).toBe(status);
  });

  it('藏 UI 期間換到別的主機：拍照服務自己看不出來，圖仍要丟掉', async () => {
    fake.replies.shotUi = () => {
      url = 'http://evil.test/';
      return { ok: true };
    };
    await openPending(TAB);
    expectOpened();
    // 前提：真的拍到了別的網站
    expect(captureVisibleTab).toHaveBeenCalledTimes(1);
    expect(await getShot('p1')).toMatchObject({ status: 'otherSite' });
    expect(await getShot('p1')).not.toHaveProperty('dataUrl');
  });

  it.each<[string, () => unknown, number, string]>([
    [
      '沒有接收者',
      () => {
        throw new Error('Could not establish connection. Receiving end does not exist.');
      },
      1,
      'ok',
    ],
    ['回 ok: false', () => ({ ok: false }), 0, 'failed'],
    ['逾時', () => new Promise(() => {}), 0, 'failed'],
    [
      '通道中途關閉',
      () => {
        throw new Error('A listener indicated an asynchronous response, but the channel closed');
      },
      0,
      'failed',
    ],
  ])('shotUi %s：拍或不拍都開預覽頁，也都送還原', async (name, reply, shots, status) => {
    fake.replies.shotUi = reply;
    const opened = openPending(TAB);
    await vi.advanceTimersByTimeAsync(249);
    if (name === '逾時') expectOpened(0);
    await vi.advanceTimersByTimeAsync(1);
    expect(await opened).toBe(true);
    expectOpened();
    expect(captureVisibleTab).toHaveBeenCalledTimes(shots);
    expect((await getShot('p1'))?.status).toBe(status);
    expect(shotUi().map(({ hidden }) => hidden)).toEqual([true, false]);
  });

  it('拍照失敗、永不回覆或圖存不進去：都開預覽頁，文字還在', async () => {
    captureVisibleTab.mockRejectedValueOnce(new Error('no permission'));
    await openPending(TAB);
    expectOpened(1);
    expect((await getShot('p1'))?.status).toBe('failed');

    await setPending(pack({ packId: 'p2', createdAt: Date.now() + 1 }));
    captureVisibleTab.mockImplementationOnce(() => new Promise(() => {}));
    const hung = openPending(TAB);
    await vi.advanceTimersByTimeAsync(LIMITS.shotTimeoutMs);
    expect(await hung).toBe(true);
    expectOpened(2);
    expect((await getShot('p2'))?.status).toBe('failed');

    await setPending(pack({ packId: 'p3', createdAt: Date.now() + 2 }));
    fake.setQuota((items) => 'shot:p3' in items);
    expect(await openPending(TAB)).toBe(true);
    expectOpened(3);
    expect((await getPending('p3'))?.events).toHaveLength(1);
  });

  it('標記取回時配額不足（會清掉既有截圖）：剛拍的圖不受影響', async () => {
    let rejected = false;
    fake.setQuota((items) => {
      const first = 'pending:p1' in items && !rejected;
      if (first) rejected = true;
      return first;
    });
    fake.data.set('pending:old', pack({ packId: 'old', tabId: OTHER_TAB, createdAt: 1 }));
    await openPending(TAB);
    expect(rejected).toBe(true);
    expect((await getPending('p1'))?.retrieved).toBe(true);
    expect((await getShot('p1'))?.status).toBe('ok');
  });

  it('拍照期間打包被丟掉：不寫回打包與截圖，也不開空的預覽頁', async () => {
    captureVisibleTab.mockImplementationOnce(async () => {
      await discardPending('p1');
      return DATA_URL;
    });
    expect(await openPending(TAB)).toBe(false);
    expectOpened(0);
    expect(fake.data.size).toBe(0);
  });

  it('標記取回的讀與寫之間被丟掉：不寫回來', async () => {
    let discarded: Promise<void> | undefined;
    const get = fake.session.get.getMockImplementation()!;
    fake.session.get.mockImplementation(async (key) => {
      const value = await get(key);
      if (key === 'pending:p1' && !discarded) {
        discarded = discardPending('p1');
        // 讓刪除有機會搶在寫入之前
        for (let i = 0; i < 20; i += 1) await Promise.resolve();
      }
      return value;
    });
    await openPending(TAB);
    await discarded;
    expect(discarded).toBeDefined();
    expect(fake.data.size).toBe(0);
  });

  it('拍照期間被新的打包取代：改開新的那一筆', async () => {
    captureVisibleTab.mockImplementationOnce(async () => {
      await discardPending('p1');
      await setPending(pack({ packId: 'p2' }));
      return DATA_URL;
    });
    expect(await openPending(TAB)).toBe(true);
    expect(fake.tabs.create.mock.calls).toEqual([
      [{ url: 'chrome-extension://bugpack/src/preview/index.html?pack=p2' }],
    ]);
  });

  it('同時取回兩次：共用同一次；失敗後再呼叫會重新執行', async () => {
    fake.tabs.create.mockRejectedValueOnce(new Error('No current window'));
    const both = await Promise.allSettled([openPending(TAB), openPending(TAB)]);
    expect(both.map(({ status }) => status)).toEqual(['rejected', 'rejected']);
    expectOpened(1);
    expect(captureVisibleTab).toHaveBeenCalledTimes(1);

    expect(await Promise.all([openPending(TAB), openPending(TAB)])).toEqual([true, true]);
    expectOpened(2);
  });

  it('補拍期間再按快捷鍵：仍是同一次取回，不開始錄製', async () => {
    let shutter!: () => void;
    captureVisibleTab.mockImplementationOnce(
      () => new Promise((resolve) => (shutter = () => resolve(DATA_URL))),
    );
    const first = onManualShortcut(TAB);
    await settle();
    expect((await getPending('p1'))?.retrieved).toBe(true);
    const second = onManualShortcut(TAB);
    await settle();
    shutter();
    await Promise.all([first, second]);
    expectOpened(1);
    expect(fake.log).not.toContain('send:startManual');
  });

  it.each<[string, string | null]>([
    ['isManualRecording', `rec:${TAB}`],
    ['hasUnretrievedNavigation', null],
  ])('快捷鍵在 %s 等待期間才開始取回：併入同一次，不開始錄製', async (_name, awaitedKey) => {
    let shutter!: () => void;
    captureVisibleTab.mockImplementationOnce(
      () => new Promise((resolve) => (shutter = () => resolve(DATA_URL))),
    );
    const get = fake.session.get.getMockImplementation()!;
    let retrieval: Promise<boolean> | undefined;
    fake.session.get.mockImplementation(async (key) => {
      if (key === awaitedKey && !retrieval) {
        // 快捷鍵正在等這次讀取：這時才從 Popup 取回，而且已經標記完
        retrieval = openPending(TAB);
        while (!(fake.data.get('pending:p1') as PendingPack).retrieved) await Promise.resolve();
      }
      return get(key);
    });
    const pressed = onManualShortcut(TAB);
    await settle();
    expect(retrieval).toBeDefined();
    shutter();
    await Promise.all([pressed, retrieval]);
    expectOpened(1);
    expect(captureVisibleTab).toHaveBeenCalledTimes(1);
    expect(fake.log).not.toContain('send:startManual');
  });

  it('佇列工作內與外部同時取回：不死結，只開一頁', async () => {
    const results: boolean[] = [];
    const queued = enqueueForTab(TAB, async () => {
      // 讓外部的呼叫先登記
      await Promise.resolve();
      results.push(await openPending(TAB));
    });
    void openPending(TAB).then((ok) => results.push(ok));
    void queued.then(() => results.push(true));
    await vi.advanceTimersByTimeAsync(2000);
    expect(results).toEqual([true, true, true]);
    expectOpened(1);
  });

  it('清過期打包時一併清掉孤兒截圖', async () => {
    fake.data.set('shot:ghost', { packId: 'ghost' });
    await purgeExpired();
    expect([...fake.data.keys()]).toEqual(['pending:p1']);
  });
});
