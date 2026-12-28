// SW 入口（T008）：permissions.onAdded／onRemoved 與 dashcamDomains 設定變更會觸發 reconcile()
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { DEFAULT_SETTINGS } from '../src/types/index.ts';

// reconcile：計次用的 spy；實際回傳的 promise 由 reconcileImpl 產生（不經 vi.fn，避免 vitest 追蹤結果時替它掛 then）
const reconcile = vi.fn();
let reconcileImpl: () => Promise<void> = async () => {};

vi.mock('../src/background/scriptRegistry.ts', () => ({
  reconcile: () => {
    reconcile();
    return reconcileImpl();
  },
  reinjectOpenTabs: vi.fn(async () => {}),
  whenIdle: vi.fn(async () => {}),
}));
vi.mock('../src/background/commands.ts', () => ({
  captureTab: vi.fn(),
  registerCommands: vi.fn(),
  getShortcuts: vi.fn(async () => ({ type: 'shortcuts', manualRec: 'Ctrl+Shift+E' })),
}));
vi.mock('../src/background/badge.ts', () => ({
  getBadge: vi.fn(),
  setRecording: vi.fn(),
}));

type Listener = (...args: unknown[]) => void;

/** 假事件：記住 addListener 註冊的回呼，測試可手動觸發 */
function fakeEvent() {
  const listeners: Listener[] = [];
  return {
    listeners,
    addListener: vi.fn((cb: Listener) => listeners.push(cb)),
    removeListener: vi.fn(),
    fire: (...args: unknown[]) => listeners.forEach((cb) => cb(...args)),
  };
}

/** 假 tabs.create：tabsCreate 只計次與記參數；回傳的 promise 由 tabsCreateImpl 產生（理由同 reconcileImpl） */
const tabsCreate = vi.fn();
let tabsCreateImpl: (props: { url?: string }) => Promise<unknown> = async (props) => ({
  id: 1,
  url: props.url,
});

/** 額外的 chrome API（T084）：storage.session 與拍照用的 tabs 方法；不給就維持沒有 */
interface FakeExtras {
  session?: unknown;
  tabs?: Record<string, unknown>;
}

function installFakeChrome(extras: FakeExtras = {}) {
  tabsCreate.mockClear();
  tabsCreateImpl = async (props) => ({ id: 1, url: props.url });
  const events = {
    onInstalled: fakeEvent(),
    onStartup: fakeEvent(),
    onMessage: fakeEvent(),
    onAdded: fakeEvent(),
    onRemoved: fakeEvent(),
    storageChanged: fakeEvent(),
    // T010：SW 入口頂層註冊 tabs.onRemoved（關分頁＝放棄手動錄製）
    tabRemoved: fakeEvent(),
    // T011：SW 入口頂層註冊 tabs.onUpdated（整頁跳轉的備援訊號）
    tabUpdated: fakeEvent(),
  };
  vi.stubGlobal('chrome', {
    runtime: {
      id: 'bugpack',
      onInstalled: events.onInstalled,
      onStartup: events.onStartup,
      onMessage: events.onMessage,
      getURL: (path: string) => `chrome-extension://bugpack/${path}`,
    },
    tabs: {
      onRemoved: events.tabRemoved,
      onUpdated: events.tabUpdated,
      create: (props: { url?: string }) => {
        tabsCreate(props);
        return tabsCreateImpl(props);
      },
      ...extras.tabs,
    },
    permissions: { onAdded: events.onAdded, onRemoved: events.onRemoved },
    storage: { onChanged: events.storageChanged, session: extras.session },
  });
  return events;
}

async function loadIndex() {
  vi.resetModules();
  await import('../src/background/index.ts');
}

const withDomains = (enabled: boolean) => ({
  ...DEFAULT_SETTINGS,
  dashcamDomains: DEFAULT_SETTINGS.dashcamDomains.map((d) => ({ ...d, enabled })),
});

beforeEach(() => {
  vi.unstubAllGlobals();
  reconcile.mockClear();
  reconcileImpl = async () => {};
});

describe('SW 入口的對帳觸發', () => {
  it('載入時就同步註冊 permissions 與 storage 監聽', async () => {
    const events = installFakeChrome();
    await loadIndex();
    expect(events.onAdded.addListener).toHaveBeenCalledTimes(1);
    expect(events.onRemoved.addListener).toHaveBeenCalledTimes(1);
    expect(events.storageChanged.addListener).toHaveBeenCalledTimes(1);
    expect(reconcile).not.toHaveBeenCalled();
  });

  it('permissions.onAdded、onRemoved 各觸發一次 reconcile()', async () => {
    const events = installFakeChrome();
    await loadIndex();
    events.onAdded.fire({ origins: ['https://staging.example.com/*'] });
    expect(reconcile).toHaveBeenCalledTimes(1);
    events.onRemoved.fire({ origins: ['https://staging.example.com/*'] });
    expect(reconcile).toHaveBeenCalledTimes(2);
  });

  it('reconcile() 失敗（例如讀設定失敗）時被接住，不產生 unhandled rejection', async () => {
    const events = installFakeChrome();
    await loadIndex();
    // 每次回傳一個會 reject 的 promise，並記錄呼叫端有沒有掛上錯誤處理（.catch 內部會呼叫 then(_, onRejected)）
    const handled: boolean[] = [];
    reconcileImpl = () => {
      const index = handled.push(false) - 1;
      const promise = Promise.reject(new Error('storage busy'));
      const originalThen = promise.then.bind(promise);
      promise.then = ((onFulfilled?: unknown, onRejected?: unknown) => {
        if (typeof onRejected === 'function') handled[index] = true;
        return originalThen(onFulfilled as never, onRejected as never);
      }) as typeof promise.then;
      // 測試本身先吞掉，避免沒接住時污染其他案例；判斷以 handled 為準
      originalThen(undefined, () => {});
      return promise;
    };
    events.onAdded.fire({});
    events.onRemoved.fire({});
    events.storageChanged.fire({ settings: { newValue: DEFAULT_SETTINGS } }, 'local');
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(reconcile).toHaveBeenCalledTimes(3);
    expect(handled).toEqual([true, true, true]);
    reconcileImpl = async () => {};
  });

  it('dashcamDomains 有變才觸發 reconcile()；其他設定變更或別的區、別的鍵不觸發', async () => {
    const events = installFakeChrome();
    await loadIndex();

    // 只改 redactPii：網域清單沒變
    events.storageChanged.fire(
      {
        settings: {
          oldValue: DEFAULT_SETTINGS,
          newValue: { ...DEFAULT_SETTINGS, redactPii: false },
        },
      },
      'local',
    );
    // 別的區、別的鍵
    events.storageChanged.fire(
      { settings: { oldValue: withDomains(true), newValue: withDomains(false) } },
      'sync',
    );
    events.storageChanged.fire({ ui: { newValue: { recBarCorner: 'tl' } } }, 'local');
    expect(reconcile).not.toHaveBeenCalled();

    // 停用全部網域
    events.storageChanged.fire(
      { settings: { oldValue: withDomains(true), newValue: withDomains(false) } },
      'local',
    );
    expect(reconcile).toHaveBeenCalledTimes(1);

    // 第一次寫入設定（沒有舊值）也要對帳
    events.storageChanged.fire({ settings: { newValue: DEFAULT_SETTINGS } }, 'local');
    expect(reconcile).toHaveBeenCalledTimes(2);
  });
});

describe('getShortcuts 訊息（T026）', () => {
  it('自己的 content script 查詢：非同步回應實際快捷鍵（回傳 true 保持通道）', async () => {
    const events = installFakeChrome();
    await loadIndex();
    const sendResponse = vi.fn();
    const [listener] = events.onMessage.listeners;
    const kept = listener?.({ type: 'getShortcuts' }, { id: 'bugpack' }, sendResponse);
    expect(kept).toBe(true);
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(sendResponse).toHaveBeenCalledWith({ type: 'shortcuts', manualRec: 'Ctrl+Shift+E' });
  });

  it('別的擴充功能送來的查詢不回應', async () => {
    const events = installFakeChrome();
    await loadIndex();
    const sendResponse = vi.fn();
    const [listener] = events.onMessage.listeners;
    const kept = listener?.({ type: 'getShortcuts' }, { id: 'someone-else' }, sendResponse);
    expect(kept).toBeUndefined();
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(sendResponse).not.toHaveBeenCalled();
  });
});

describe('安裝時開歡迎頁（T015）', () => {
  it("reason 'install'：開一次歡迎頁，且照舊對帳與補注入", async () => {
    const events = installFakeChrome();
    await loadIndex();
    events.onInstalled.fire({ reason: 'install' });
    expect(tabsCreate).toHaveBeenCalledTimes(1);
    expect(tabsCreate).toHaveBeenCalledWith({
      url: 'chrome-extension://bugpack/src/welcome/index.html',
    });
    expect(reconcile).toHaveBeenCalledTimes(1);
  });

  it.each(['update', 'chrome_update', 'shared_module_update'])(
    "reason '%s'：不開歡迎頁，但照舊對帳",
    async (reason) => {
      const events = installFakeChrome();
      await loadIndex();
      events.onInstalled.fire({ reason, previousVersion: '0.9.0' });
      expect(tabsCreate).not.toHaveBeenCalled();
      expect(reconcile).toHaveBeenCalledTimes(1);
    },
  );

  it('tabs.create 失敗時被接住，不產生 unhandled rejection', async () => {
    const events = installFakeChrome();
    await loadIndex();
    const rejected = Promise.reject(new Error('no window'));
    let handled = false;
    const originalThen = rejected.then.bind(rejected);
    rejected.then = ((onFulfilled?: unknown, onRejected?: unknown) => {
      if (typeof onRejected === 'function') handled = true;
      return originalThen(onFulfilled as never, onRejected as never);
    }) as typeof rejected.then;
    originalThen(undefined, () => {});
    tabsCreateImpl = () => rejected;
    events.onInstalled.fire({ reason: 'install' });
    expect(tabsCreate).toHaveBeenCalledTimes(1);
    expect(handled).toBe(true);
  });
});

describe('SW 啟動時清理（T084）', () => {
  const TTL_MS = 30 * 60_000;

  function fakeSession(entries: Record<string, unknown>) {
    const data = new Map(Object.entries(entries));
    const get = vi.fn(async (key: string | null) =>
      key === null
        ? Object.fromEntries(data)
        : data.has(key)
          ? { [key]: data.get(key) }
          : ({} as Record<string, unknown>),
    );
    const session = {
      get,
      set: async (items: Record<string, unknown>) => {
        for (const [key, value] of Object.entries(items)) data.set(key, value);
      },
      remove: async (key: string) => void data.delete(key),
      setAccessLevel: async () => {},
    };
    return { data, get, session };
  }

  // fallback 不牽涉徽章，剛好只看儲存
  const pack = (packId: string, ageMs: number) => ({
    packId,
    tabId: 7,
    kind: 'fallback',
    createdAt: Date.now() - ageMs,
    events: [],
    meta: { url: 'http://localhost/', startedAt: 0, endedAt: 0, dropped: { quota: 0, expired: 0 } },
  });
  const shot = (packId: string) => ({
    packId,
    createdAt: Date.now(),
    status: 'failed',
    kind: 'capture',
  });

  it('過期打包（連同截圖）與孤兒 shot: 都清掉，沒過期的留著', async () => {
    const { data, session } = fakeSession({
      'pending:old': pack('old', TTL_MS + 1_000),
      'shot:old': shot('old'),
      'pending:fresh': pack('fresh', 1_000),
      'shot:fresh': shot('fresh'),
      'shot:orphan': shot('orphan'),
    });
    installFakeChrome({ session });
    await loadIndex();
    await vi.waitFor(() => expect([...data.keys()]).toEqual(['pending:fresh', 'shot:fresh']));
  });

  it('清過期打包失敗時被吞掉，孤兒截圖照樣清', async () => {
    const { data, get, session } = fakeSession({ 'shot:orphan': shot('orphan') });
    get.mockRejectedValueOnce(new Error('storage busy'));
    installFakeChrome({ session });
    await loadIndex();
    await vi.waitFor(() => expect(data.size).toBe(0));
  });
});

describe('requestShot 訊息（T084）', () => {
  it('同分頁的佇列工作未結束時仍會得到回覆', { timeout: 5_000 }, async () => {
    const dataUrl = 'data:image/jpeg;base64,AAAA';
    const events = installFakeChrome({
      tabs: {
        get: async () => ({ active: true, windowId: 1, url: 'http://localhost/' }),
        captureVisibleTab: async () => dataUrl,
        onActivated: fakeEvent(),
      },
    });
    await loadIndex();
    // loadIndex 會重置模組，要在之後載入才是 SW 入口用的同一個佇列
    const { enqueueForTab } = await import('../src/background/tabSerial.ts');
    let release: () => void = () => {};
    const busy = enqueueForTab(7, () => new Promise<void>((resolve) => (release = resolve)));

    const sendResponse = vi.fn();
    const sender = { id: 'bugpack', frameId: 0, tab: { id: 7 } };
    const kept = events.onMessage.listeners.map((listener) =>
      listener({ type: 'requestShot' }, sender, sendResponse),
    );
    expect(kept.filter((value) => (value as unknown) === true)).toHaveLength(1);
    await vi.waitFor(() => expect(sendResponse).toHaveBeenCalledWith({ status: 'ok', dataUrl }));
    expect(sendResponse).toHaveBeenCalledTimes(1);
    release();
    await busy;
  });
});
