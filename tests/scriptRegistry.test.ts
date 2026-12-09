// scriptRegistry（假 chrome.scripting）：序列化鎖、清單空只 unregister、Duplicate script ID 改走 update、補注入
import { beforeEach, describe, expect, it, vi } from 'vitest';

interface FakeScript {
  id: string;
  matches?: string[];
  world?: string;
  js?: string[];
  runAt?: string;
  allFrames?: boolean;
  persistAcrossSessions?: boolean;
}

interface FakeOptions {
  /** permissions.contains 的結果 */
  granted?: (pattern: string) => boolean;
  /** 一開始就已註冊的腳本 id */
  registered?: string[];
  /** getRegisteredContentScripts 看不到已註冊的腳本（模擬查詢後才被註冊的競態） */
  hideRegistered?: boolean;
  tabs?: { id?: number; url: string; discarded?: boolean }[];
}

/** 讓出數個 macrotask，放大「沒上鎖就會交錯」的機會 */
function delay(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, 5));
}

function installFakeChrome(options: FakeOptions = {}) {
  const calls: string[] = [];
  const store = new Map<string, FakeScript>((options.registered ?? []).map((id) => [id, { id }]));
  const granted = options.granted ?? (() => true);

  const scripting = {
    getRegisteredContentScripts: vi.fn(async (filter?: { ids?: string[] }) => {
      calls.push('get');
      await delay();
      if (options.hideRegistered) return [];
      return [...store.values()].filter((s) => !filter?.ids || filter.ids.includes(s.id));
    }),
    registerContentScripts: vi.fn(async (scripts: FakeScript[]) => {
      calls.push('register');
      await delay();
      for (const script of scripts) {
        if (store.has(script.id)) throw new Error(`Duplicate script ID '${script.id}'`);
      }
      for (const script of scripts) store.set(script.id, script);
    }),
    updateContentScripts: vi.fn(async (scripts: FakeScript[]) => {
      calls.push('update');
      await delay();
      for (const script of scripts) {
        if (!store.has(script.id)) throw new Error(`Nonexistent script ID '${script.id}'`);
        store.set(script.id, script);
      }
    }),
    unregisterContentScripts: vi.fn(async (filter: { ids: string[] }) => {
      calls.push('unregister');
      await delay();
      for (const id of filter.ids) store.delete(id);
    }),
    executeScript: vi.fn(async (injection: { target: { tabId: number }; files: string[] }) => {
      calls.push(`exec:${injection.target.tabId}:${injection.files.join(',')}`);
      return [];
    }),
  };
  const tabs = {
    query: vi.fn(async () => options.tabs ?? []),
    sendMessage: vi.fn(async (tabId: number, message: { type: string }) => {
      calls.push(`send:${tabId}:${message.type}`);
    }),
  };
  const permissions = {
    contains: vi.fn(async (query: { origins: string[] }) => query.origins.every(granted)),
  };
  vi.stubGlobal('chrome', { scripting, tabs, permissions });
  return { calls, store, scripting, tabs, permissions };
}

/** 每個案例重新載入模組，鎖（Promise 鏈）才不會互相影響 */
async function loadRegistry() {
  vi.resetModules();
  return import('../src/background/scriptRegistry.ts');
}

const LOCAL_MATCHES = ['*://localhost/*', '*://127.0.0.1/*', '*://[::1]/*'];

beforeEach(() => {
  vi.unstubAllGlobals();
});

describe('reconcile', () => {
  it('第一次：註冊 MAIN 與 ISOLATED 兩支腳本，參數符合 architecture 第 6 節', async () => {
    const fake = installFakeChrome();
    const { reconcile } = await loadRegistry();
    await reconcile();

    expect(fake.calls).toEqual(['get', 'register']);
    expect(fake.store.get('bugpack-main')).toEqual({
      id: 'bugpack-main',
      js: ['main-world.js'],
      matches: LOCAL_MATCHES,
      world: 'MAIN',
      runAt: 'document_start',
      allFrames: false,
      persistAcrossSessions: true,
    });
    expect(fake.store.get('bugpack-isolated')).toEqual({
      id: 'bugpack-isolated',
      js: ['isolated-world.js'],
      matches: LOCAL_MATCHES,
      world: 'ISOLATED',
      runAt: 'document_start',
      allFrames: false,
      persistAcrossSessions: true,
    });
  });

  it('同時呼叫 3 次：register 系列 API 的呼叫不交錯（一次 reconcile 跑完才輪到下一次）', async () => {
    const fake = installFakeChrome();
    const { reconcile } = await loadRegistry();
    await Promise.all([reconcile(), reconcile(), reconcile()]);

    // 沒上鎖會變成 get、get、get、register、register、register（後兩次還會撞 Duplicate）
    expect(fake.calls).toEqual(['get', 'register', 'get', 'update', 'get', 'update']);
    expect(fake.scripting.registerContentScripts).toHaveBeenCalledTimes(1);
  });

  it('前一次 reconcile 失敗不會卡住後面排隊的', async () => {
    const fake = installFakeChrome();
    fake.scripting.getRegisteredContentScripts.mockRejectedValueOnce(new Error('boom'));
    const { reconcile } = await loadRegistry();
    const first = reconcile();
    const second = reconcile();
    await expect(first).rejects.toThrow('boom');
    await expect(second).resolves.toBeUndefined();
    expect(fake.store.size).toBe(2);
  });

  it('只納入已啟用且 permissions.contains 為真的網域', async () => {
    const fake = installFakeChrome({ granted: (pattern) => pattern !== '*://[::1]/*' });
    const { reconcile } = await loadRegistry();
    await reconcile();
    expect(fake.store.get('bugpack-main')?.matches).toEqual(['*://localhost/*', '*://127.0.0.1/*']);
  });

  it('期望清單空時只呼叫 unregister，不呼叫 register／update', async () => {
    const fake = installFakeChrome({
      granted: () => false,
      registered: ['bugpack-main', 'bugpack-isolated'],
    });
    const { reconcile } = await loadRegistry();
    await reconcile();

    expect(fake.scripting.unregisterContentScripts).toHaveBeenCalledTimes(1);
    expect(fake.scripting.unregisterContentScripts).toHaveBeenCalledWith({
      ids: ['bugpack-main', 'bugpack-isolated'],
    });
    expect(fake.scripting.registerContentScripts).not.toHaveBeenCalled();
    expect(fake.scripting.updateContentScripts).not.toHaveBeenCalled();
    expect(fake.store.size).toBe(0);
  });

  it('期望清單空且本來就沒註冊：什麼都不動', async () => {
    const fake = installFakeChrome({ granted: () => false });
    const { reconcile } = await loadRegistry();
    await reconcile();
    expect(fake.calls).toEqual(['get']);
  });

  it('已存在就 update，不 register', async () => {
    const fake = installFakeChrome({ registered: ['bugpack-main', 'bugpack-isolated'] });
    const { reconcile } = await loadRegistry();
    await reconcile();
    expect(fake.calls).toEqual(['get', 'update']);
    expect(fake.store.get('bugpack-main')?.matches).toEqual(LOCAL_MATCHES);
  });

  it('只有一支已存在：存在的 update、缺的 register', async () => {
    const fake = installFakeChrome({ registered: ['bugpack-main'] });
    const { reconcile } = await loadRegistry();
    await reconcile();
    expect(fake.calls).toEqual(['get', 'update', 'register']);
    expect(fake.scripting.updateContentScripts.mock.calls[0]?.[0].map((s) => s.id)).toEqual([
      'bugpack-main',
    ]);
    expect(fake.scripting.registerContentScripts.mock.calls[0]?.[0].map((s) => s.id)).toEqual([
      'bugpack-isolated',
    ]);
  });

  it('register 拋 Duplicate script ID 時改呼叫 update 並成功', async () => {
    const fake = installFakeChrome({
      registered: ['bugpack-main', 'bugpack-isolated'],
      hideRegistered: true,
    });
    const { reconcile } = await loadRegistry();
    await expect(reconcile()).resolves.toBeUndefined();

    // T008：Duplicate 後會重新查詢一次（多一個 get）；查不到時退回整批 update
    expect(fake.calls).toEqual(['get', 'register', 'get', 'update']);
    expect(fake.store.get('bugpack-isolated')?.matches).toEqual(LOCAL_MATCHES);
  });

  it('register 拋其他錯誤時原樣拋出，不改走 update', async () => {
    const fake = installFakeChrome();
    fake.scripting.registerContentScripts.mockRejectedValueOnce(new Error('Invalid match pattern'));
    const { reconcile } = await loadRegistry();
    await expect(reconcile()).rejects.toThrow('Invalid match pattern');
    expect(fake.scripting.updateContentScripts).not.toHaveBeenCalled();
  });
});

describe('reinjectOpenTabs', () => {
  it('對符合網域的分頁依序注入 MAIN、ISOLATED，再送 lateInjection；略過被捨棄與沒有 id 的分頁', async () => {
    const fake = installFakeChrome({
      tabs: [
        { id: 7, url: 'http://localhost:3000/' },
        { id: 8, url: 'http://localhost:3000/x', discarded: true },
        { url: 'http://localhost:3000/y' },
      ],
    });
    const { reinjectOpenTabs } = await loadRegistry();
    await reinjectOpenTabs();

    // 三個 pattern 都查到同一個分頁，也只注入一次
    expect(fake.calls).toEqual([
      'exec:7:main-world.js',
      'exec:7:isolated-world.js',
      'send:7:lateInjection',
    ]);
    expect(
      fake.scripting.executeScript.mock.calls.map((c) => (c[0] as { world?: string }).world),
    ).toEqual(['MAIN', 'ISOLATED']);
  });

  it('某個分頁注入失敗不影響其他分頁', async () => {
    const fake = installFakeChrome({
      tabs: [
        { id: 1, url: 'http://localhost/' },
        { id: 2, url: 'http://localhost/' },
      ],
    });
    fake.scripting.executeScript.mockRejectedValueOnce(new Error('Frame with ID 0 was removed'));
    const { reinjectOpenTabs } = await loadRegistry();
    await reinjectOpenTabs();
    expect(fake.calls).toEqual([
      'exec:2:main-world.js',
      'exec:2:isolated-world.js',
      'send:2:lateInjection',
    ]);
  });

  it('沒有任何網域有權限時不查分頁、不注入', async () => {
    const fake = installFakeChrome({
      granted: () => false,
      tabs: [{ id: 1, url: 'http://localhost/' }],
    });
    const { reinjectOpenTabs } = await loadRegistry();
    await reinjectOpenTabs();
    expect(fake.tabs.query).not.toHaveBeenCalled();
    expect(fake.scripting.executeScript).not.toHaveBeenCalled();
  });

  it('與 reconcile 共用同一把鎖：排在 reconcile 之後才開始', async () => {
    const fake = installFakeChrome({ tabs: [{ id: 3, url: 'http://localhost/' }] });
    const { reconcile, reinjectOpenTabs, whenIdle } = await loadRegistry();
    void reconcile();
    void reinjectOpenTabs();
    await whenIdle();
    expect(fake.calls).toEqual([
      'get',
      'register',
      'exec:3:main-world.js',
      'exec:3:isolated-world.js',
      'send:3:lateInjection',
    ]);
  });
});

// ── T008 追加：改讀使用者設定 ──

/** 在既有的假 chrome 上補一個假 storage.local，settings 用指定值 */
function addFakeSettings(settings: unknown) {
  const current = globalThis.chrome as unknown as Record<string, unknown>;
  vi.stubGlobal('chrome', {
    ...current,
    storage: {
      local: { get: vi.fn(async (key: string) => (key === 'settings' ? { settings } : {})) },
    },
  });
}

describe('Duplicate script ID 容錯（T008）', () => {
  it('只有 bugpack-main 已註冊、register 拋 Duplicate：main 走 update、isolated 走 register，沒有 Nonexistent', async () => {
    const fake = installFakeChrome({ registered: ['bugpack-main'] });
    // 第一次查詢看不到 main（查詢之後才被註冊的競態），之後的查詢照實回報
    fake.scripting.getRegisteredContentScripts.mockImplementationOnce(async () => {
      fake.calls.push('get');
      return [];
    });
    const { reconcile } = await loadRegistry();
    await expect(reconcile()).resolves.toBeUndefined();

    expect(fake.calls).toEqual(['get', 'register', 'get', 'update', 'register']);
    expect(fake.scripting.updateContentScripts.mock.calls.map((c) => c[0].map((s) => s.id))).toEqual([
      ['bugpack-main'],
    ]);
    expect(fake.scripting.registerContentScripts.mock.calls.map((c) => c[0].map((s) => s.id))).toEqual([
      ['bugpack-main', 'bugpack-isolated'],
      ['bugpack-isolated'],
    ]);
    // 每一次 update／register 都沒有拋錯（特別是 Nonexistent）
    for (const result of [
      ...fake.scripting.updateContentScripts.mock.results,
      ...fake.scripting.registerContentScripts.mock.results.slice(1),
    ]) {
      await expect(result.value).resolves.toBeUndefined();
    }
    expect(fake.store.get('bugpack-main')?.matches).toEqual(LOCAL_MATCHES);
    expect(fake.store.get('bugpack-isolated')?.world).toBe('ISOLATED');
  });
});

describe('reconcile 讀使用者設定（T008）', () => {
  it('設定中停用全部網域後 reconcile() 只呼叫 unregister', async () => {
    const fake = installFakeChrome({ registered: ['bugpack-main', 'bugpack-isolated'] });
    addFakeSettings({
      dashcamDomains: [
        { pattern: '*://localhost/*', enabled: false, builtin: true },
        { pattern: '*://127.0.0.1/*', enabled: false, builtin: true },
        { pattern: '*://[::1]/*', enabled: false, builtin: true },
        { pattern: 'https://staging.example.com/*', enabled: false, builtin: false },
      ],
    });
    const { reconcile } = await loadRegistry();
    await reconcile();

    expect(fake.calls).toEqual(['get', 'unregister']);
    expect(fake.permissions.contains).not.toHaveBeenCalled();
    expect(fake.scripting.registerContentScripts).not.toHaveBeenCalled();
    expect(fake.scripting.updateContentScripts).not.toHaveBeenCalled();
    expect(fake.store.size).toBe(0);
  });

  it('讀設定失敗時這輪 reconcile 失敗，不拿預設值對帳（不註冊、不取消註冊）', async () => {
    const fake = installFakeChrome({ registered: ['bugpack-main', 'bugpack-isolated'] });
    const current = globalThis.chrome as unknown as Record<string, unknown>;
    vi.stubGlobal('chrome', {
      ...current,
      storage: { local: { get: vi.fn(async () => Promise.reject(new Error('storage busy'))) } },
    });
    const { reconcile } = await loadRegistry();
    await expect(reconcile()).rejects.toThrow('storage busy');
    expect(fake.calls).toEqual([]);
    expect(fake.store.size).toBe(2);
  });

  it('使用者新增的網域（已授權）會納入 matches，停用的內建列不納入', async () => {
    const fake = installFakeChrome();
    addFakeSettings({
      dashcamDomains: [
        { pattern: '*://localhost/*', enabled: false, builtin: true },
        { pattern: '*://127.0.0.1/*', enabled: true, builtin: true },
        { pattern: '*://[::1]/*', enabled: false, builtin: true },
        { pattern: 'https://staging.example.com/*', enabled: true, builtin: false },
      ],
    });
    const { reconcile } = await loadRegistry();
    await reconcile();
    expect(fake.store.get('bugpack-main')?.matches).toEqual([
      '*://127.0.0.1/*',
      'https://staging.example.com/*',
    ]);
  });
});
