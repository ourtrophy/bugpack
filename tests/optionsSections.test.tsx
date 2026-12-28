// 設定頁 T014 區塊：快捷鍵、自動遮蔽、輸出、關於（happy-dom＋假 chrome）
// 假的 chrome.storage（記憶體）、chrome.commands、chrome.tabs ＋ i18n shim（en）
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { render, type ComponentChild } from 'preact';
import { act } from 'preact/test-utils';
import {
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  onTestFinished,
  vi,
  type Mock,
} from 'vitest';
import { AboutSection, type AboutLinks } from '../src/options/AboutSection.tsx';
import { OutputSection } from '../src/options/OutputSection.tsx';
import {
  BLACKLIST_DEBOUNCE_MS,
  parseBlacklist,
  RedactionSection,
} from '../src/options/RedactionSection.tsx';
import { ShortcutSection } from '../src/options/ShortcutSection.tsx';
import { setShimLocale, shimGetMessage } from '../src/dev/i18nShim.ts';
import * as links from '../src/shared/links.ts';
import { DEFAULT_SETTINGS, type UserSettings } from '../src/types/index.ts';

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
  commands: { name: string; shortcut: string }[];
  getAll: Mock<() => Promise<{ name: string; shortcut: string }[]>>;
  tabsCreate: Mock<(arg: { url: string }) => Promise<unknown>>;
  set: Mock<(items: Record<string, unknown>) => Promise<void>>;
}

let fake: FakeChrome;
let container: HTMLElement;
let previousChrome: unknown;

function installFakeChrome(initialSettings?: Partial<UserSettings>): FakeChrome {
  const store: Record<string, unknown> = {};
  if (initialSettings) store.settings = { ...DEFAULT_SETTINGS, ...initialSettings };
  const onChanged = listenerHub();
  const f: FakeChrome = {
    store,
    commands: [
      { name: 'capture-dashcam', shortcut: 'Ctrl+Shift+Y' },
      { name: 'toggle-manual-rec', shortcut: 'Alt+Shift+R' },
      { name: '_execute_action', shortcut: '' },
    ],
    getAll: vi.fn(async () => f.commands.map((c) => ({ ...c }))),
    tabsCreate: vi.fn(async () => ({})),
    set: vi.fn(async (items: Record<string, unknown>) => {
      const changes: Record<string, { oldValue?: unknown; newValue?: unknown }> = {};
      for (const [key, value] of Object.entries(items)) {
        changes[key] = { oldValue: store[key], newValue: value };
        store[key] = value;
      }
      onChanged.fire(changes, 'local');
    }),
  };
  (globalThis as { chrome?: unknown }).chrome = {
    i18n: { getMessage: shimGetMessage },
    storage: {
      local: {
        get: async (key: string) => (key in store ? { [key]: store[key] } : {}),
        set: (items: Record<string, unknown>) => f.set(items),
      },
      onChanged,
    },
    commands: { getAll: () => f.getAll() },
    tabs: { create: (arg: { url: string }) => f.tabsCreate(arg) },
  };
  return f;
}

async function settle(): Promise<void> {
  await act(async () => {
    for (let i = 0; i < 30; i += 1) await Promise.resolve();
  });
}

async function mount(node: ComponentChild): Promise<void> {
  act(() => render(node, container));
  await settle();
}

function q<T extends HTMLElement = HTMLElement>(testId: string): T | null {
  return container.querySelector<T>(`[data-testid="${testId}"]`);
}

function must<T extends HTMLElement = HTMLElement>(testId: string): T {
  const el = q<T>(testId);
  if (!el) throw new Error(`找不到 ${testId}`);
  return el;
}

function stored(): UserSettings {
  return fake.store.settings as UserSettings;
}

/** 不經 onChanged 直接改 storage（模擬畫面不知道的其他寫入），用來驗證只寫入對應欄位 */
function mutateStoreSilently(patch: Partial<UserSettings>): void {
  fake.store.settings = { ...(fake.store.settings as UserSettings), ...patch };
}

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

describe('快捷鍵', () => {
  it('已設定：顯示實際按鍵的鍵帽，修改列為一般樣式', async () => {
    fake = installFakeChrome();
    await mount(<ShortcutSection />);
    const capture = must('options-shortcut-capture-dashcam');
    expect(capture.dataset.state).toBe('set');
    const kbds = [...capture.querySelectorAll('kbd')].map((k) => k.textContent);
    expect(kbds).toEqual(['Ctrl', 'Shift', 'Y']);
    expect(q('options-shortcut-unset')).toBeNull();
    expect(must('options-shortcut-change').className).toContain('bg-slate-50');
  });

  it('commands.getAll 回空 shortcut → 顯示「未設定」、該列琥珀底、開啟按鈕升主色', async () => {
    fake = installFakeChrome();
    fake.commands[1] = { name: 'toggle-manual-rec', shortcut: '' };
    await mount(<ShortcutSection />);
    const manual = must('options-shortcut-toggle-manual-rec');
    expect(manual.dataset.state).toBe('unset');
    expect(manual.querySelector('kbd')).toBeNull();
    expect(manual.querySelector('[data-testid="options-shortcut-unset"]')?.textContent).toContain(
      'Not set',
    );
    // 另一個有設定的不受影響
    expect(must('options-shortcut-capture-dashcam').dataset.state).toBe('set');
    // T043（技術長預先准許）：底列改中性，改查未設定列的琥珀底與主按鈕藍色
    expect(manual.className).toContain('bg-amber-50');
    expect(must('options-shortcut-capture-dashcam').className).not.toContain('bg-amber-50');
    expect(must('options-open-shortcuts').className).toContain('bg-blue-600');
  });

  it('T043：未設定徽章只寫「Not set」，原因移到修改列；底列維持中性', async () => {
    fake = installFakeChrome();
    fake.commands[1] = { name: 'toggle-manual-rec', shortcut: '' };
    await mount(<ShortcutSection />);
    expect(must('options-shortcut-unset').textContent).toBe('Not set');
    const change = must('options-shortcut-change');
    expect(change.className).toContain('bg-slate-50');
    expect(change.className).not.toContain('amber');
    const reason = must('options-shortcut-unset-reason');
    expect(change.contains(reason)).toBe(true);
    expect(reason.textContent).toBe('Another extension may already use this key.');
  });

  it('T043：全部已設定 → 沒有原因列，開啟按鈕是次要樣式、文字為 Open shortcut settings', async () => {
    fake = installFakeChrome();
    await mount(<ShortcutSection />);
    expect(q('options-shortcut-unset-reason')).toBeNull();
    const open = must<HTMLButtonElement>('options-open-shortcuts');
    expect(open.tagName).toBe('BUTTON');
    expect(open.textContent).toBe('Open shortcut settings');
    expect(open.className).not.toContain('bg-blue-600');
    // 複製網址降為文字連結：沒有外框
    expect(must('options-copy-url').className).not.toMatch(/(^|\s)border(\s|$)/);
  });

  it('讀取中不判定為未設定', async () => {
    fake = installFakeChrome();
    fake.getAll.mockImplementation(() => new Promise(() => {}));
    await mount(<ShortcutSection />);
    expect(must('options-shortcut-capture-dashcam').dataset.state).toBe('loading');
    expect(q('options-shortcut-unset')).toBeNull();
  });

  it('按網址按鈕用 chrome.tabs.create 開 chrome://extensions/shortcuts', async () => {
    fake = installFakeChrome();
    await mount(<ShortcutSection />);
    const open = must<HTMLButtonElement>('options-open-shortcuts');
    expect(open.tagName).toBe('BUTTON');
    act(() => open.click());
    expect(fake.tabsCreate).toHaveBeenCalledWith({ url: 'chrome://extensions/shortcuts' });
  });

  it('頁面重新可見（visibilitychange）時重新讀取按鍵', async () => {
    fake = installFakeChrome();
    fake.commands[0] = { name: 'capture-dashcam', shortcut: '' };
    await mount(<ShortcutSection />);
    expect(must('options-shortcut-capture-dashcam').dataset.state).toBe('unset');
    fake.commands[0] = { name: 'capture-dashcam', shortcut: 'Ctrl+Shift+K' };
    act(() => {
      document.dispatchEvent(new Event('visibilitychange'));
    });
    await settle();
    const capture = must('options-shortcut-capture-dashcam');
    expect(capture.dataset.state).toBe('set');
    expect([...capture.querySelectorAll('kbd')].map((k) => k.textContent)).toEqual([
      'Ctrl',
      'Shift',
      'K',
    ]);
    // 卸載後不再監聽
    act(() => render(null, container));
    const calls = fake.getAll.mock.calls.length;
    document.dispatchEvent(new Event('visibilitychange'));
    await settle();
    expect(fake.getAll.mock.calls.length).toBe(calls);
  });

  it('複製網址成功 → 顯示「已複製」，1500ms 後還原', async () => {
    fake = installFakeChrome();
    const copy = vi.fn(async () => 'ok' as const);
    const deps = {
      loadShortcuts: async () => ({ 'capture-dashcam': 'Ctrl+Shift+Y', 'toggle-manual-rec': '' }),
      openShortcutsPage: () => {},
      copy,
    };
    await mount(<ShortcutSection deps={deps} />);
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    act(() => must('options-copy-url').click());
    await settle();
    expect(copy).toHaveBeenCalledWith('chrome://extensions/shortcuts');
    expect(must('options-copy-url').dataset.copied).toBe('true');
    expect(must('options-copy-url').textContent).toContain('Copied');
    act(() => {
      vi.advanceTimersByTime(1500);
    });
    expect(must('options-copy-url').dataset.copied).toBe('false');
  });
});

describe('自動遮蔽', () => {
  it('parseBlacklist：trim、去空行、去重', () => {
    expect(parseBlacklist(' a1 \n\nProjectFalcon\nProjectFalcon ')).toEqual(['a1', 'ProjectFalcon']);
    expect(parseBlacklist('x\r\n  \r\ny')).toEqual(['x', 'y']);
    expect(parseBlacklist('')).toEqual([]);
  });

  it('黑名單輸入停止 500ms 後儲存為 [a1, ProjectFalcon]，只更新 customBlacklist', async () => {
    fake = installFakeChrome({ maxBodyChars: 5120 });
    await mount(<RedactionSection />);
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    // 畫面不知道的其他欄位變更：若寫入整包設定就會被蓋回去
    mutateStoreSilently({ defaultPromptPreset: 'backend' });
    const textarea = must<HTMLTextAreaElement>('options-blacklist');
    act(() => {
      textarea.value = ' a1 \n\nProjectFalcon\nProjectFalcon ';
      textarea.dispatchEvent(new Event('input', { bubbles: true }));
    });
    act(() => {
      vi.advanceTimersByTime(BLACKLIST_DEBOUNCE_MS - 10);
    });
    await settle();
    expect(fake.set).not.toHaveBeenCalled();
    act(() => {
      vi.advanceTimersByTime(20);
    });
    await settle();
    expect(fake.set).toHaveBeenCalledTimes(1);
    expect(stored().customBlacklist).toEqual(['a1', 'ProjectFalcon']);
    expect(stored().defaultPromptPreset).toBe('backend');
    expect(stored().maxBodyChars).toBe(5120);
    expect(must('options-redaction-saved').dataset.visible).toBe('true');
  });

  it('失焦立即儲存，並把畫面整理成存下的內容；內容沒變不重複寫入', async () => {
    fake = installFakeChrome();
    await mount(<RedactionSection />);
    const textarea = must<HTMLTextAreaElement>('options-blacklist');
    act(() => {
      textarea.dispatchEvent(new FocusEvent('focus'));
      textarea.value = ' a1 \n\nProjectFalcon\nProjectFalcon ';
      textarea.dispatchEvent(new Event('input', { bubbles: true }));
      textarea.dispatchEvent(new FocusEvent('blur'));
    });
    await settle();
    expect(stored().customBlacklist).toEqual(['a1', 'ProjectFalcon']);
    expect(must<HTMLTextAreaElement>('options-blacklist').value).toBe('a1\nProjectFalcon');
    expect(fake.set).toHaveBeenCalledTimes(1);
    // 再失焦一次（沒改內容）→ 不寫入
    act(() => {
      must('options-blacklist').dispatchEvent(new FocusEvent('blur'));
    });
    await settle();
    expect(fake.set).toHaveBeenCalledTimes(1);
  });

  it('設定載入前 textarea 停用；載入前聚焦、載入後沒改字就失焦 → 不寫入、不清空原黑名單', async () => {
    fake = installFakeChrome({ customBlacklist: ['keep1', 'keep2'] });
    // 讓 storage 讀取卡住，模擬 getSettings 還沒回來
    const local = (globalThis as unknown as { chrome: typeof chrome }).chrome.storage.local;
    const realGet = local.get;
    let release: () => void = () => {};
    const gate = new Promise<void>((resolve) => (release = resolve));
    local.get = (async (key: string) => {
      await gate;
      return (realGet as (k: string) => Promise<unknown>)(key);
    }) as typeof local.get;
    await mount(<RedactionSection />);
    const textarea = () => must<HTMLTextAreaElement>('options-blacklist');
    expect(textarea().disabled).toBe(true);
    act(() => {
      textarea().dispatchEvent(new FocusEvent('focus'));
    });
    act(() => release());
    await settle();
    expect(textarea().disabled).toBe(false);
    act(() => {
      textarea().dispatchEvent(new FocusEvent('blur'));
    });
    await settle();
    expect(fake.set).not.toHaveBeenCalled();
    expect(stored().customBlacklist).toEqual(['keep1', 'keep2']);
    expect(textarea().value).toBe('keep1\nkeep2');
  });

  it('storage.get 卡住（設定未載入）時送 input、快轉 500ms → 不嘗試寫入', async () => {
    fake = installFakeChrome({ customBlacklist: ['keep'] });
    const local = (globalThis as unknown as { chrome: typeof chrome }).chrome.storage.local;
    // 讀取永遠不回來；記下被呼叫幾次（updateSettings 寫入前也會先讀一次）
    const getCalls = vi.fn();
    local.get = ((key: string) => {
      getCalls(key);
      return new Promise(() => {});
    }) as typeof local.get;
    await mount(<RedactionSection />);
    expect(getCalls).toHaveBeenCalledTimes(1);
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const textarea = must<HTMLTextAreaElement>('options-blacklist');
    act(() => {
      textarea.value = 'ProjectFalcon';
      textarea.dispatchEvent(new Event('input', { bubbles: true }));
    });
    act(() => {
      vi.advanceTimersByTime(BLACKLIST_DEBOUNCE_MS + 10);
    });
    await settle();
    // 只有開頁那一次讀取，沒有進入 updateSettings
    expect(getCalls).toHaveBeenCalledTimes(1);
    expect(fake.set).not.toHaveBeenCalled();
  });

  it('debounce 500ms 存完後再失焦 → set 只呼叫 1 次', async () => {
    fake = installFakeChrome();
    await mount(<RedactionSection />);
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const textarea = must<HTMLTextAreaElement>('options-blacklist');
    act(() => {
      textarea.dispatchEvent(new FocusEvent('focus'));
      textarea.value = 'ProjectFalcon\n';
      textarea.dispatchEvent(new Event('input', { bubbles: true }));
    });
    act(() => {
      vi.advanceTimersByTime(BLACKLIST_DEBOUNCE_MS);
    });
    await settle();
    expect(fake.set).toHaveBeenCalledTimes(1);
    act(() => {
      must('options-blacklist').dispatchEvent(new FocusEvent('blur'));
    });
    await settle();
    expect(fake.set).toHaveBeenCalledTimes(1);
    expect(stored().customBlacklist).toEqual(['ProjectFalcon']);
    expect(must<HTMLTextAreaElement>('options-blacklist').value).toBe('ProjectFalcon');
  });

  it('T043：規則說明在 aria-describedby 範圍內；placeholder 是單行 e.g. ProjectFalcon', async () => {
    fake = installFakeChrome();
    await mount(<RedactionSection />);
    const textarea = must<HTMLTextAreaElement>('options-blacklist');
    const hint = document.getElementById(textarea.getAttribute('aria-describedby') ?? '');
    expect(hint?.textContent).toContain(
      'Not case-sensitive. Matches are replaced with [REDACTED_CUSTOM].',
    );
    expect(textarea.getAttribute('placeholder')).toBe('e.g. ProjectFalcon');
  });

  it('T043：輸入 a 失焦 → 出現略過提示（照存）；輸入 ab 失焦 → 不出現', async () => {
    fake = installFakeChrome();
    await mount(<RedactionSection />);
    const typeAndBlur = (value: string) =>
      act(() => {
        const textarea = must<HTMLTextAreaElement>('options-blacklist');
        textarea.dispatchEvent(new FocusEvent('focus'));
        textarea.value = value;
        textarea.dispatchEvent(new Event('input', { bubbles: true }));
        textarea.dispatchEvent(new FocusEvent('blur'));
      });
    typeAndBlur('a');
    await settle();
    expect(stored().customBlacklist).toEqual(['a']);
    expect(must('options-blacklist-skipped').textContent).toBe('Skipped (too short): a');
    typeAndBlur('ab');
    await settle();
    expect(stored().customBlacklist).toEqual(['ab']);
    expect(q('options-blacklist-skipped')).toBeNull();
    typeAndBlur('a\nProjectFalcon\nx');
    await settle();
    expect(must('options-blacklist-skipped').textContent).toBe('Skipped (too short): a, x');
  });

  it('T043：zh_TW 略過提示用「、」連接', async () => {
    setShimLocale('zh_TW');
    fake = installFakeChrome();
    await mount(<RedactionSection />);
    act(() => {
      const textarea = must<HTMLTextAreaElement>('options-blacklist');
      textarea.dispatchEvent(new FocusEvent('focus'));
      textarea.value = 'a\nx';
      textarea.dispatchEvent(new Event('input', { bubbles: true }));
      textarea.dispatchEvent(new FocusEvent('blur'));
    });
    await settle();
    expect(must('options-blacklist-skipped').textContent).toBe('已略過太短的項目：a、x');
  });

  it('開頁時 textarea 顯示已存的黑名單（一行一個）', async () => {
    fake = installFakeChrome({ customBlacklist: ['mycompany', 'ProjectFalcon'] });
    await mount(<RedactionSection />);
    expect(must<HTMLTextAreaElement>('options-blacklist').value).toBe('mycompany\nProjectFalcon');
  });

  it('切換 redactPii 只更新 redactPii', async () => {
    fake = installFakeChrome({ customBlacklist: ['keep'] });
    await mount(<RedactionSection />);
    mutateStoreSilently({ maxBodyChars: 5120, defaultPromptPreset: 'react-next' });
    const toggle = must<HTMLButtonElement>('options-redact-pii');
    expect(toggle.getAttribute('aria-checked')).toBe('true');
    expect(toggle.getAttribute('aria-labelledby')).toBe('options-redact-pii-label');
    act(() => toggle.click());
    await settle();
    expect(stored().redactPii).toBe(false);
    expect(stored().maxBodyChars).toBe(5120);
    expect(stored().defaultPromptPreset).toBe('react-next');
    expect(stored().customBlacklist).toEqual(['keep']);
    expect(must('options-redact-pii').getAttribute('aria-checked')).toBe('false');
  });

  it('寫入失敗 → 顯示儲存失敗、開關還原；下一次寫入成功後紅框消失', async () => {
    fake = installFakeChrome();
    await mount(<RedactionSection />);
    fake.set.mockRejectedValueOnce(new Error('quota'));
    act(() => must('options-redact-pii').click());
    await settle();
    expect(q('options-redaction-save-failed')?.textContent).toContain("Couldn't save");
    expect(must('options-redact-pii').getAttribute('aria-checked')).toBe('true');
    act(() => must('options-redact-pii').click());
    await settle();
    expect(stored().redactPii).toBe(false);
    expect(q('options-redaction-save-failed')).toBeNull();
  });

  it('一律遮蔽說明沒有開關；規則網址明確傳空值時規則連結不在 DOM', async () => {
    fake = installFakeChrome();
    await mount(<RedactionSection rulesSourceUrl="" />);
    const always = must('options-redact-always');
    expect(always.querySelector('[role="switch"]')).toBeNull();
    expect(always.textContent).toContain('always redacted');
    expect(q('options-rules-source')).toBeNull();
    expect(container.textContent).not.toContain('open source');
  });

  it('有規則網址時顯示外開連結（target=_blank rel=noopener）', async () => {
    fake = installFakeChrome();
    await mount(<RedactionSection rulesSourceUrl="https://example.com/rules" />);
    const a = q('options-rules-source')?.querySelector('a');
    expect(a?.getAttribute('href')).toBe('https://example.com/rules');
    expect(a?.getAttribute('target')).toBe('_blank');
    expect(a?.getAttribute('rel')).toBe('noopener');
  });

  it('T069：預設（不傳規則網址）顯示真實 repo 的規則原始碼連結', async () => {
    fake = installFakeChrome();
    expect(links.RULES_SOURCE_URL).toBe(
      'https://github.com/ourtrophy/bugpack/blob/HEAD/src/core/redactionRules.ts',
    );
    await mount(<RedactionSection />);
    const a = q('options-rules-source')?.querySelector('a');
    expect(a?.getAttribute('href')).toBe(
      'https://github.com/ourtrophy/bugpack/blob/HEAD/src/core/redactionRules.ts',
    );
    expect(a?.getAttribute('target')).toBe('_blank');
    expect(a?.getAttribute('rel')).toBe('noopener');
  });
});

describe('輸出', () => {
  it('Prompt 下拉只更新 defaultPromptPreset', async () => {
    fake = installFakeChrome();
    await mount(<OutputSection />);
    mutateStoreSilently({ redactPii: false, customBlacklist: ['keep'], maxBodyChars: 5120 });
    const select = must<HTMLSelectElement>('options-default-preset');
    expect(select.value).toBe('generic');
    expect([...select.options].map((o) => o.textContent)).toEqual([
      'Generic',
      'React / Next.js',
      'Backend / API',
    ]);
    act(() => {
      select.value = 'backend';
      select.dispatchEvent(new Event('change', { bubbles: true }));
    });
    await settle();
    expect(stored().defaultPromptPreset).toBe('backend');
    expect(stored().redactPii).toBe(false);
    expect(stored().customBlacklist).toEqual(['keep']);
    expect(stored().maxBodyChars).toBe(5120);
    expect(must('options-output-saved').dataset.visible).toBe('true');
  });

  it('長度上限單選只更新 maxBodyChars', async () => {
    fake = installFakeChrome();
    await mount(<OutputSection />);
    mutateStoreSilently({ redactPii: false, defaultPromptPreset: 'react-next' });
    expect(must<HTMLInputElement>('options-max-body-2048').checked).toBe(true);
    act(() => must<HTMLInputElement>('options-max-body-5120').click());
    await settle();
    expect(stored().maxBodyChars).toBe(5120);
    expect(stored().redactPii).toBe(false);
    expect(stored().defaultPromptPreset).toBe('react-next');
    expect(must<HTMLInputElement>('options-max-body-5120').checked).toBe(true);
    expect(must<HTMLInputElement>('options-max-body-2048').checked).toBe(false);
    expect(container.querySelector('[role="radiogroup"]')?.getAttribute('aria-labelledby')).toBe(
      'options-max-body-label',
    );
  });

  it('T043：膠囊標籤是字元數（不是 KB），兩行說明都在', async () => {
    fake = installFakeChrome();
    await mount(<OutputSection />);
    const label = (value: number) =>
      must(`options-max-body-${value}`).closest('label')?.textContent?.trim();
    expect(label(2048)).toBe('2,048 characters');
    expect(label(5120)).toBe('5,120 characters');
    expect(container.textContent).not.toMatch(/\dKB/);
    const describedText = (el: Element | null) =>
      document.getElementById(el?.getAttribute('aria-describedby') ?? '')?.textContent;
    expect(describedText(must('options-default-preset'))).toBe(
      'The drawer starts with this preset. You can still switch it for each capture.',
    );
    expect(describedText(container.querySelector('[role="radiogroup"]'))).toBe(
      'Longer bodies give AI more context but use more tokens.',
    );
  });
});

describe('輸出：寫入失敗', () => {
  it('寫入失敗 → 顯示紅框並還原選中項；下一次成功後紅框消失', async () => {
    fake = installFakeChrome();
    await mount(<OutputSection />);
    fake.set.mockRejectedValueOnce(new Error('quota'));
    act(() => must<HTMLInputElement>('options-max-body-5120').click());
    await settle();
    expect(q('options-output-save-failed')?.textContent).toContain("Couldn't save");
    expect(must<HTMLInputElement>('options-max-body-2048').checked).toBe(true);
    expect(must<HTMLInputElement>('options-max-body-5120').checked).toBe(false);
    act(() => must<HTMLInputElement>('options-max-body-5120').click());
    await settle();
    expect(stored().maxBodyChars).toBe(5120);
    expect(must<HTMLInputElement>('options-max-body-5120').checked).toBe(true);
    expect(q('options-output-save-failed')).toBeNull();
  });
});

describe('T041：讀取設定失敗', () => {
  type Get = (key: string) => Promise<Record<string, unknown>>;

  /** 讓 chrome.storage.local.get 依 failing() 決定要不要 reject；回傳還原用的原始 get */
  function makeGetFail(failing: () => boolean): Get {
    const local = (globalThis as unknown as { chrome: { storage: { local: { get: Get } } } })
      .chrome.storage.local;
    const realGet = local.get;
    local.get = async (key: string) => {
      if (failing()) throw new Error('storage read failed');
      return realGet(key);
    };
    return realGet;
  }

  async function mountBoth(): Promise<void> {
    await mount(
      <>
        <RedactionSection />
        <OutputSection />
      </>,
    );
  }

  it('第一次讀取失敗 → 遮蔽、輸出各顯示讀取失敗框且控制項停用；按重試成功 → 框消失、控制項可用', async () => {
    fake = installFakeChrome({ customBlacklist: ['acme'] });
    let failing = true;
    makeGetFail(() => failing);
    await mountBoth();

    const redaction = must('options-redaction-load-failed');
    const output = must('options-output-load-failed');
    for (const box of [redaction, output]) {
      expect(box.getAttribute('role')).toBe('alert');
      expect(box.textContent).toContain("Couldn't load your settings");
      expect(box.querySelector('button')?.textContent).toBe('Try again');
    }
    expect(must<HTMLTextAreaElement>('options-blacklist').disabled).toBe(true);
    expect(must<HTMLSelectElement>('options-default-preset').disabled).toBe(true);
    expect(must<HTMLInputElement>('options-max-body-2048').disabled).toBe(true);
    expect(q('options-redact-pii')).toBeNull();

    // 仍失敗時重試：框留著
    act(() => must<HTMLButtonElement>('options-redaction-load-failed-retry').click());
    await settle();
    expect(q('options-redaction-load-failed')).not.toBeNull();
    expect(must<HTMLButtonElement>('options-redaction-load-failed-retry').disabled).toBe(false);

    failing = false;
    act(() => must<HTMLButtonElement>('options-redaction-load-failed-retry').click());
    await settle();
    expect(q('options-redaction-load-failed')).toBeNull();
    expect(must<HTMLTextAreaElement>('options-blacklist').disabled).toBe(false);
    expect(must<HTMLTextAreaElement>('options-blacklist').value).toBe('acme');
    expect(q('options-redact-pii')).not.toBeNull();
    // 各區塊各自重試：輸出區還沒按，框還在
    expect(q('options-output-load-failed')).not.toBeNull();

    act(() => must<HTMLButtonElement>('options-output-load-failed-retry').click());
    await settle();
    expect(q('options-output-load-failed')).toBeNull();
    expect(must<HTMLSelectElement>('options-default-preset').disabled).toBe(false);
    expect(must<HTMLInputElement>('options-max-body-2048').disabled).toBe(false);
    expect(must<HTMLInputElement>('options-max-body-2048').checked).toBe(true);
  });

  it('重試處理中：按鈕停用＋aria-busy、文字不變；連點只讀一次', async () => {
    fake = installFakeChrome();
    let failing = true;
    makeGetFail(() => failing);
    await mount(<OutputSection />);
    failing = false;
    // 讓下一次讀取卡住，觀察處理中狀態
    const local = (globalThis as unknown as { chrome: { storage: { local: { get: Get } } } })
      .chrome.storage.local;
    const realGet = local.get;
    let release: () => void = () => {};
    const getSpy = vi.fn(
      (key: string) =>
        new Promise<Record<string, unknown>>((resolve) => {
          release = () => void realGet(key).then(resolve);
        }),
    );
    local.get = getSpy;
    const retry = () => must<HTMLButtonElement>('options-output-load-failed-retry');
    act(() => {
      retry().click();
      retry().click();
    });
    await settle();
    expect(getSpy).toHaveBeenCalledTimes(1);
    expect(retry().disabled).toBe(true);
    expect(retry().getAttribute('aria-busy')).toBe('true');
    expect(retry().textContent).toBe('Try again');
    act(() => release());
    await settle();
    expect(q('options-output-load-failed')).toBeNull();
  });

  it('讀取失敗後，別處寫入設定（onSettingsChanged）→ 讀取失敗框消失', async () => {
    fake = installFakeChrome();
    makeGetFail(() => true);
    await mount(<OutputSection />);
    expect(q('options-output-load-failed')).not.toBeNull();
    await act(async () => {
      await (globalThis as unknown as { chrome: typeof chrome }).chrome.storage.local.set({
        settings: { ...DEFAULT_SETTINGS, maxBodyChars: 5120 },
      });
    });
    await settle();
    expect(q('options-output-load-failed')).toBeNull();
    expect(must<HTMLInputElement>('options-max-body-5120').checked).toBe(true);
  });

  it('已有設定後讀取失敗（寫入失敗後重讀也失敗）→ 只顯示寫入失敗框，不顯示讀取失敗框、畫面保留', async () => {
    fake = installFakeChrome({ customBlacklist: ['acme'] });
    let failing = false;
    makeGetFail(() => failing);
    await mountBoth();
    expect(q('options-redaction-load-failed')).toBeNull();
    expect(q('options-output-load-failed')).toBeNull();

    failing = true;
    fake.set.mockRejectedValue(new Error('quota'));
    act(() => must<HTMLInputElement>('options-max-body-5120').click());
    act(() => must('options-redact-pii').click());
    await settle();
    expect(q('options-output-save-failed')).not.toBeNull();
    expect(q('options-redaction-save-failed')).not.toBeNull();
    expect(q('options-output-load-failed')).toBeNull();
    expect(q('options-redaction-load-failed')).toBeNull();
    expect(must<HTMLSelectElement>('options-default-preset').disabled).toBe(false);
    expect(must<HTMLTextAreaElement>('options-blacklist').disabled).toBe(false);
    expect(must<HTMLTextAreaElement>('options-blacklist').value).toBe('acme');
  });
});

describe('關於', () => {
  const EMPTY: AboutLinks = { privacyUrl: '', repoUrl: '', issuesUrl: '', donateLinks: [] };

  it('T071：links.ts 三項已填、捐款為 Ko-fi 一筆', () => {
    expect(links.REPO_URL).toBe('https://github.com/ourtrophy/bugpack');
    expect(links.PRIVACY_URL).toBe('https://github.com/ourtrophy/bugpack/blob/main/PRIVACY.md');
    expect(links.ISSUES_URL).toBe('mailto:support@ourtrophy.net');
    expect(links.REPORT_EMAIL).toBe('support@ourtrophy.net');
    expect(links.DONATE_LINKS).toEqual([{ label: 'Ko-fi', url: 'https://ko-fi.com/ourtrophy' }]);
  });

  it('明確傳空值：連結列、捐款列不在 DOM，仍有本機說明與已知限制', async () => {
    fake = installFakeChrome();
    await mount(<AboutSection links={EMPTY} />);
    expect(q('options-about-links')).toBeNull();
    expect(q('options-donate')).toBeNull();
    expect(container.querySelectorAll('a')).toHaveLength(0);
    expect(container.textContent).toContain('run in your browser');
    expect(q('options-known-limits-toggle')).not.toBeNull();
  });

  it('只有部分網址：只顯示非空的連結，皆 target=_blank rel=noopener', async () => {
    fake = installFakeChrome();
    await mount(
      <AboutSection
        links={{
          ...EMPTY,
          issuesUrl: 'https://example.com/issues',
          donateLinks: [
            { label: 'Ko-fi', url: 'https://example.com/kofi' },
            { label: 'Empty', url: '' },
          ],
        }}
      />,
    );
    expect(q('options-link-privacy')).toBeNull();
    expect(q('options-link-source')).toBeNull();
    const issues = must<HTMLAnchorElement>('options-link-issues');
    expect(issues.getAttribute('href')).toBe('https://example.com/issues');
    const donate = must('options-donate');
    expect(donate.textContent).toContain('Ko-fi');
    expect(donate.textContent).not.toContain('Empty');
    for (const a of container.querySelectorAll('a')) {
      expect(a.getAttribute('target')).toBe('_blank');
      expect(a.getAttribute('rel')).toBe('noopener');
    }
  });

  it('已知限制：展開顯示 6 條，aria-controls 指向存在的 id；再按收起', async () => {
    fake = installFakeChrome();
    await mount(<AboutSection links={EMPTY} />);
    const toggle = must<HTMLButtonElement>('options-known-limits-toggle');
    expect(toggle.getAttribute('aria-expanded')).toBe('false');
    expect(q('options-known-limits')).toBeNull();
    act(() => toggle.click());
    expect(toggle.getAttribute('aria-expanded')).toBe('true');
    const controls = toggle.getAttribute('aria-controls');
    expect(controls).toBeTruthy();
    const panel = document.getElementById(controls ?? '');
    expect(panel).not.toBeNull();
    expect(panel?.querySelectorAll('li')).toHaveLength(6);
    act(() => toggle.click());
    expect(q('options-known-limits')).toBeNull();
  });

  it('T050：注入 reportEmail 時「回報問題」是含版本的 mailto 範本，不開新分頁、用信封圖示', async () => {
    fake = installFakeChrome();
    (globalThis as unknown as { chrome: { runtime: unknown } }).chrome.runtime = {
      getManifest: () => ({ version: '9.8.7' }),
    };
    await mount(
      <AboutSection
        links={{
          ...EMPTY,
          privacyUrl: 'https://example.com/privacy',
          reportEmail: 'a@example.com',
        }}
      />,
    );
    const issues = must<HTMLAnchorElement>('options-link-issues');
    const href = issues.getAttribute('href') ?? '';
    expect(href.startsWith('mailto:a@example.com?')).toBe(true);
    const decoded = decodeURIComponent(href);
    expect(decoded).toContain('Extension version: 9.8.7');
    expect(decoded).toMatch(/Chrome version: (\d+)?\r\n/);
    expect(issues.hasAttribute('target')).toBe(false);
    expect(issues.hasAttribute('rel')).toBe(false);
    // 信封圖示（rect）而不是外開圖示
    expect(issues.querySelector('svg rect')).not.toBeNull();
    // 一般網頁連結仍開新分頁
    const privacy = must<HTMLAnchorElement>('options-link-privacy');
    expect(privacy.getAttribute('target')).toBe('_blank');
    expect(privacy.querySelector('svg rect')).toBeNull();
  });

  it('T050：Chrome 版本取自 userAgent 的 Chrome/<主版本>；manifest 取不到時省略版本', async () => {
    fake = installFakeChrome();
    const ua = vi
      .spyOn(navigator, 'userAgent', 'get')
      .mockReturnValue('Mozilla/5.0 AppleWebKit/537.36 Chrome/141.0.7390.54 Safari/537.36');
    try {
      await mount(<AboutSection links={{ ...EMPTY, reportEmail: 'a@example.com' }} />);
      const decoded = decodeURIComponent(
        must<HTMLAnchorElement>('options-link-issues').getAttribute('href') ?? '',
      );
      expect(decoded).toContain('Chrome version: 141\r\n');
      expect(decoded).toContain('Extension version: \r\n');
    } finally {
      ua.mockRestore();
    }
  });

  it('T050：明確傳空值時不渲染連結列與捐款列，DOM 沒有 TODO_', async () => {
    fake = installFakeChrome();
    await mount(<AboutSection links={EMPTY} />);
    expect(q('options-about-links')).toBeNull();
    expect(q('options-donate')).toBeNull();
    expect(container.textContent).not.toContain('TODO_');
    expect(container.querySelectorAll('[href*="TODO_"]')).toHaveLength(0);
  });

  it('T069／T071：預設（不傳 links）顯示隱私、原始碼、回報 3 個連結與 Ko-fi 捐款列，DOM 沒有 TODO_', async () => {
    fake = installFakeChrome();
    await mount(<AboutSection />);
    const row = must('options-about-links');
    expect(row.querySelectorAll('a')).toHaveLength(3);
    expect(must<HTMLAnchorElement>('options-link-privacy').getAttribute('href')).toBe(
      'https://github.com/ourtrophy/bugpack/blob/main/PRIVACY.md',
    );
    expect(must<HTMLAnchorElement>('options-link-source').getAttribute('href')).toBe(
      'https://github.com/ourtrophy/bugpack',
    );
    const issues = must<HTMLAnchorElement>('options-link-issues').getAttribute('href') ?? '';
    expect(issues.startsWith('mailto:support@ourtrophy.net?subject=BugPack%20report&body=')).toBe(
      true,
    );
    // T071：捐款列存在，只有 Ko-fi 一個連結
    const donate = must('options-donate');
    const donateLinks = donate.querySelectorAll('a');
    expect(donateLinks).toHaveLength(1);
    const kofi = donateLinks[0];
    expect(kofi?.getAttribute('href')).toBe('https://ko-fi.com/ourtrophy');
    expect(kofi?.getAttribute('target')).toBe('_blank');
    expect(kofi?.getAttribute('rel')).toBe('noopener');
    expect(donate.textContent).toContain('Ko-fi');
    expect(donate.textContent).not.toMatch(/paypal/i);
    expect(container.textContent).not.toContain('TODO_');
    expect(container.querySelectorAll('[href*="TODO_"]')).toHaveLength(0);
  });
});

describe('T018：從抽屜帶 #redaction 進設定頁', () => {
  afterEach(() => {
    history.replaceState(null, '', location.pathname + location.search);
  });

  it('#redaction：等設定載入（textarea 解除停用）後焦點落在黑名單輸入框', async () => {
    history.replaceState(null, '', '#redaction');
    fake = installFakeChrome({ customBlacklist: ['keep'] });
    const local = (globalThis as unknown as { chrome: typeof chrome }).chrome.storage.local;
    const realGet = local.get;
    let release: () => void = () => {};
    const gate = new Promise<void>((resolve) => (release = resolve));
    local.get = (async (key: string) => {
      await gate;
      return (realGet as (k: string) => Promise<unknown>)(key);
    }) as typeof local.get;
    await mount(<RedactionSection />);
    const textarea = must<HTMLTextAreaElement>('options-blacklist');
    expect(textarea.disabled).toBe(true);
    expect(document.activeElement).not.toBe(textarea);
    act(() => release());
    await settle();
    expect(textarea.disabled).toBe(false);
    expect(document.activeElement).toBe(textarea);
    expect(textarea.value).toBe('keep');
  });

  it('沒有 #redaction：不搶焦點', async () => {
    fake = installFakeChrome({ customBlacklist: ['keep'] });
    await mount(<RedactionSection />);
    expect(document.activeElement).not.toBe(must('options-blacklist'));
  });
});

// ---------- T081 ----------

describe('T081：打包時附上畫面截圖', () => {
  const toggle = () => must<HTMLButtonElement>('options-attach-screenshot');
  const checked = () => toggle().getAttribute('aria-checked');

  /** 讓 storage.get 卡住；回傳放行函式 */
  function gateGet(): () => void {
    const local = (globalThis as unknown as { chrome: typeof chrome }).chrome.storage.local;
    const realGet = local.get as unknown as (key: string) => Promise<unknown>;
    let release: () => void = () => {};
    const gate = new Promise<void>((resolve) => (release = resolve));
    local.get = (async (key: string) => {
      await gate;
      return realGet(key);
    }) as unknown as typeof local.get;
    return () => release();
  }

  afterEach(() => {
    history.replaceState(null, '', location.pathname + location.search);
  });

  it('預設為開；切換後只更新 attachScreenshot 為 false，再切換回 true', async () => {
    fake = installFakeChrome();
    await mount(<OutputSection />);
    expect(checked()).toBe('true');
    expect(toggle().disabled).toBe(false);
    mutateStoreSilently({ redactPii: false, maxBodyChars: 5120 });
    act(() => toggle().click());
    await settle();
    expect(stored()).toEqual({
      ...DEFAULT_SETTINGS,
      redactPii: false,
      maxBodyChars: 5120,
      attachScreenshot: false,
    });
    expect(checked()).toBe('false');
    expect(must('options-output-saved').dataset.visible).toBe('true');
    act(() => toggle().click());
    await settle();
    expect(stored().attachScreenshot).toBe(true);
    expect(checked()).toBe('true');
  });

  it('已存為關：載入前只有隱藏的同尺寸空位、沒有開關；從頭到尾沒出現過「開」', async () => {
    fake = installFakeChrome({ attachScreenshot: false });
    const release = gateGet();
    // 記下每一次寫進 DOM 的 aria-checked，連一閃而過的值也抓得到
    const seen: string[] = [];
    const realSetAttribute = Element.prototype.setAttribute;
    const spy = vi
      .spyOn(Element.prototype, 'setAttribute')
      .mockImplementation(function (this: Element, name: string, value: string) {
        if (name === 'aria-checked') seen.push(String(value));
        realSetAttribute.call(this, name, value);
      });
    try {
      await mount(<OutputSection />);
      expect(container.querySelector('[role="switch"]')).toBeNull();
      const placeholder = must('options-attach-screenshot-placeholder');
      expect(placeholder.getAttribute('aria-hidden')).toBe('true');
      expect(placeholder.className.split(' ')).toEqual(
        expect.arrayContaining(['w-9', 'h-5', 'shrink-0']),
      );
      act(() => release());
      await settle();
      expect(checked()).toBe('false');
      expect(q('options-attach-screenshot-placeholder')).toBeNull();
      expect(seen).toEqual(['false']);
    } finally {
      spy.mockRestore();
    }
  });

  it('是輸出區第一個控制項；en／zh_TW 的名稱與說明正確關聯', async () => {
    const expected = {
      en: [
        'Attach a screenshot when packing',
        "Captures the visible part of the page. The image isn't redacted and stays on this computer unless you paste it elsewhere.",
      ],
      zh_TW: [
        '打包時附上畫面截圖',
        '拍下網頁目前可見的部分。圖片只留在這台電腦，不會自動遮蔽；你貼到別處才會離開。',
      ],
    } as const;
    for (const locale of ['en', 'zh_TW'] as const) {
      setShimLocale(locale);
      fake = installFakeChrome();
      await mount(<OutputSection />);
      expect(container.querySelector('button, select, input')).toBe(toggle());
      expect(toggle().getAttribute('role')).toBe('switch');
      const textOf = (attr: string) =>
        document.getElementById(toggle().getAttribute(attr) ?? '')?.textContent;
      expect(textOf('aria-labelledby')).toBe(expected[locale][0]);
      expect(textOf('aria-describedby')).toBe(expected[locale][1]);
      act(() => render(null, container));
    }
  });

  it('寫入失敗 → 顯示既有儲存失敗框、開關還原；下一次成功後紅框消失', async () => {
    fake = installFakeChrome();
    await mount(<OutputSection />);
    fake.set.mockRejectedValueOnce(new Error('quota'));
    act(() => toggle().click());
    await settle();
    expect(q('options-output-save-failed')?.textContent).toContain("Couldn't save");
    expect(checked()).toBe('true');
    act(() => toggle().click());
    await settle();
    expect(stored().attachScreenshot).toBe(false);
    expect(q('options-output-save-failed')).toBeNull();
  });

  it('讀取失敗 → 顯示既有讀取失敗框、沒有開關；重試成功後開關出現且是已存的值', async () => {
    fake = installFakeChrome({ attachScreenshot: false });
    const local = (globalThis as unknown as { chrome: typeof chrome }).chrome.storage.local;
    const realGet = local.get;
    local.get = (async () => {
      throw new Error('storage read failed');
    }) as unknown as typeof local.get;
    await mount(<OutputSection />);
    expect(q('options-output-load-failed')).not.toBeNull();
    expect(container.querySelector('[role="switch"]')).toBeNull();
    expect(q('options-attach-screenshot-placeholder')).not.toBeNull();
    local.get = realGet;
    act(() => must<HTMLButtonElement>('options-output-load-failed-retry').click());
    await settle();
    expect(q('options-output-load-failed')).toBeNull();
    expect(toggle().disabled).toBe(false);
    expect(checked()).toBe('false');
  });

  it('#output：等設定載入後焦點落在開關並捲到該處，而且只做一次', async () => {
    history.replaceState(null, '', '#output');
    fake = installFakeChrome();
    const release = gateGet();
    // 載入前開關不在 DOM，只能攔在原型上
    const scroll = vi.spyOn(Element.prototype, 'scrollIntoView').mockImplementation(() => {});
    onTestFinished(() => scroll.mockRestore());
    await mount(<OutputSection />);
    expect(q('options-attach-screenshot')).toBeNull();
    expect(scroll).not.toHaveBeenCalled();
    act(() => release());
    await settle();
    expect(document.activeElement).toBe(toggle());
    expect(scroll).toHaveBeenCalledTimes(1);
    expect(scroll.mock.contexts[0]).toBe(toggle());
    expect(scroll).toHaveBeenCalledWith(expect.objectContaining({ block: 'center' }));

    // 使用者移到別的控制項後設定再變更：不可把焦點搶回來
    must('options-default-preset').focus();
    await act(async () => {
      await fake.set({ settings: { ...DEFAULT_SETTINGS, attachScreenshot: false } });
    });
    await settle();
    expect(checked()).toBe('false');
    expect(document.activeElement).toBe(must('options-default-preset'));
    expect(scroll).toHaveBeenCalledTimes(1);
  });

  it('沒有 hash 或是 #redaction：輸出區不搶焦點', async () => {
    for (const hash of ['', '#redaction']) {
      history.replaceState(null, '', location.pathname + location.search + hash);
      fake = installFakeChrome();
      await mount(
        <>
          <RedactionSection />
          <OutputSection />
        </>,
      );
      expect(document.activeElement).not.toBe(toggle());
      if (hash) expect(document.activeElement).toBe(must('options-blacklist'));
      act(() => render(null, container));
    }
  });

  it('「一律遮蔽」說明在 en／zh_TW 都寫明只適用文字、不含截圖', async () => {
    const expected = {
      en: "Keys, tokens, passwords and headers are always redacted (can't be turned off). Applies to text only, not screenshots.",
      zh_TW: '金鑰、Token、密碼、標頭一律遮蔽（無法關閉）。只適用文字，不含截圖。',
    } as const;
    for (const locale of ['en', 'zh_TW'] as const) {
      setShimLocale(locale);
      fake = installFakeChrome();
      await mount(<RedactionSection />);
      expect(must('options-redact-always').textContent).toBe(expected[locale]);
      act(() => render(null, container));
    }
  });
});

// ---------- T045 ----------

/** 模擬另一個分頁改了黑名單：寫 storage 並觸發 onChanged */
async function setBlacklistFromOtherTab(items: string[]): Promise<void> {
  await act(async () => {
    await fake.set({ settings: { ...stored(), customBlacklist: items } });
  });
  await settle();
}

function typeAndBlurBlacklist(value: string): void {
  act(() => {
    const textarea = must<HTMLTextAreaElement>('options-blacklist');
    textarea.dispatchEvent(new FocusEvent('focus'));
    textarea.value = value;
    textarea.dispatchEvent(new Event('input', { bubbles: true }));
    textarea.dispatchEvent(new FocusEvent('blur'));
  });
}

describe('T045：黑名單略過提示跨分頁重算', () => {
  it('已顯示提示時，別的分頁存了沒有短項目的黑名單 → 提示消失、textarea 同步', async () => {
    fake = installFakeChrome();
    await mount(<RedactionSection />);
    typeAndBlurBlacklist('a\nProjectFalcon');
    await settle();
    expect(must('options-blacklist-skipped').textContent).toBe('Skipped (too short): a');
    await setBlacklistFromOtherTab(['ProjectFalcon', 'AcmeCorp']);
    expect(must<HTMLTextAreaElement>('options-blacklist').value).toBe('ProjectFalcon\nAcmeCorp');
    expect(q('options-blacklist-skipped')).toBeNull();
  });

  it('已顯示提示時，別的分頁存了另一組短項目 → 提示內容依新值更新', async () => {
    fake = installFakeChrome();
    await mount(<RedactionSection />);
    typeAndBlurBlacklist('a\nProjectFalcon');
    await settle();
    expect(must('options-blacklist-skipped').textContent).toBe('Skipped (too short): a');
    await setBlacklistFromOtherTab(['x', 'AcmeCorp', 'y']);
    expect(must<HTMLTextAreaElement>('options-blacklist').value).toBe('x\nAcmeCorp\ny');
    expect(must('options-blacklist-skipped').textContent).toBe('Skipped (too short): x, y');
  });

  it('本來沒顯示提示時，別的分頁推來含短項目的黑名單 → 仍不顯示（失焦才提示）', async () => {
    fake = installFakeChrome({ customBlacklist: ['ProjectFalcon'] });
    await mount(<RedactionSection />);
    expect(q('options-blacklist-skipped')).toBeNull();
    await setBlacklistFromOtherTab(['a', 'ProjectFalcon']);
    expect(must<HTMLTextAreaElement>('options-blacklist').value).toBe('a\nProjectFalcon');
    expect(q('options-blacklist-skipped')).toBeNull();
  });
});

describe('T045：遮蔽區「已儲存 · N 項」徽章', () => {
  it('黑名單存 3 項 → Saved · 3 items；存 1 項 → Saved · 1 item；只切開關 → Saved', async () => {
    fake = installFakeChrome();
    await mount(<RedactionSection />);
    const badge = () => must('options-redaction-saved');

    typeAndBlurBlacklist('staging.mycompany.com\nProjectFalcon\nAcmeCorp');
    await settle();
    expect(stored().customBlacklist).toHaveLength(3);
    expect(badge().dataset.visible).toBe('true');
    expect(badge().textContent).toBe('Saved · 3 items');

    typeAndBlurBlacklist('ProjectFalcon');
    await settle();
    expect(stored().customBlacklist).toEqual(['ProjectFalcon']);
    expect(badge().textContent).toBe('Saved · 1 item');

    act(() => must('options-redact-pii').click());
    await settle();
    expect(stored().redactPii).toBe(false);
    expect(badge().dataset.visible).toBe('true');
    expect(badge().textContent).toBe('Saved');
  });

  it('黑名單清空成 0 項 → 維持 Saved（不顯示 0 items）', async () => {
    fake = installFakeChrome({ customBlacklist: ['ProjectFalcon'] });
    await mount(<RedactionSection />);
    typeAndBlurBlacklist('');
    await settle();
    expect(stored().customBlacklist).toEqual([]);
    expect(must('options-redaction-saved').textContent).toBe('Saved');
  });

  it('zh_TW：存 3 項 → 已儲存 · 3 項', async () => {
    setShimLocale('zh_TW');
    fake = installFakeChrome();
    await mount(<RedactionSection />);
    typeAndBlurBlacklist('staging.mycompany.com\nProjectFalcon\nAcmeCorp');
    await settle();
    expect(must('options-redaction-saved').textContent).toBe('已儲存 · 3 項');
  });
});

describe('T045：循環匯入守門', () => {
  it('settingsState.tsx、optionsUi.tsx 不匯入任何 *Section.tsx', () => {
    for (const file of ['src/options/settingsState.tsx', 'src/options/optionsUi.tsx']) {
      const source = readFileSync(resolve(import.meta.dirname, '..', file), 'utf8');
      expect(source.length, file).toBeGreaterThan(0);
      expect(source, file).not.toMatch(/from\s+['"]\.\/\w*Section(\.tsx)?['"]/);
    }
  });
});
