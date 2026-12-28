// 歡迎頁（T015）：快捷鍵實際按鍵／未設定提示、複製網址回饋、已知限制折疊、設定頁導引
import { render } from 'preact';
import { act } from 'preact/test-utils';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { installI18nShim } from '../src/dev/i18nShim.ts';
import {
  COPIED_MS,
  SHORTCUTS_URL,
  splitShortcut,
  type ShortcutMap,
} from '../src/shared/shortcuts.ts';
import {
  splitAutoHostsText,
  WelcomePage,
  type WelcomeDeps,
} from '../src/welcome/WelcomePage.tsx';

let container: HTMLElement;
let restoreI18n: () => void;

function makeDeps(shortcuts: ShortcutMap) {
  return {
    loadShortcuts: async () => shortcuts,
    openShortcutsPage: vi.fn<() => void>(),
    openOptions: vi.fn<() => void>(),
    copy: vi.fn<WelcomeDeps['copy']>(async () => 'ok'),
  } satisfies WelcomeDeps;
}

async function mount(deps: WelcomeDeps): Promise<void> {
  await act(async () => {
    render(<WelcomePage deps={deps} />, container);
  });
  // 等 loadShortcuts 的 promise 與重繪
  await act(async () => {
    await Promise.resolve();
  });
}

const q = (testId: string) => container.querySelector(`[data-testid="${testId}"]`);
const kbdTexts = (testId: string) =>
  [...(q(testId)?.querySelectorAll('kbd') ?? [])].map((el) => el.textContent);

beforeEach(() => {
  restoreI18n = installI18nShim('en');
  container = document.createElement('div');
  document.body.appendChild(container);
});

afterEach(() => {
  render(null, container);
  container.remove();
  restoreI18n();
  vi.useRealTimers();
});

describe('splitShortcut', () => {
  it.each([
    ['Ctrl+Shift+Y', ['Ctrl', 'Shift', 'Y']],
    ['Alt+Shift+E', ['Alt', 'Shift', 'E']],
    ['⇧⌘Y', ['⇧⌘Y']],
    ['Ctrl++', ['Ctrl', '+']],
    ['F9', ['F9']],
  ])('%s → %j', (input, expected) => {
    expect(splitShortcut(input)).toEqual(expected);
  });
});

describe('第 3 步快捷鍵', () => {
  it('兩個都有值：顯示實際按鍵（拆成鍵帽），沒有「未設定」與修改提示', async () => {
    await mount(
      makeDeps({ 'capture-dashcam': 'Ctrl+Shift+Y', 'toggle-manual-rec': 'Ctrl+Shift+E' }),
    );
    expect(kbdTexts('welcome-shortcut-capture-dashcam')).toEqual(['Ctrl', 'Shift', 'Y']);
    expect(kbdTexts('welcome-shortcut-toggle-manual-rec')).toEqual(['Ctrl', 'Shift', 'E']);
    expect(q('welcome-shortcut-unset')).toBeNull();
    expect(q('welcome-open-shortcuts')).toBeNull();
    expect(container.textContent).not.toContain('Not set');
  });

  it('toggle-manual-rec 為空字串：該列顯示「Not set」，出現修改連結與複製網址', async () => {
    const deps = makeDeps({ 'capture-dashcam': 'Ctrl+Shift+Y', 'toggle-manual-rec': '' });
    await mount(deps);
    // 有值的那列照常顯示按鍵
    expect(kbdTexts('welcome-shortcut-capture-dashcam')).toEqual(['Ctrl', 'Shift', 'Y']);
    const manualRow = q('welcome-shortcut-toggle-manual-rec');
    expect(manualRow?.querySelectorAll('kbd')).toHaveLength(0);
    expect(manualRow?.querySelector('[data-testid="welcome-shortcut-unset"]')?.textContent).toBe(
      'Not set',
    );
    expect(q('welcome-shortcut-capture-dashcam')?.textContent).not.toContain('Not set');

    const link = q('welcome-open-shortcuts') as HTMLButtonElement;
    expect(link.tagName).toBe('BUTTON');
    expect(link.textContent).toBe('Open shortcut settings');
    await act(async () => link.click());
    expect(deps.openShortcutsPage).toHaveBeenCalledTimes(1);
    expect(q('welcome-copy-url')?.textContent).toBe('Copy URL');
  });

  it('T042 未設定：welcome-open-shortcuts 是「Open shortcut settings」主按鈕，按下呼叫 openShortcutsPage；複製網址為無框文字連結', async () => {
    const deps = makeDeps({ 'capture-dashcam': '', 'toggle-manual-rec': 'Ctrl+Shift+E' });
    await mount(deps);
    const button = q('welcome-open-shortcuts') as HTMLButtonElement;
    expect(button.tagName).toBe('BUTTON');
    expect(button.getAttribute('type')).toBe('button');
    expect(button.textContent).toBe('Open shortcut settings');
    expect(button.className).toContain('bg-blue-600');
    expect(deps.openShortcutsPage).not.toHaveBeenCalled();
    await act(async () => button.click());
    expect(deps.openShortcutsPage).toHaveBeenCalledTimes(1);
    expect(deps.copy).not.toHaveBeenCalled();
    const copy = q('welcome-copy-url') as HTMLButtonElement;
    expect(copy.className).not.toMatch(/\bborder\b/);
    expect(copy.className).toContain('text-blue-700');
    // 提示文字不再夾帶網址字串
    expect(container.textContent).not.toContain(SHORTCUTS_URL);
  });

  it('指令不在 getAll 結果裡也當作未設定', async () => {
    await mount(makeDeps({ 'capture-dashcam': 'Ctrl+Shift+Y' }));
    expect(
      q('welcome-shortcut-toggle-manual-rec')?.querySelector(
        '[data-testid="welcome-shortcut-unset"]',
      ),
    ).not.toBeNull();
  });

  it('讀不到（null）：不顯示按鍵，也不誤報「未設定」', async () => {
    await mount(makeDeps(null));
    expect(container.querySelectorAll('kbd')).toHaveLength(0);
    expect(q('welcome-shortcut-unset')).toBeNull();
    expect(q('welcome-open-shortcuts')).toBeNull();
  });

  it('zh_TW：未設定顯示「未設定」與「複製網址」', async () => {
    restoreI18n();
    restoreI18n = installI18nShim('zh_TW');
    await mount(makeDeps({ 'capture-dashcam': '', 'toggle-manual-rec': 'Ctrl+Shift+E' }));
    expect(q('welcome-shortcut-unset')?.textContent).toBe('未設定');
    expect(q('welcome-copy-url')?.textContent).toBe('複製網址');
  });

  it('T063 zh_TW：未設定時 welcome-open-shortcuts 為「開啟快捷鍵設定」', async () => {
    restoreI18n();
    restoreI18n = installI18nShim('zh_TW');
    await mount(makeDeps({ 'capture-dashcam': '', 'toggle-manual-rec': 'Ctrl+Shift+E' }));
    expect(q('welcome-open-shortcuts')?.textContent).toBe('開啟快捷鍵設定');
  });
});

describe('T082 第 3 步截圖說明', () => {
  it.each([
    [
      'en',
      "Capturing also screenshots the visible area (turn off in Settings). Images aren't auto-redacted. Copy and paste the text first, then come back to copy the screenshot.",
      "Images aren't auto-redacted.",
    ],
    [
      'zh_TW',
      '擷取時會拍下畫面可見範圍（可在設定關閉），圖片不會自動遮蔽；先複製文字並貼上，再回來複製截圖。',
      '圖片不會自動遮蔽',
    ],
  ] as const)('%s：整句完整、隱私短句有強調，位在第 3 步內', async (locale, sentence, privacy) => {
    restoreI18n();
    restoreI18n = installI18nShim(locale);
    await mount(makeDeps(null));
    const note = q('welcome-step3-shot');
    expect(note?.textContent).toBe(sentence);
    expect(note?.querySelector('strong')?.textContent).toBe(privacy);
    expect(q('welcome-step-3')?.contains(note)).toBe(true);
  });
});

describe('splitAutoHostsText（T063）', () => {
  it('全形括號配全形：切出一段括號說明', () => {
    expect(splitAutoHostsText('a（說明）b')).toEqual(['a', '（說明）', 'b']);
  });

  it('半形括號配半形：切出一段括號說明', () => {
    expect(splitAutoHostsText('a (note) b')).toEqual(['a ', '(note)', ' b']);
  });

  it('全形左括號配半形右括號：不切出括號段', () => {
    expect(splitAutoHostsText('a（混用)b')).toEqual(['a（混用)b']);
  });

  it('主機名標記各自成段', () => {
    expect(splitAutoHostsText('\u0001 和 \u0002（x）')).toEqual(['\u0001', ' 和 ', '\u0002', '（x）']);
  });
});

describe('複製網址', () => {
  it(`成功：複製 ${SHORTCUTS_URL}，顯示 Copied，${COPIED_MS}ms 後復原`, async () => {
    vi.useFakeTimers();
    const deps = makeDeps({ 'capture-dashcam': 'Ctrl+Shift+Y', 'toggle-manual-rec': '' });
    await mount(deps);
    const button = q('welcome-copy-url') as HTMLButtonElement;
    await act(async () => {
      button.click();
      await Promise.resolve();
    });
    expect(deps.copy).toHaveBeenCalledWith(SHORTCUTS_URL);
    expect(button.textContent).toBe('Copied');
    expect(button.className).toContain('bg-emerald-50');
    await act(async () => {
      vi.advanceTimersByTime(COPIED_MS - 1);
    });
    expect(button.textContent).toBe('Copied');
    await act(async () => {
      vi.advanceTimersByTime(1);
    });
    expect(button.textContent).toBe('Copy URL');
    expect(button.className).not.toContain('bg-emerald-50');
  });

  it('失敗：不顯示 Copied', async () => {
    const deps = makeDeps({ 'capture-dashcam': 'Ctrl+Shift+Y', 'toggle-manual-rec': '' });
    deps.copy.mockResolvedValue('failed');
    await mount(deps);
    const button = q('welcome-copy-url') as HTMLButtonElement;
    await act(async () => {
      button.click();
      await Promise.resolve();
    });
    expect(button.textContent).toBe('Copy URL');
  });
});

describe('其他區塊', () => {
  it('第 2 步：localhost 與 127.0.0.1 以 inline code 呈現，文字完整', async () => {
    await mount(makeDeps(null));
    const step2 = q('welcome-step-2');
    const codes = [...(step2?.querySelectorAll('code') ?? [])].map((el) => el.textContent);
    expect(codes).toEqual(['localhost', '127.0.0.1']);
    expect(step2?.textContent).toContain(
      'Dashcam is already on for localhost and 127.0.0.1 (like a car dashcam, it keeps the last 60 seconds in the background).',
    );
    expect(step2?.textContent).not.toMatch(/[\u0001\u0002]/);
  });

  it('T042 第 2 步：含綠點提示、Dashcam 括號說明降階，沒有徽章元素', async () => {
    await mount(makeDeps(null));
    const step2 = q('welcome-step-2');
    // 綠點提示：文字＋句首示意綠點（與 Popup 記錄中綠點同規格）
    const dot = q('welcome-step2-dot');
    expect(dot?.textContent).toBe(
      'A green dot on the BugPack icon means this tab is being recorded.',
    );
    expect(dot?.querySelector('.bg-emerald-600.rounded-full')).not.toBeNull();
    // 括號說明包成較淡的 span，主句 textContent 不變
    expect(q('welcome-step2-aside')?.textContent).toBe(
      '(like a car dashcam, it keeps the last 60 seconds in the background)',
    );
    expect(q('welcome-step2-aside')?.className).toContain('text-slate-600');
    // 徽章拿掉：標題列只剩編號與標題，全頁沒有 Start here
    expect(step2?.querySelector('h2')?.parentElement?.children).toHaveLength(2);
    expect(container.textContent).not.toContain('Start here');
  });

  it('T042 第 2 步 zh_TW：Dashcam 首次出現即附「行車記錄器」說明，沒有「最重要」', async () => {
    restoreI18n();
    restoreI18n = installI18nShim('zh_TW');
    await mount(makeDeps(null));
    const text = q('welcome-step-2')?.textContent ?? '';
    expect(text).toContain(
      'localhost 和 127.0.0.1 已自動開啟 Dashcam（像行車記錄器一樣，在背景保留最近 60 秒）。',
    );
    expect(q('welcome-step2-aside')?.textContent).toBe(
      '（像行車記錄器一樣，在背景保留最近 60 秒）',
    );
    expect(q('welcome-step2-dot')?.textContent).toBe(
      'BugPack 圖示出現綠點，就代表這個分頁正在記錄。',
    );
    expect(container.textContent).not.toContain('最重要');
  });

  it('已知限制：預設收合，點了展開 6 條（aria-expanded／aria-controls 對應）', async () => {
    await mount(makeDeps(null));
    const toggle = q('welcome-limits-toggle') as HTMLButtonElement;
    expect(toggle.getAttribute('aria-expanded')).toBe('false');
    // T039：收合時區塊不渲染，aria-controls 不可指向不存在的 id
    expect(toggle.getAttribute('aria-controls')).toBeNull();
    expect(container.querySelector('#welcome-limits')).toBeNull();
    await act(async () => toggle.click());
    expect(toggle.getAttribute('aria-expanded')).toBe('true');
    expect(toggle.getAttribute('aria-controls')).toBe('welcome-limits');
    expect(container.querySelector('#welcome-limits')).not.toBeNull();
    const items = container.querySelectorAll('#welcome-limits li');
    expect(items).toHaveLength(6);
    expect(items[0]?.textContent).toBe(
      'Manual recording: only events after you start it are captured.',
    );
    await act(async () => toggle.click());
    expect(container.querySelector('#welcome-limits')).toBeNull();
    // T048：再收合後 aria-controls 也要拿掉（區塊已不渲染）
    expect(toggle.getAttribute('aria-expanded')).toBe('false');
    expect(toggle.getAttribute('aria-controls')).toBeNull();
  });

  it('T048 第 2 步 en：重新整理提示用「Reload」（與 Chrome 用語一致），不用「Refresh」', async () => {
    await mount(makeDeps(null));
    const text = q('welcome-step-2')?.textContent ?? '';
    expect(text).toContain(
      'Tabs that were already open are recorded too. Reload them once to capture everything from the start.',
    );
    expect(text).not.toMatch(/refresh/i);
  });

  it('設定頁導引按鈕呼叫 openOptions；明確傳空隱私網址時頁面沒有隱私或捐款連結', async () => {
    const deps = { ...makeDeps(null), privacyUrl: '' };
    await mount(deps);
    await act(async () => (q('welcome-open-options') as HTMLButtonElement).click());
    expect(deps.openOptions).toHaveBeenCalledTimes(1);
    expect(container.textContent).not.toMatch(/privacy|donat/i);
    expect(container.querySelectorAll('a')).toHaveLength(0);
  });
});

describe('T050 隱私連結', () => {
  it('注入 privacyUrl：頁尾第 2 列出現隱私連結（新分頁開啟），沒有捐款字樣', async () => {
    await mount({ ...makeDeps(null), privacyUrl: 'https://example.com/privacy' });
    const link = q('welcome-privacy-link') as HTMLAnchorElement | null;
    expect(link).not.toBeNull();
    expect(link?.getAttribute('href')).toBe('https://example.com/privacy');
    expect(link?.getAttribute('target')).toBe('_blank');
    expect(link?.getAttribute('rel')).toBe('noopener');
    expect(link?.textContent).toBe('Privacy policy');
    // 與「已知限制」同一列
    expect(link?.parentElement).toBe(q('welcome-limits-toggle')?.parentElement);
    expect(container.querySelector('footer')?.contains(link ?? null)).toBe(true);
    expect(container.querySelectorAll('a')).toHaveLength(1);
    expect(container.textContent).not.toMatch(/donat|paypal|ko-fi|coffee/i);
  });

  it('zh_TW：文案「隱私權政策」', async () => {
    restoreI18n();
    restoreI18n = installI18nShim('zh_TW');
    await mount({ ...makeDeps(null), privacyUrl: 'https://example.com/privacy' });
    expect(q('welcome-privacy-link')?.textContent).toBe('隱私權政策');
  });

  it('T069：不傳 privacyUrl 時連結指向真實隱私頁，沒有捐款字樣與 TODO_', async () => {
    await mount(makeDeps(null));
    const link = q('welcome-privacy-link') as HTMLAnchorElement | null;
    expect(link?.getAttribute('href')).toBe(
      'https://github.com/ourtrophy/bugpack/blob/main/PRIVACY.md',
    );
    expect(link?.getAttribute('target')).toBe('_blank');
    expect(link?.getAttribute('rel')).toBe('noopener');
    expect(container.querySelectorAll('a')).toHaveLength(1);
    expect(container.textContent).not.toMatch(/donat|paypal|ko-fi|coffee/i);
    expect(container.textContent).not.toContain('TODO_');
  });

  it('明確傳空字串（含只有空白）：不渲染隱私連結', async () => {
    await mount({ ...makeDeps(null), privacyUrl: '   ' });
    expect(q('welcome-privacy-link')).toBeNull();
    render(null, container);
    await mount({ ...makeDeps(null), privacyUrl: '' });
    expect(q('welcome-privacy-link')).toBeNull();
    expect(container.querySelectorAll('a')).toHaveLength(0);
    expect(container.textContent).not.toContain('TODO_');
    expect(container.querySelectorAll('[href*="TODO_"]')).toHaveLength(0);
  });
});
