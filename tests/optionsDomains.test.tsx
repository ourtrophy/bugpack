// 設定頁「Dashcam 網域」區塊（T013）：E1／E2／E3、新增、移除、停用、?domain= 預填
// 假的 chrome.permissions／chrome.storage（記憶體）＋ i18n shim（en）
import { render } from 'preact';
import { act } from 'preact/test-utils';
import { afterEach, beforeEach, describe, expect, it, vi, type Mock } from 'vitest';
import {
  DomainSection,
  SAVED_FADE_MS,
  SAVED_VISIBLE_MS,
} from '../src/options/DomainSection.tsx';
import { optionsHtmlLang, readDomainParam } from '../src/options/main.tsx';
import { setShimLocale, shimGetMessage } from '../src/dev/i18nShim.ts';
import { DEFAULT_SETTINGS, type DashcamDomain, type UserSettings } from '../src/types/index.ts';

type Listener = (...args: unknown[]) => void;

function listenerHub() {
  const listeners = new Set<Listener>();
  return {
    addListener: (fn: Listener) => listeners.add(fn),
    removeListener: (fn: Listener) => listeners.delete(fn),
    fire: (...args: unknown[]) => listeners.forEach((fn) => fn(...args)),
    size: () => listeners.size,
  };
}

interface FakeChrome {
  store: Record<string, unknown>;
  /** 目前已授權的 origins pattern */
  granted: Set<string>;
  request: Mock<(arg: { origins: string[] }) => Promise<boolean>>;
  contains: Mock<(arg: { origins: string[] }) => Promise<boolean>>;
  remove: Mock<(arg: { origins: string[] }) => Promise<boolean>>;
  onAdded: ReturnType<typeof listenerHub>;
  onRemoved: ReturnType<typeof listenerHub>;
}

let fake: FakeChrome;
let container: HTMLElement;
let previousChrome: unknown;

function installFakeChrome(initialSettings?: Partial<UserSettings>): FakeChrome {
  const store: Record<string, unknown> = {};
  if (initialSettings) store.settings = { ...DEFAULT_SETTINGS, ...initialSettings };
  const onChanged = listenerHub();
  const onAdded = listenerHub();
  const onRemoved = listenerHub();
  const granted = new Set<string>();
  const f: FakeChrome = {
    store,
    granted,
    request: vi.fn(async ({ origins }: { origins: string[] }) => {
      origins.forEach((o) => granted.add(o));
      return true;
    }),
    contains: vi.fn(async ({ origins }: { origins: string[] }) =>
      origins.every((o) => granted.has(o)),
    ),
    remove: vi.fn(async ({ origins }: { origins: string[] }) => {
      origins.forEach((o) => granted.delete(o));
      return true;
    }),
    onAdded,
    onRemoved,
  };
  (globalThis as { chrome?: unknown }).chrome = {
    i18n: { getMessage: shimGetMessage },
    storage: {
      local: {
        get: async (key: string) => (key in store ? { [key]: store[key] } : {}),
        set: async (items: Record<string, unknown>) => {
          const changes: Record<string, { oldValue?: unknown; newValue?: unknown }> = {};
          for (const [key, value] of Object.entries(items)) {
            changes[key] = { oldValue: store[key], newValue: value };
            store[key] = value;
          }
          onChanged.fire(changes, 'local');
        },
      },
      onChanged,
    },
    permissions: {
      request: (arg: { origins: string[] }) => f.request(arg),
      contains: (arg: { origins: string[] }) => f.contains(arg),
      remove: (arg: { origins: string[] }) => f.remove(arg),
      onAdded,
      onRemoved,
    },
  };
  return f;
}

/** 讓 promise 鏈跑完（只用 microtask，不受假計時器影響） */
async function settle(): Promise<void> {
  await act(async () => {
    for (let i = 0; i < 30; i += 1) await Promise.resolve();
  });
}

async function mount(initialDomain: string | null = null): Promise<void> {
  act(() => render(<DomainSection initialDomain={initialDomain} />, container));
  await settle();
}

function q<T extends HTMLElement = HTMLElement>(testId: string): T | null {
  return container.querySelector<T>(`[data-testid="${testId}"]`);
}

function rows(): HTMLElement[] {
  return [...container.querySelectorAll<HTMLElement>('[data-testid="options-domain-row"]')];
}

function row(pattern: string): HTMLElement | undefined {
  return rows().find((r) => r.dataset.pattern === pattern);
}

function input(): HTMLInputElement {
  const el = q<HTMLInputElement>('options-domain-input');
  if (!el) throw new Error('找不到輸入框');
  return el;
}

function addButton(): HTMLButtonElement {
  const el = q<HTMLButtonElement>('options-domain-add');
  if (!el) throw new Error('找不到加入按鈕');
  return el;
}

async function typeDomain(value: string): Promise<void> {
  act(() => {
    input().value = value;
    input().dispatchEvent(new Event('input', { bubbles: true }));
  });
  await settle();
}

async function clickAdd(): Promise<void> {
  act(() => addButton().click());
  await settle();
}

function storedDomains(): DashcamDomain[] {
  return (fake.store.settings as UserSettings | undefined)?.dashcamDomains ?? [];
}

const CUSTOM: DashcamDomain = {
  pattern: 'https://uat.client.com/*',
  enabled: true,
  builtin: false,
};

beforeEach(() => {
  previousChrome = (globalThis as { chrome?: unknown }).chrome;
  setShimLocale('en');
  container = document.createElement('div');
  document.body.append(container);
});

afterEach(() => {
  act(() => render(null, container));
  container.remove();
  (globalThis as { chrome?: unknown }).chrome = previousChrome;
  vi.useRealTimers();
});

describe('預設狀態', () => {
  it('三列內建網域皆有開關、沒有移除按鈕，並顯示空狀態', async () => {
    fake = installFakeChrome();
    await mount();
    expect(rows().map((r) => r.dataset.pattern)).toEqual([
      '*://localhost/*',
      '*://127.0.0.1/*',
      '*://[::1]/*',
    ]);
    for (const r of rows()) {
      expect(r.dataset.builtin).toBe('true');
      expect(r.querySelector('[data-testid="options-domain-remove"]')).toBeNull();
      expect(r.querySelector('[role="switch"]')?.getAttribute('aria-checked')).toBe('true');
      expect(r.textContent).toContain('(Default)');
    }
    expect(q('options-domain-empty')?.textContent).toContain('test sites');
    // 空輸入：按鈕停用但不顯示錯誤
    expect(addButton().disabled).toBe(true);
    expect(q('options-domain-e1')).toBeNull();
  });
});

describe('E1 輸入過寬或不合法', () => {
  it('輸入 *.com → 按鈕停用並顯示過寬原因，不顯示「將會授權」', async () => {
    fake = installFakeChrome();
    await mount();
    await typeDomain('*.com');
    expect(addButton().disabled).toBe(true);
    const e1 = q('options-domain-e1');
    expect(e1?.dataset.reason).toBe('tooBroad');
    expect(e1?.textContent).toContain('Too broad');
    expect(input().getAttribute('aria-describedby')).toBe(e1?.id);
    expect(q('options-will-grant')?.textContent).toBe('');
  });

  it('輸入不合法字串 → 顯示 invalid 原因', async () => {
    fake = installFakeChrome();
    await mount();
    await typeDomain('ftp://x.example.com');
    expect(addButton().disabled).toBe(true);
    expect(q('options-domain-e1')?.dataset.reason).toBe('invalid');
  });

  it('合法輸入 → 按鈕可按，即時顯示將會授權的 pattern；勾 http 多一個', async () => {
    fake = installFakeChrome();
    await mount();
    await typeDomain('staging.example.com');
    expect(addButton().disabled).toBe(false);
    expect(q('options-will-grant')?.textContent).toContain('https://staging.example.com/*');
    act(() => q<HTMLInputElement>('options-include-http')?.click());
    await settle();
    const codes = [...(q('options-will-grant')?.querySelectorAll('code') ?? [])].map(
      (c) => c.textContent,
    );
    expect(codes).toEqual(['https://staging.example.com/*', 'http://staging.example.com/*']);
  });
});

describe('加入並授權', () => {
  it('request 回 false → 清單筆數不變、輸入框保留、出現 E2', async () => {
    fake = installFakeChrome();
    fake.request.mockResolvedValue(false);
    await mount();
    await typeDomain('staging.example.com');
    const before = rows().length;
    await clickAdd();
    expect(fake.request).toHaveBeenCalledWith({ origins: ['https://staging.example.com/*'] });
    expect(rows().length).toBe(before);
    expect(storedDomains().some((d) => d.pattern.includes('staging'))).toBe(false);
    expect(input().value).toBe('staging.example.com');
    const e2 = q('options-domain-e2');
    expect(e2?.textContent).toContain("Chrome didn't grant permission");
    expect(e2?.textContent).toContain('staging.example.com');
    expect(q('options-domain-added')).toBeNull();
  });

  it('request 回 true → 清單多一筆並寫進設定、提示重新整理、顯示已儲存', async () => {
    fake = installFakeChrome();
    await mount();
    await typeDomain('staging.example.com');
    const before = rows().length;
    await clickAdd();
    expect(rows().length).toBe(before + 1);
    const added = row('https://staging.example.com/*');
    expect(added?.dataset.builtin).toBe('false');
    expect(
      added?.querySelector('[data-testid="options-domain-status"]')?.getAttribute('data-status'),
    ).toBe('enabled');
    expect(added?.querySelector('[data-testid="options-domain-remove"]')).not.toBeNull();
    expect(storedDomains()).toContainEqual({
      pattern: 'https://staging.example.com/*',
      enabled: true,
      builtin: false,
    });
    expect(q('options-domain-added')?.textContent).toContain('Reload');
    expect(q('options-domain-e2')).toBeNull();
    expect(q('options-domain-empty')).toBeNull();
    expect(q('options-saved')?.dataset.visible).toBe('true');
  });

  it('按下加入的同步返回當下（await 之前）就已呼叫 permissions.request（手勢內）', async () => {
    fake = installFakeChrome();
    await mount();
    await typeDomain('staging.example.com');
    let calledSync = false;
    act(() => {
      addButton().click();
      calledSync = fake.request.mock.calls.length === 1;
    });
    expect(calledSync).toBe(true);
    await settle();
  });

  it('輸入法選字中按 Enter（isComposing）不送出；一般 Enter 才送出', async () => {
    fake = installFakeChrome();
    await mount();
    await typeDomain('staging.example.com');
    act(() => {
      input().dispatchEvent(
        new KeyboardEvent('keydown', { key: 'Enter', isComposing: true, bubbles: true }),
      );
    });
    await settle();
    expect(fake.request).not.toHaveBeenCalled();
    act(() => {
      input().dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
    });
    await settle();
    expect(fake.request).toHaveBeenCalledTimes(1);
  });

  it('權限已允許但寫入設定失敗 → 顯示儲存失敗，不顯示 E2（Chrome 沒給權限）', async () => {
    fake = installFakeChrome();
    await mount();
    const local = (globalThis as unknown as { chrome: typeof chrome }).chrome.storage.local;
    local.set = (async () => {
      throw new Error('quota');
    }) as typeof local.set;
    await typeDomain('staging.example.com');
    await clickAdd();
    expect(fake.request).toHaveBeenCalledTimes(1);
    expect(q('options-domain-e2')).toBeNull();
    expect(q('options-domain-save-failed')?.textContent).toContain("Couldn't save");
    expect(input().value).toBe('staging.example.com');
    expect(addButton().disabled).toBe(false);
  });

  it('已存在的 pattern 再加入不會重複', async () => {
    fake = installFakeChrome({ dashcamDomains: [...DEFAULT_SETTINGS.dashcamDomains, CUSTOM] });
    fake.granted.add(CUSTOM.pattern);
    await mount();
    await typeDomain('uat.client.com');
    await clickAdd();
    expect(storedDomains().filter((d) => d.pattern === CUSTOM.pattern)).toHaveLength(1);
    expect(rows().filter((r) => r.dataset.pattern === CUSTOM.pattern)).toHaveLength(1);
  });
});

describe('E3 權限已失效與對帳', () => {
  it('contains 回 false 的自訂列顯示「權限已失效」與「重新授權」；回 true 的沒有', async () => {
    const other: DashcamDomain = {
      pattern: 'https://ok.client.com/*',
      enabled: true,
      builtin: false,
    };
    fake = installFakeChrome({
      dashcamDomains: [...DEFAULT_SETTINGS.dashcamDomains, CUSTOM, other],
    });
    fake.granted.add(other.pattern);
    await mount();
    const revoked = row(CUSTOM.pattern);
    expect(
      revoked?.querySelector('[data-testid="options-domain-status"]')?.getAttribute('data-status'),
    ).toBe('revoked');
    expect(revoked?.querySelector('[data-testid="options-domain-regrant"]')).not.toBeNull();
    expect(revoked?.querySelector('[data-testid="options-domain-remove"]')).not.toBeNull();
    const ok = row(other.pattern);
    expect(ok?.querySelector('[data-testid="options-domain-regrant"]')).toBeNull();
    // 內建列不呼叫 contains
    expect(fake.contains).not.toHaveBeenCalledWith({ origins: ['*://localhost/*'] });
  });

  it('按「重新授權」→ 請求該 pattern，授權後狀態變回已啟用', async () => {
    fake = installFakeChrome({ dashcamDomains: [...DEFAULT_SETTINGS.dashcamDomains, CUSTOM] });
    await mount();
    act(() =>
      row(CUSTOM.pattern)
        ?.querySelector<HTMLButtonElement>('[data-testid="options-domain-regrant"]')
        ?.click(),
    );
    await settle();
    expect(fake.request).toHaveBeenCalledWith({ origins: [CUSTOM.pattern] });
    expect(row(CUSTOM.pattern)?.querySelector('[data-testid="options-domain-regrant"]')).toBeNull();
  });

  it('重新授權被拒 → 顯示 E2；處理中該列按鈕停用、連點只請求一次', async () => {
    fake = installFakeChrome({ dashcamDomains: [...DEFAULT_SETTINGS.dashcamDomains, CUSTOM] });
    let resolveRequest: (granted: boolean) => void = () => {};
    fake.request.mockImplementation(
      () => new Promise<boolean>((resolve) => (resolveRequest = resolve)),
    );
    await mount();
    const regrant = () =>
      row(CUSTOM.pattern)?.querySelector<HTMLButtonElement>(
        '[data-testid="options-domain-regrant"]',
      );
    const remove = () =>
      row(CUSTOM.pattern)?.querySelector<HTMLButtonElement>('[data-testid="options-domain-remove"]');
    act(() => {
      regrant()?.click();
      regrant()?.click();
    });
    await settle();
    expect(fake.request).toHaveBeenCalledTimes(1);
    expect(regrant()?.disabled).toBe(true);
    expect(remove()?.disabled).toBe(true);
    act(() => resolveRequest(false));
    await settle();
    const e2 = q('options-domain-e2');
    expect(e2?.textContent).toContain("Chrome didn't grant permission");
    expect(e2?.textContent).toContain('uat.client.com');
    expect(regrant()?.disabled).toBe(false);
    expect(remove()?.disabled).toBe(false);
  });

  it('permissions.onRemoved 觸發時重新對帳，該列變成權限已失效', async () => {
    fake = installFakeChrome({ dashcamDomains: [...DEFAULT_SETTINGS.dashcamDomains, CUSTOM] });
    fake.granted.add(CUSTOM.pattern);
    await mount();
    expect(row(CUSTOM.pattern)?.querySelector('[data-testid="options-domain-regrant"]')).toBeNull();
    fake.granted.delete(CUSTOM.pattern);
    act(() => fake.onRemoved.fire({ origins: [CUSTOM.pattern] }));
    await settle();
    expect(
      row(CUSTOM.pattern)?.querySelector('[data-testid="options-domain-regrant"]'),
    ).not.toBeNull();
  });

  it('設定在別處被改（onSettingsChanged）→ 清單跟著更新；卸載後移除監聽', async () => {
    fake = installFakeChrome();
    await mount();
    await act(async () => {
      await (globalThis as unknown as { chrome: typeof chrome }).chrome.storage.local.set({
        settings: {
          ...DEFAULT_SETTINGS,
          dashcamDomains: [...DEFAULT_SETTINGS.dashcamDomains, CUSTOM],
        },
      });
    });
    await settle();
    expect(row(CUSTOM.pattern)).toBeDefined();
    expect(fake.onAdded.size()).toBe(1);
    act(() => render(null, container));
    expect(fake.onAdded.size()).toBe(0);
    expect(fake.onRemoved.size()).toBe(0);
  });
});

describe('移除與停用', () => {
  it('移除自訂列：收回權限並從設定刪除', async () => {
    fake = installFakeChrome({ dashcamDomains: [...DEFAULT_SETTINGS.dashcamDomains, CUSTOM] });
    fake.granted.add(CUSTOM.pattern);
    await mount();
    act(() =>
      row(CUSTOM.pattern)
        ?.querySelector<HTMLButtonElement>('[data-testid="options-domain-remove"]')
        ?.click(),
    );
    await settle();
    expect(fake.remove).toHaveBeenCalledWith({ origins: [CUSTOM.pattern] });
    expect(row(CUSTOM.pattern)).toBeUndefined();
    expect(storedDomains().some((d) => d.pattern === CUSTOM.pattern)).toBe(false);
    expect(q('options-domain-empty')).not.toBeNull();
  });

  it('停用內建 localhost：寫進設定、狀態變已停用、顯示已儲存約 1 秒後消失', async () => {
    fake = installFakeChrome();
    await mount();
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    act(() => row('*://localhost/*')?.querySelector<HTMLButtonElement>('[role="switch"]')?.click());
    await settle();
    expect(storedDomains().find((d) => d.pattern === '*://localhost/*')?.enabled).toBe(false);
    const localhost = row('*://localhost/*');
    expect(localhost?.querySelector('[role="switch"]')?.getAttribute('aria-checked')).toBe('false');
    expect(
      localhost
        ?.querySelector('[data-testid="options-domain-status"]')
        ?.getAttribute('data-status'),
    ).toBe('disabled');
    expect(q('options-saved')?.dataset.visible).toBe('true');
    expect(q('options-saved')?.textContent).toBe('Saved');
    act(() => {
      vi.advanceTimersByTime(SAVED_VISIBLE_MS + 10);
    });
    expect(q('options-saved')?.dataset.visible).toBe('false');
    // 淡出期間只切 opacity，文字保留（寬度不跳）；淡出結束才清掉文字
    expect(q('options-saved')?.textContent).toBe('Saved');
    act(() => {
      vi.advanceTimersByTime(SAVED_FADE_MS);
    });
    expect(q('options-saved')?.textContent).toBe('');
  });

  it('連續切兩個開關（寫入交錯）不會 lost update：兩個都停用', async () => {
    fake = installFakeChrome();
    await mount();
    const switchOf = (pattern: string) =>
      row(pattern)?.querySelector<HTMLButtonElement>('[role="switch"]');
    act(() => {
      switchOf('*://localhost/*')?.click();
      switchOf('*://127.0.0.1/*')?.click();
    });
    await settle();
    await settle();
    const stored = storedDomains();
    expect(stored.find((d) => d.pattern === '*://localhost/*')?.enabled).toBe(false);
    expect(stored.find((d) => d.pattern === '*://127.0.0.1/*')?.enabled).toBe(false);
  });

  it('停用時寫入設定失敗 → 顯示「儲存失敗，請重試」，沒有 unhandled rejection、不顯示已儲存', async () => {
    fake = installFakeChrome();
    await mount();
    const local = (globalThis as unknown as { chrome: typeof chrome }).chrome.storage.local;
    local.set = (async () => {
      throw new Error('quota');
    }) as typeof local.set;
    const unhandled = vi.fn();
    process.on('unhandledRejection', unhandled);
    try {
      act(() =>
        row('*://localhost/*')?.querySelector<HTMLButtonElement>('[role="switch"]')?.click(),
      );
      await settle();
      await new Promise((resolve) => setTimeout(resolve, 0));
      expect(q('options-domain-save-failed')?.textContent).toContain("Couldn't save");
      expect(q('options-domain-e2')).toBeNull();
      expect(q('options-saved')?.dataset.visible).toBe('false');
      expect(unhandled).not.toHaveBeenCalled();
    } finally {
      process.off('unhandledRejection', unhandled);
    }
  });

  it('寫入失敗後下一次寫入仍正常（mutateChain 不卡死），成功後收掉儲存失敗訊息', async () => {
    fake = installFakeChrome();
    await mount();
    const local = (globalThis as unknown as { chrome: typeof chrome }).chrome.storage.local;
    const realSet = local.set;
    local.set = (async () => {
      throw new Error('quota');
    }) as typeof local.set;
    const switchOf = (pattern: string) =>
      row(pattern)?.querySelector<HTMLButtonElement>('[role="switch"]');
    act(() => switchOf('*://localhost/*')?.click());
    await settle();
    expect(q('options-domain-save-failed')).not.toBeNull();
    // 恢復寫入：下一次停用要真的寫進去
    local.set = realSet;
    act(() => switchOf('*://127.0.0.1/*')?.click());
    await settle();
    await settle();
    expect(storedDomains().find((d) => d.pattern === '*://127.0.0.1/*')?.enabled).toBe(false);
    expect(q('options-domain-save-failed')).toBeNull();
    expect(q('options-saved')?.dataset.visible).toBe('true');
  });

  it('移除時寫入失敗 → 再移除一次成功後收掉儲存失敗訊息', async () => {
    fake = installFakeChrome({ dashcamDomains: [...DEFAULT_SETTINGS.dashcamDomains, CUSTOM] });
    fake.granted.add(CUSTOM.pattern);
    await mount();
    const local = (globalThis as unknown as { chrome: typeof chrome }).chrome.storage.local;
    const realSet = local.set;
    local.set = (async () => {
      throw new Error('quota');
    }) as typeof local.set;
    const clickRemove = () =>
      act(() =>
        row(CUSTOM.pattern)
          ?.querySelector<HTMLButtonElement>('[data-testid="options-domain-remove"]')
          ?.click(),
      );
    clickRemove();
    await settle();
    expect(q('options-domain-save-failed')).not.toBeNull();
    local.set = realSet;
    clickRemove();
    await settle();
    await settle();
    expect(row(CUSTOM.pattern)).toBeUndefined();
    expect(q('options-domain-save-failed')).toBeNull();
  });

  it('移除時寫入設定失敗 → 顯示儲存失敗訊息，沒有 unhandled rejection', async () => {
    fake = installFakeChrome({ dashcamDomains: [...DEFAULT_SETTINGS.dashcamDomains, CUSTOM] });
    fake.granted.add(CUSTOM.pattern);
    await mount();
    const local = (globalThis as unknown as { chrome: typeof chrome }).chrome.storage.local;
    local.set = (async () => {
      throw new Error('quota');
    }) as typeof local.set;
    const unhandled = vi.fn();
    process.on('unhandledRejection', unhandled);
    try {
      act(() =>
        row(CUSTOM.pattern)
          ?.querySelector<HTMLButtonElement>('[data-testid="options-domain-remove"]')
          ?.click(),
      );
      await settle();
      await new Promise((resolve) => setTimeout(resolve, 0));
      expect(q('options-domain-save-failed')).not.toBeNull();
      expect(row(CUSTOM.pattern)).toBeDefined();
      expect(unhandled).not.toHaveBeenCalled();
    } finally {
      process.off('unhandledRejection', unhandled);
    }
  });
});

describe('?domain= 預填', () => {
  it('readDomainParam 解析網址參數', () => {
    expect(readDomainParam('?domain=staging.example.com')).toBe('staging.example.com');
    expect(readDomainParam('?domain=%20')).toBeNull();
    expect(readDomainParam('')).toBeNull();
  });

  it('?domain=staging.example.com → 預填輸入框、焦點在加入按鈕、未呼叫 request', async () => {
    fake = installFakeChrome();
    await mount(readDomainParam('?domain=staging.example.com'));
    expect(input().value).toBe('staging.example.com');
    expect(document.activeElement).toBe(addButton());
    expect(q('options-prefill-note')?.textContent).toContain('staging.example.com');
    expect(q('options-will-grant')?.textContent).toContain('https://staging.example.com/*');
    expect(fake.request).not.toHaveBeenCalled();
    // 使用者一修改輸入，引導條就消失
    await typeDomain('staging.example.co');
    expect(q('options-prefill-note')).toBeNull();
  });

  it('?domain= 帶不合法值（*.com）→ 不顯示引導條，只顯示 E1', async () => {
    fake = installFakeChrome();
    await mount(readDomainParam('?domain=*.com'));
    expect(input().value).toBe('*.com');
    expect(q('options-prefill-note')).toBeNull();
    expect(q('options-domain-e1')?.dataset.reason).toBe('tooBroad');
  });
});

describe('T041：讀取設定失敗', () => {
  type Get = (key: string) => Promise<Record<string, unknown>>;

  function makeGetFail(failing: () => boolean): void {
    const local = (globalThis as unknown as { chrome: { storage: { local: { get: Get } } } })
      .chrome.storage.local;
    const realGet = local.get;
    local.get = async (key: string) => {
      if (failing()) throw new Error('storage read failed');
      return realGet(key);
    };
  }

  it('第一次讀取失敗 → 顯示讀取失敗框、停用輸入；不畫表格；按重試成功 → 框消失、清單出現、控制項可用', async () => {
    fake = installFakeChrome();
    let failing = true;
    makeGetFail(() => failing);
    await mount();
    const box = q('options-domains-load-failed');
    expect(box?.getAttribute('role')).toBe('alert');
    expect(box?.textContent).toContain("Couldn't load your settings");
    expect(input().disabled).toBe(true);
    expect(q<HTMLInputElement>('options-include-http')?.disabled).toBe(true);
    expect(q('options-domain-list')).toBeNull();
    // 輸入框停用，就算有合法輸入（例如程式帶入）按鈕也停用
    await typeDomain('staging.example.com');
    expect(addButton().disabled).toBe(true);

    failing = false;
    act(() => q<HTMLButtonElement>('options-domains-load-failed-retry')?.click());
    await settle();
    expect(q('options-domains-load-failed')).toBeNull();
    expect(rows()).toHaveLength(3);
    expect(input().disabled).toBe(false);
    expect(q<HTMLInputElement>('options-include-http')?.disabled).toBe(false);
    expect(addButton().disabled).toBe(false);
  });

  it('已有清單後讀取失敗（權限事件觸發對帳）→ 不顯示讀取失敗框、清單與控制項保留', async () => {
    fake = installFakeChrome({ dashcamDomains: [...DEFAULT_SETTINGS.dashcamDomains, CUSTOM] });
    fake.granted.add(CUSTOM.pattern);
    let failing = false;
    makeGetFail(() => failing);
    await mount();
    expect(rows()).toHaveLength(4);
    failing = true;
    act(() => fake.onRemoved.fire({ origins: [CUSTOM.pattern] }));
    await settle();
    expect(q('options-domains-load-failed')).toBeNull();
    expect(rows()).toHaveLength(4);
    expect(input().disabled).toBe(false);
  });

  it('載入中（讀取還沒回來）不停用加入按鈕（?domain= 聚焦需要）', async () => {
    fake = installFakeChrome();
    const local = (globalThis as unknown as { chrome: { storage: { local: { get: Get } } } })
      .chrome.storage.local;
    local.get = () => new Promise(() => {});
    await mount(readDomainParam('?domain=staging.example.com'));
    expect(q('options-domains-load-failed')).toBeNull();
    expect(addButton().disabled).toBe(false);
    expect(document.activeElement).toBe(addButton());
  });
});

describe('T041：網域表格狀態文字', () => {
  it('啟用列不顯示狀態文字（保留隱藏的 data-status）；停用列顯示 Disabled', async () => {
    fake = installFakeChrome({ dashcamDomains: [...DEFAULT_SETTINGS.dashcamDomains, CUSTOM] });
    fake.granted.add(CUSTOM.pattern);
    await mount();
    for (const pattern of ['*://localhost/*', CUSTOM.pattern]) {
      const status = row(pattern)?.querySelector<HTMLElement>(
        '[data-testid="options-domain-status"]',
      );
      expect(status?.dataset.status).toBe('enabled');
      expect(status?.textContent).toBe('');
      expect(status?.className).toContain('hidden');
      expect(row(pattern)?.textContent).not.toContain('Enabled');
    }
    act(() => row('*://localhost/*')?.querySelector<HTMLButtonElement>('[role="switch"]')?.click());
    await settle();
    const disabled = row('*://localhost/*')?.querySelector<HTMLElement>(
      '[data-testid="options-domain-status"]',
    );
    expect(disabled?.dataset.status).toBe('disabled');
    expect(disabled?.textContent).toBe('Disabled');
    expect(disabled?.className).not.toContain('hidden');
  });

  it('表頭：網域｜啟用｜（操作欄只給螢幕閱讀器）；表頭不再 aria-hidden', async () => {
    fake = installFakeChrome();
    await mount();
    const sr = container.querySelector('span.sr-only');
    expect(sr?.textContent).toBe('Actions');
    expect(sr?.closest('[aria-hidden="true"]')).toBeNull();
    expect(sr?.parentElement?.textContent).toBe('DomainEnabledActions');
  });

  it('將會授權的網址加 title（截斷時可看完整網址），網域文字也加 title', async () => {
    fake = installFakeChrome();
    await mount();
    await typeDomain('staging.example.com');
    const code = q('options-will-grant')?.querySelector('code');
    expect(code?.getAttribute('title')).toBe('https://staging.example.com/*');
    expect(code?.className).toContain('truncate');
    expect(code?.className).not.toContain('break-all');
    expect(row('*://localhost/*')?.querySelector('[title="*://localhost/*"]')).not.toBeNull();
  });
});

describe('<html lang>', () => {
  it('取語系鍵 optionsHtmlLang：en → en、zh_TW → zh-TW；不在擴充功能環境回 null', () => {
    fake = installFakeChrome();
    expect(optionsHtmlLang()).toBe('en');
    setShimLocale('zh_TW');
    expect(optionsHtmlLang()).toBe('zh-TW');
    (globalThis as { chrome?: unknown }).chrome = undefined;
    expect(optionsHtmlLang()).toBeNull();
  });
});
