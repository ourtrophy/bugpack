// Drawer：計時（打包中 300ms、已複製 2000ms）、XSS 純文字、E1／E2／E3、Esc 關閉
import { act } from 'preact/test-utils';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  Drawer,
  isCloseKey,
  splitRedactionTags,
  stepRedaction,
  type DrawerProps,
} from '../src/content/ui/Drawer.tsx';
import { installKeyGuard } from '../src/content/ui/keyGuard.ts';
import { mountRoot, type MountedRoot } from '../src/content/ui/mountRoot.ts';
import { installI18nShim } from '../src/dev/i18nShim.ts';
import enDrawer from '../src/locales/en/drawer.json';
import zhDrawer from '../src/locales/zh_TW/drawer.json';
import { DEFAULT_SETTINGS, type BugPackPayload, type TimelineEvent } from '../src/types/index.ts';
import { buildPayload } from '../src/core/pipeline.ts';
import { REDACTION_KINDS } from '../src/core/redactionRules.ts';

const XSS = '<img src=x onerror=alert(1)>';
const MARKDOWN = `## Bug Report\nError: ${XSS}\nend`;

const ERROR_EVENT: TimelineEvent = {
  id: 'e1',
  type: 'console',
  timestamp: 1,
  level: 'error',
  message: `boom ${XSS}`,
  count: 1,
};
const CLICK_EVENT: TimelineEvent = {
  id: 'c1',
  type: 'click',
  timestamp: 0,
  selector: 'button',
  text: XSS,
};

function makePayload(overrides: Partial<BugPackPayload> = {}): BugPackPayload {
  return {
    url: 'http://localhost:3000/x',
    viewport: '1280x800',
    userAgent: 'test',
    mode: 'dashcam',
    durationSec: 15,
    userNote: XSS,
    promptPreset: 'generic',
    events: [CLICK_EVENT, ERROR_EVENT],
    redactionSummary: { totalRedacted: 0, breakdown: {} },
    estimatedTokens: 1850,
    lateInjection: false,
    notCaptured: [XSS],
    dropped: { quota: 0, expired: 0 },
    ...overrides,
  };
}

let root: MountedRoot;
let restoreI18n: () => void;

function renderDrawer(props: Partial<DrawerProps> = {}) {
  const full: DrawerProps = {
    state: 'ready',
    payload: makePayload(),
    markdown: MARKDOWN,
    onClose: vi.fn(),
    onPresetChange: vi.fn(),
    onNoteChange: vi.fn(),
    ...props,
  };
  act(() => root.render(<Drawer {...full} />));
  return full;
}

function q(testId: string): HTMLElement | null {
  return root.shadowRoot.querySelector<HTMLElement>(`[data-testid="${testId}"]`);
}

function copyButtonText(): string {
  return q('bp-copy')?.textContent ?? '';
}

function setClipboard(writeText: () => Promise<void>): void {
  Object.defineProperty(navigator, 'clipboard', { configurable: true, get: () => ({ writeText }) });
}

function setExecCommand(result: boolean): void {
  Object.defineProperty(document, 'execCommand', {
    configurable: true,
    writable: true,
    value: () => result,
  });
}

async function clickCopy(): Promise<void> {
  await act(async () => {
    q('bp-copy')?.click();
    await vi.advanceTimersByTimeAsync(0);
  });
}

beforeEach(() => {
  vi.useFakeTimers();
  restoreI18n = installI18nShim();
  root = mountRoot();
});

afterEach(() => {
  act(() => root.destroy());
  restoreI18n();
  vi.useRealTimers();
});

describe('mountRoot', () => {
  it('在 <html> 下建 <bugpack-root>，open shadow root，樣式走 adoptedStyleSheets', () => {
    expect(root.host.tagName.toLowerCase()).toBe('bugpack-root');
    expect(root.host.parentElement).toBe(document.documentElement);
    expect(root.host.shadowRoot).toBe(root.shadowRoot);
    expect(root.shadowRoot.adoptedStyleSheets.length).toBe(1);
    expect(root.shadowRoot.querySelector('style')).toBeNull();
  });

  it('destroy 後宿主元素移除', () => {
    renderDrawer();
    act(() => root.destroy());
    expect(document.querySelector('bugpack-root')).toBeNull();
  });
});

describe('打包中', () => {
  it('299ms 不出現、301ms 出現', () => {
    renderDrawer({ state: 'packing', payload: undefined, markdown: undefined });
    act(() => {
      vi.advanceTimersByTime(299);
    });
    expect(root.shadowRoot.textContent).not.toContain('Packing & redacting timeline');
    expect(q('bp-state')).toBeNull();
    act(() => {
      vi.advanceTimersByTime(2);
    });
    expect(root.shadowRoot.textContent).toContain('Packing & redacting timeline');
    expect(q('bp-state')?.dataset.state).toBe('packing');
  });

  it('300ms 內就打包完成：不會閃出打包中畫面', () => {
    const props = renderDrawer({ state: 'packing', payload: undefined, markdown: undefined });
    act(() => {
      vi.advanceTimersByTime(200);
    });
    renderDrawer({ ...props, state: 'ready', payload: makePayload(), markdown: MARKDOWN });
    act(() => {
      vi.advanceTimersByTime(500);
    });
    expect(root.shadowRoot.textContent).not.toContain('Packing & redacting timeline');
    expect(q('bp-state')?.dataset.state).toBe('ready');
  });
});

describe('已複製', () => {
  it('「已複製」在 1999ms 仍在，之後恢復', async () => {
    setClipboard(() => Promise.resolve());
    renderDrawer();
    expect(copyButtonText()).toBe('Copy for AI');
    await clickCopy();
    expect(copyButtonText()).toBe('Copied — paste into Claude Code, Cursor, or Windsurf');
    act(() => {
      vi.advanceTimersByTime(1999);
    });
    expect(copyButtonText()).toBe('Copied — paste into Claude Code, Cursor, or Windsurf');
    act(() => {
      vi.advanceTimersByTime(2);
    });
    expect(copyButtonText()).toBe('Copy for AI');
  });
});

describe('T030：圖示筆畫屬性是瀏覽器認得的 kebab-case', () => {
  it('勾號（已複製）：stroke-width 1.75 蓋掉 ICON_BASE 的 1.5，DOM 上沒有 camelCase 屬性', async () => {
    setClipboard(() => Promise.resolve());
    renderDrawer();
    await clickCopy();
    const svg = q('bp-copy')!.querySelector('svg')!;
    expect(svg.querySelector('path')!.getAttribute('d')).toBe('M3.5 8.5l3 3 6-6.5');
    expect(svg.getAttribute('stroke-width')).toBe('1.75');
    expect(svg.getAttribute('stroke-linecap')).toBe('round');
    expect(svg.hasAttribute('strokeWidth')).toBe(false);
    expect(svg.hasAttribute('strokewidth')).toBe(false);
  });

  it('打包中 spinner：stroke-width 1.75，底軌 circle 有 stroke-opacity="0.25"', () => {
    renderDrawer({ state: 'packing', payload: undefined, markdown: undefined });
    act(() => {
      vi.advanceTimersByTime(301);
    });
    const svg = root.shadowRoot.querySelector('svg.animate-spin')!;
    expect(svg.getAttribute('stroke-width')).toBe('1.75');
    expect(svg.hasAttribute('strokeWidth')).toBe(false);
    const circle = svg.querySelector('circle')!;
    expect(circle.getAttribute('stroke-opacity')).toBe('0.25');
    expect(circle.hasAttribute('strokeOpacity')).toBe(false);
  });
});

describe('XSS：宿主字串一律純文字', () => {
  it('payload 與全文含 <img onerror> 時 shadowRoot 內沒有 img，文字原樣出現', () => {
    renderDrawer();
    // 展開已知限制（notCaptured 含 XSS 字串）
    act(() => q('bp-limits-toggle')?.click());
    expect((q('bp-note') as HTMLInputElement).value).toBe(XSS);
    expect(root.shadowRoot.textContent).toContain(`Not captured: ${XSS}`);
    act(() => q('bp-fulltext')?.click());
    const pre = q('bp-pre');
    expect(pre?.textContent).toBe(MARKDOWN);
    expect(root.shadowRoot.querySelectorAll('img').length).toBe(0);
    expect(document.querySelectorAll('img').length).toBe(0);
  });
});

describe('空狀態與複製失敗', () => {
  it('E1：有事件但沒有錯誤，主按鈕可用', () => {
    renderDrawer({ payload: makePayload({ events: [CLICK_EVENT] }) });
    expect(q('bp-state')?.dataset.state).toBe('e1');
    expect(root.shadowRoot.textContent).toContain('No console errors or failed APIs captured');
    expect((q('bp-copy') as HTMLButtonElement).disabled).toBe(false);
  });

  it('E2：0 個事件，提示重新載入與手動錄製，主按鈕停用、沒有錄製按鈕', () => {
    renderDrawer({ payload: makePayload({ events: [] }), manualShortcut: 'Ctrl+Shift+E' });
    expect(q('bp-state')?.dataset.state).toBe('e2');
    const text = root.shadowRoot.textContent ?? '';
    expect(text).toContain('No events recorded in this window');
    expect(text).toContain('Reloading the page clears the record');
    // T026 核准的斷言變更：原本斷言寫死的舊預設鍵，改為斷言傳入的實際按鍵
    expect(q('bp-manual-hint')?.textContent).toBe('Or press Ctrl+Shift+E to start manual recording.');
    expect((q('bp-copy') as HTMLButtonElement).disabled).toBe(true);
  });

  it('手動錄製提示（T026）：顯示傳入的實際按鍵；空字串整句換成「尚未設定」；未知時不顯示提示', () => {
    // E1：實際按鍵（使用者自訂過）
    renderDrawer({ payload: makePayload({ events: [CLICK_EVENT] }), manualShortcut: 'Alt+Shift+M' });
    expect(q('bp-state')?.dataset.state).toBe('e1');
    expect(q('bp-manual-hint')?.textContent).toBe(
      'Tip: start manual recording (Alt+Shift+M) and reproduce it once more.',
    );
    // E1：未指派（getAll 回空字串）
    renderDrawer({ payload: makePayload({ events: [CLICK_EVENT] }), manualShortcut: '' });
    expect(q('bp-manual-hint')?.textContent).toBe('Manual recording shortcut is not set. Another extension may already use this key — set it at chrome://extensions/shortcuts.');
    // E2：未指派
    renderDrawer({ payload: makePayload({ events: [] }), manualShortcut: '' });
    expect(q('bp-state')?.dataset.state).toBe('e2');
    expect(q('bp-manual-hint')?.textContent).toBe('Manual recording shortcut is not set. Another extension may already use this key — set it at chrome://extensions/shortcuts.');
    // 未知（查詢失敗或還沒取到）：抽屜照常開，只是不顯示按鍵提示
    renderDrawer({ payload: makePayload({ events: [] }) });
    expect(q('bp-state')?.dataset.state).toBe('e2');
    expect(q('bp-manual-hint')).toBeNull();
    expect(root.shadowRoot.textContent).toContain('No events recorded in this window');
  });

  it('正常狀態：標題列寫實際秒數、遮蔽 0 處顯示 No sensitive data detected', () => {
    renderDrawer({ payload: makePayload({ durationSec: 15 }) });
    const text = root.shadowRoot.textContent ?? '';
    expect(text).toContain('Last 15 seconds');
    expect(text).toContain('No sensitive data detected');
    expect(text).toContain('Please review before sending');
    expect(text).toContain('~1,850 tokens');
  });

  it('E3：兩種複製都失敗 → 切到全文、全選、顯示 Ctrl+C 提示與 Download .md', async () => {
    setClipboard(() => Promise.reject(new Error('denied')));
    setExecCommand(false);
    renderDrawer();
    await clickCopy();
    expect(q('bp-state')?.dataset.state).toBe('e3');
    expect(q('bp-copy-failed')?.textContent).toContain('Ctrl+C');
    expect(q('bp-download')?.textContent).toBe('Download .md');
    expect(q('bp-pre')?.textContent).toBe(MARKDOWN);
    expect(window.getSelection()?.toString()).toBe(MARKDOWN);
    expect(document.body.querySelectorAll('textarea').length).toBe(0);
  });
});

describe('關閉與表單', () => {
  it('右上角關閉與 Esc 都呼叫 onClose', () => {
    const props = renderDrawer();
    act(() => q('bp-close')?.click());
    expect(props.onClose).toHaveBeenCalledTimes(1);
    act(() => {
      q('bp-note')?.dispatchEvent(
        new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, composed: true }),
      );
    });
    expect(props.onClose).toHaveBeenCalledTimes(2);
  });

  it('備註與 Prompt 範本變更會通知外部', () => {
    const props = renderDrawer();
    const input = q('bp-note') as HTMLInputElement;
    act(() => {
      input.value = 'blank page';
      input.dispatchEvent(new Event('input', { bubbles: true }));
    });
    expect(props.onNoteChange).toHaveBeenCalledWith('blank page');
    const select = q('bp-preset') as HTMLSelectElement;
    act(() => {
      select.value = 'backend';
      select.dispatchEvent(new Event('change', { bubbles: true }));
    });
    expect(props.onPresetChange).toHaveBeenCalledWith('backend');
  });
});

describe('退件1：焦點與 Esc', () => {
  function escape(target: EventTarget | null | undefined, init: KeyboardEventInit = {}) {
    act(() => {
      target?.dispatchEvent(
        new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, composed: true, ...init }),
      );
    });
  }

  it('剛渲染、還沒點任何東西：焦點已在抽屜內，按 Esc 會關閉', () => {
    const props = renderDrawer();
    const active = root.shadowRoot.activeElement;
    expect(active).toBe(q('bp-state'));
    escape(active);
    expect(props.onClose).toHaveBeenCalledTimes(1);
  });

  it('打包中畫面出現時焦點也移進抽屜', () => {
    renderDrawer({ state: 'packing', payload: undefined, markdown: undefined });
    act(() => {
      vi.advanceTimersByTime(301);
    });
    expect(root.shadowRoot.activeElement).toBe(q('bp-state'));
  });

  it('輸入法組字中的 Esc 不關閉', () => {
    const props = renderDrawer();
    escape(q('bp-note'), { isComposing: true });
    expect(props.onClose).not.toHaveBeenCalled();
    expect(isCloseKey(new KeyboardEvent('keydown', { key: 'Escape', isComposing: true }))).toBe(
      false,
    );
  });

  it('搭配 installKeyGuard：按 Esc 只關閉 1 次', () => {
    const props = renderDrawer();
    const uninstall = installKeyGuard(() => root.host, {
      onGuardedKey: (event) => {
        if (isCloseKey(event)) props.onClose();
      },
    });
    try {
      escape(root.shadowRoot.activeElement);
      expect(props.onClose).toHaveBeenCalledTimes(1);
    } finally {
      uninstall();
    }
  });

  it('E3 時焦點留在 <pre>，不被抽屜搶走', async () => {
    setClipboard(() => Promise.reject(new Error('denied')));
    setExecCommand(false);
    renderDrawer();
    await clickCopy();
    expect(root.shadowRoot.activeElement).toBe(q('bp-pre'));
  });
});

describe('退件1：狀態修正', () => {
  it('E3 按 Back to summary：紅卡隱藏「已選取」提示，保留標題與 Download', async () => {
    setClipboard(() => Promise.reject(new Error('denied')));
    setExecCommand(false);
    renderDrawer();
    await clickCopy();
    act(() => q('bp-back')?.click());
    const card = q('bp-copy-failed');
    expect(card?.textContent).toContain('Could not copy automatically.');
    expect(card?.textContent).not.toContain('Ctrl+C');
    expect(card?.textContent).not.toContain('selected above');
    expect(q('bp-download')).not.toBeNull();
    // 再回到全文，提示重新出現
    act(() => q('bp-fulltext')?.click());
    expect(q('bp-copy-failed')?.textContent).toContain('Ctrl+C');
  });

  it('payload 換成新物件但備註相同：不蓋掉使用者正在打的字；備註真的變了才同步', () => {
    const props = renderDrawer();
    const input = q('bp-note') as HTMLInputElement;
    act(() => {
      input.value = 'typing…';
      input.dispatchEvent(new Event('input', { bubbles: true }));
    });
    renderDrawer({ ...props, payload: makePayload() });
    expect((q('bp-note') as HTMLInputElement).value).toBe('typing…');
    renderDrawer({ ...props, payload: makePayload({ userNote: 'new note' }) });
    expect((q('bp-note') as HTMLInputElement).value).toBe('new note');
  });

  it('回到打包中（重新打包）後，E3／全文狀態重設', async () => {
    setClipboard(() => Promise.reject(new Error('denied')));
    setExecCommand(false);
    const props = renderDrawer();
    await clickCopy();
    expect(q('bp-state')?.dataset.state).toBe('e3');
    renderDrawer({ ...props, state: 'packing' });
    act(() => {
      vi.advanceTimersByTime(100);
    });
    renderDrawer({ ...props, state: 'ready' });
    expect(q('bp-state')?.dataset.state).toBe('ready');
    expect(q('bp-copy-failed')).toBeNull();
    expect(q('bp-pre')).toBeNull();
  });

  it('copyText 等待中抽屜被卸載：回來後不再設計時器（不 setState）', async () => {
    let resolveWrite: () => void = () => {};
    setClipboard(() => new Promise<void>((resolve) => (resolveWrite = resolve)));
    renderDrawer();
    act(() => q('bp-copy')?.click());
    act(() => root.render(null));
    await act(async () => {
      resolveWrite();
      await vi.advanceTimersByTimeAsync(0);
    });
    expect(vi.getTimerCount()).toBe(0);
  });

  it('E2（沒有全文）時不顯示 View full text', () => {
    renderDrawer({ payload: makePayload({ events: [] }), markdown: '' });
    expect(q('bp-fulltext')).toBeNull();
    renderDrawer({ payload: makePayload(), markdown: MARKDOWN });
    expect(q('bp-fulltext')).not.toBeNull();
  });
});

// ── T009：遮蔽標籤、上一處／下一處、焦點修正（只追加） ──

const TAGGED = `[REDACTED_JWT] start\nurl ?token=[REDACTED_PARAM] ${XSS}\n"pw":"[REDACTED_FIELD]"\nend [[REDACTED_EMAIL]]`;

function marks(): HTMLElement[] {
  return Array.from(root.shadowRoot.querySelectorAll<HTMLElement>('[data-testid="bp-mark"]'));
}

describe('T009：全文遮蔽標籤', () => {
  it('splitRedactionTags 串回去等於原文，奇數位是標籤', () => {
    const parts = splitRedactionTags(TAGGED);
    expect(parts.join('')).toBe(TAGGED);
    expect(parts.filter((_, i) => i % 2 === 1)).toEqual([
      '[REDACTED_JWT]',
      '[REDACTED_PARAM]',
      '[REDACTED_FIELD]',
      '[REDACTED_EMAIL]',
    ]);
  });

  it('標籤包成 <mark>、其餘是文字節點；pre.textContent 等於 markdown，XSS 仍是純文字', () => {
    renderDrawer({ markdown: TAGGED });
    act(() => q('bp-fulltext')?.click());
    const pre = q('bp-pre') as HTMLElement;
    expect(pre.textContent).toBe(TAGGED);
    expect(marks().map((m) => m.textContent)).toEqual([
      '[REDACTED_JWT]',
      '[REDACTED_PARAM]',
      '[REDACTED_FIELD]',
      '[REDACTED_EMAIL]',
    ]);
    expect(pre.querySelector('img')).toBeNull();
    // <mark> 以外只有文字節點
    for (const node of Array.from(pre.childNodes)) {
      if (node.nodeType !== Node.TEXT_NODE) expect((node as Element).tagName).toBe('MARK');
    }
    // 兩態共用 inline／字重，不用 inline-block／border
    for (const m of marks()) {
      expect(m.className).toContain('inline');
      expect(m.className).toContain('font-semibold');
      expect(m.className).not.toContain('inline-block');
      expect(m.className).not.toMatch(/(^|\s)border/);
    }
  });

  it('導覽：初始 – / N；下一處兩次 2 / N；最後一處再下一處回 1 / N；起點按上一處到 N / N', () => {
    renderDrawer({ markdown: TAGGED });
    act(() => q('bp-fulltext')?.click());
    expect(q('bp-nav-status')?.textContent).toBe('4 redactions');
    expect(q('bp-nav-count')?.textContent).toBe('– / 4');
    expect(root.shadowRoot.querySelector('[data-active="true"]')).toBeNull();

    act(() => q('bp-nav-next')?.click());
    act(() => q('bp-nav-next')?.click());
    expect(q('bp-nav-count')?.textContent).toBe('2 / 4');
    const active = root.shadowRoot.querySelectorAll('[data-active="true"]');
    expect(active).toHaveLength(1);
    expect(active[0]).toBe(marks()[1]);
    expect(q('bp-pre')?.textContent).toBe(TAGGED);

    act(() => q('bp-nav-next')?.click());
    act(() => q('bp-nav-next')?.click());
    expect(q('bp-nav-count')?.textContent).toBe('4 / 4');
    act(() => q('bp-nav-next')?.click());
    expect(q('bp-nav-count')?.textContent).toBe('1 / 4');
    act(() => q('bp-nav-prev')?.click());
    expect(q('bp-nav-count')?.textContent).toBe('4 / 4');

    // 返回再進來：回到尚未定位
    act(() => q('bp-back')?.click());
    act(() => q('bp-fulltext')?.click());
    expect(q('bp-nav-count')?.textContent).toBe('– / 4');
    act(() => q('bp-nav-prev')?.click());
    expect(q('bp-nav-count')?.textContent).toBe('4 / 4');
  });

  it('stepRedaction 邊界', () => {
    expect(stepRedaction(-1, 3, 1)).toBe(0);
    expect(stepRedaction(2, 3, 1)).toBe(0);
    expect(stepRedaction(-1, 3, -1)).toBe(2);
    expect(stepRedaction(0, 3, -1)).toBe(2);
    expect(stepRedaction(1, 3, -1)).toBe(0);
    expect(stepRedaction(-1, 0, 1)).toBe(-1);
  });

  it('單數與 0 處：1 redaction；沒有遮蔽時只顯示 No sensitive data detected，不渲染按鈕與計數', () => {
    renderDrawer({ markdown: 'only [REDACTED_JWT] here' });
    act(() => q('bp-fulltext')?.click());
    expect(q('bp-nav-status')?.textContent).toBe('1 redaction');
    act(() => q('bp-back')?.click());

    renderDrawer({ markdown: MARKDOWN });
    act(() => q('bp-fulltext')?.click());
    expect(q('bp-nav-status')?.textContent).toBe('No sensitive data detected');
    expect(q('bp-nav-prev')).toBeNull();
    expect(q('bp-nav-next')).toBeNull();
    expect(q('bp-nav-count')).toBeNull();
    expect(q('bp-nav')?.textContent).not.toContain('0 / 0');
  });

  it('摘要數值不用等寬字型，改 tabular-nums', () => {
    renderDrawer();
    const summary = q('bp-summary') as HTMLElement;
    expect(summary.querySelector('.bp-font-mono')).toBeNull();
    expect(summary.querySelectorAll('.tabular-nums').length).toBeGreaterThan(0);
  });
});

describe('T061：摘要的疑似業務錯誤列', () => {
  // HTTP 200 但回應內容像錯誤：isFailed 仍為 false
  const SUSPECTED_EVENT: TimelineEvent = {
    id: 'n1',
    type: 'network',
    timestamp: 2,
    method: 'POST',
    url: 'http://localhost:3000/api/order',
    status: 200,
    durationMs: 12,
    isFailed: false,
    suspectedBusinessError: true,
    businessCode: 'E1001',
  };

  /** 摘要卡上半部（Captured 下方）的列，不含分隔線下的 token 列 */
  function summaryRows(): HTMLElement[] {
    const list = q('bp-summary')?.querySelector('.space-y-1\\.5');
    return Array.from(list?.children ?? []) as HTMLElement[];
  }

  it('只有 1 筆疑似＋1 筆點擊：不是 E1，摘要多一列 Suspected business errors，值 1', () => {
    renderDrawer({ payload: makePayload({ events: [CLICK_EVENT, SUSPECTED_EVENT] }) });
    expect(q('bp-state')?.dataset.state).toBe('ready');
    expect(root.shadowRoot.textContent).not.toContain('No console errors or failed APIs captured');
    const row = q('bp-summary-suspected') as HTMLElement;
    expect(row).not.toBeNull();
    expect(row.textContent).toBe('Suspected business errors1');
    expect(row.lastElementChild?.textContent).toBe('1');
    // 位置：Failed APIs 正下方、User actions 正上方
    const rows = summaryRows();
    expect(rows.length).toBe(4);
    expect(rows[1]?.textContent).toContain('Failed APIs');
    expect(rows[2]).toBe(row);
    expect(rows[3]?.textContent).toContain('User actions');
    // 美術指示：琥珀、不用紅色與等寬字型
    expect(row.className).toContain('bg-amber-50');
    expect(row.className).not.toMatch(/red-/);
    expect(row.querySelector('.bp-font-mono')).toBeNull();
  });

  it('沒有疑似時摘要沒有該列，列數與既有相同（3 列）', () => {
    renderDrawer({ payload: makePayload({ events: [CLICK_EVENT, ERROR_EVENT] }) });
    expect(q('bp-summary-suspected')).toBeNull();
    expect(summaryRows().length).toBe(3);
    expect(q('bp-summary')?.textContent).not.toContain('Suspected business errors');
    // E1 情境也沒有該列
    renderDrawer({ payload: makePayload({ events: [CLICK_EVENT] }) });
    expect(q('bp-state')?.dataset.state).toBe('e1');
    expect(q('bp-summary-suspected')).toBeNull();
    expect(summaryRows().length).toBe(3);
  });

  it('疑似＋isFailed: true 的同一事件（偽造）不重複計：只算失敗的 API', () => {
    const forged: TimelineEvent = { ...SUSPECTED_EVENT, id: 'n2', status: 500, isFailed: true };
    renderDrawer({ payload: makePayload({ events: [CLICK_EVENT, forged] }) });
    expect(q('bp-summary-suspected')).toBeNull();
    const rows = summaryRows();
    expect(rows.length).toBe(3);
    expect(rows[1]?.textContent).toBe('Failed APIs1');
    expect(q('bp-state')?.dataset.state).toBe('ready');
  });

  it('疑似但 aborted 的事件不計；多筆疑似計數正確', () => {
    const aborted: TimelineEvent = { ...SUSPECTED_EVENT, id: 'n3', aborted: true };
    renderDrawer({ payload: makePayload({ events: [CLICK_EVENT, aborted] }) });
    expect(q('bp-summary-suspected')).toBeNull();
    expect(q('bp-state')?.dataset.state).toBe('e1');
    renderDrawer({
      payload: makePayload({
        events: [CLICK_EVENT, SUSPECTED_EVENT, { ...SUSPECTED_EVENT, id: 'n4' }],
      }),
    });
    expect(q('bp-summary-suspected')?.lastElementChild?.textContent).toBe('2');
  });

  it('語系：en 與 zh_TW 都有 drawerSuspectedBusinessErrors', () => {
    expect(enDrawer.drawerSuspectedBusinessErrors.message).toBe('Suspected business errors');
    expect(zhDrawer.drawerSuspectedBusinessErrors.message).toBe('疑似業務錯誤');
  });
});

describe('T009：導覽與摘要同一口徑（D003 第 9 項）', () => {
  it('備註行的標籤字樣與未知種類 [REDACTED_FOO] 不加 <mark>、不計數；總數＝totalRedacted', () => {
    const { payload, markdown } = buildPayload(
      [
        {
          id: 'f1',
          type: 'network',
          timestamp: 1,
          method: 'GET',
          url: 'http://localhost:3000/api/x?token=abc123',
          status: 500,
          durationMs: 1,
          isFailed: true,
          failureKind: 'http',
          responseBody: 'odd [REDACTED_FOO] value',
        },
      ],
      {
        url: 'http://localhost:3000/',
        viewport: '1x1',
        userAgent: 'UA',
        mode: 'dashcam',
        durationSec: 1,
        userNote: 'I saw [REDACTED_EMAIL]',
        lateInjection: false,
        notCaptured: [],
        dropped: { quota: 0, expired: 0 },
      },
      DEFAULT_SETTINGS,
    );
    renderDrawer({ payload, markdown });
    act(() => q('bp-fulltext')?.click());
    const total = payload.redactionSummary.totalRedacted;
    expect(total).toBe(1);
    expect(q('bp-nav')?.dataset.total).toBe(String(total));
    expect(marks().map((m) => m.textContent)).toEqual(['[REDACTED_PARAM]']);
    expect(q('bp-pre')?.textContent).toBe(markdown);
    act(() => q('bp-back')?.click());
    expect(q('bp-redaction')?.textContent).toContain('Auto-redacted: 1 redaction');
  });
});

describe('T009：E3 之後主動切換全文的焦點（第 1 輪退件第 4 點）', () => {
  it('E3 → Back → View full text：焦點在 Back，不被 <pre> 搶走；再一次複製失敗才回到 <pre>', async () => {
    setClipboard(() => Promise.reject(new Error('denied')));
    setExecCommand(false);
    renderDrawer();
    await clickCopy();
    expect(root.shadowRoot.activeElement).toBe(q('bp-pre'));
    act(() => q('bp-back')?.click());
    act(() => q('bp-fulltext')?.click());
    expect(root.shadowRoot.activeElement).toBe(q('bp-back'));
    // 新的一次複製失敗：重新聚焦並全選
    await clickCopy();
    expect(root.shadowRoot.activeElement).toBe(q('bp-pre'));
  });
});

describe('T009：切換全文／摘要的焦點', () => {
  it('點 View full text → 焦點在 Back；點 Back → 焦點回到 View full text', () => {
    renderDrawer({ markdown: TAGGED });
    act(() => q('bp-fulltext')?.click());
    expect(root.shadowRoot.activeElement).toBe(q('bp-back'));
    act(() => q('bp-back')?.click());
    expect(root.shadowRoot.activeElement).toBe(q('bp-fulltext'));
  });

  it('全文模式焦點在 Back 時按 Esc 關閉', () => {
    const props = renderDrawer({ markdown: TAGGED });
    act(() => q('bp-fulltext')?.click());
    expect(root.shadowRoot.activeElement).toBe(q('bp-back'));
    act(() => {
      root.shadowRoot.activeElement?.dispatchEvent(
        new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, composed: true }),
      );
    });
    expect(props.onClose).toHaveBeenCalledTimes(1);
  });
});

describe('T018：Open in new tab 與設定頁連結', () => {
  async function failCopy(): Promise<void> {
    setClipboard(() => Promise.reject(new Error('denied')));
    setExecCommand(false);
    await clickCopy();
  }

  it('沒傳 onOpenInTab／onOpenOptions：E3＋全文時兩個元素（含前綴文字列）都不在 DOM', async () => {
    renderDrawer();
    await failCopy();
    expect(q('bp-state')?.dataset.state).toBe('e3');
    expect(q('bp-download')).not.toBeNull();
    expect(q('bp-pre')).not.toBeNull();
    expect(q('bp-open-tab')).toBeNull();
    expect(q('bp-open-options')).toBeNull();
    expect(root.shadowRoot.textContent).not.toContain('Missed something?');
  });

  it('有傳：E3 出現 bp-open-tab（在 Download 右側、同一列），按下呼叫 onOpenInTab；全選不被搶走', async () => {
    const onOpenInTab = vi.fn();
    renderDrawer({ onOpenInTab, onOpenOptions: vi.fn() });
    await failCopy();
    const tab = q('bp-open-tab');
    expect(tab?.textContent).toBe('Open in new tab');
    expect(tab?.parentElement).toBe(q('bp-download')?.parentElement);
    expect(q('bp-download')?.nextElementSibling).toBe(tab);
    expect(window.getSelection()?.toString()).toBe(MARKDOWN);
    expect(root.shadowRoot.activeElement).toBe(q('bp-pre'));
    act(() => tab?.click());
    expect(onOpenInTab).toHaveBeenCalledTimes(1);
  });

  it('bp-open-tab 只在 E3 出現；E3 後回摘要仍在（設定頁連結隨全文收起）', async () => {
    renderDrawer({ onOpenInTab: vi.fn(), onOpenOptions: vi.fn() });
    expect(q('bp-open-tab')).toBeNull();
    await failCopy();
    act(() => q('bp-back')?.click());
    expect(q('bp-open-tab')).not.toBeNull();
    expect(q('bp-open-options')).toBeNull();
  });

  it('設定頁連結：只在全文模式、位於 <pre> 之後且不在 <pre>／<footer> 內，按下呼叫 onOpenOptions', () => {
    const onOpenOptions = vi.fn();
    renderDrawer({ onOpenOptions });
    expect(q('bp-open-options')).toBeNull();
    act(() => q('bp-fulltext')?.click());
    const link = q('bp-open-options');
    expect(link?.textContent).toBe('Add to custom blocklist in Settings');
    expect(link?.parentElement?.textContent).toContain('Missed something?');
    expect(link?.closest('pre')).toBeNull();
    expect(link?.closest('footer')).toBeNull();
    expect(q('bp-pre')?.nextElementSibling).toBe(link?.parentElement);
    expect(q('bp-pre')?.textContent).toBe(MARKDOWN);
    act(() => link?.click());
    expect(onOpenOptions).toHaveBeenCalledTimes(1);
  });

  it('全文 Body 底部內距：有連結列 pb-3、沒有回 pb-4', () => {
    renderDrawer({ onOpenOptions: vi.fn() });
    act(() => q('bp-fulltext')?.click());
    expect(q('bp-pre')?.parentElement?.className).toContain('pb-3');
    renderDrawer({ onOpenOptions: undefined });
    expect(q('bp-pre')?.parentElement?.className).toContain('pb-4');
    expect(q('bp-pre')?.parentElement?.className).not.toContain('pb-3');
  });

  it('E3 兩顆備援鈕共用同一組樣式（Download 不再是 hover:bg-red-50）', async () => {
    renderDrawer({ onOpenInTab: vi.fn() });
    await failCopy();
    expect(q('bp-open-tab')?.className).toBe(q('bp-download')?.className);
    expect(q('bp-download')?.className).toContain('hover:bg-red-100');
    expect(q('bp-download')?.className).toContain('whitespace-nowrap');
  });

  // ── T029（T018 審查建議）：開新分頁失敗的簡短錯誤與處理中停用 ──

  /** 回傳一個由測試決定何時、以什麼結果完成的 onOpenInTab */
  function deferredOpen() {
    const settlers: { resolve: (ok: boolean) => void; reject: (error: Error) => void }[] = [];
    const onOpenInTab = vi.fn(
      () =>
        new Promise<boolean>((resolve, reject) => {
          settlers.push({ resolve, reject });
        }),
    );
    return { onOpenInTab, settlers };
  }
  const settle = async (run: () => void): Promise<void> => {
    await act(async () => {
      run();
      await Promise.resolve();
      await Promise.resolve();
    });
  };

  it('開新分頁失敗（回 false）：E3 盒按鈕列正下方顯示一行錯誤，不另開提示框、不加圖示、複製主按鈕不受影響', async () => {
    const { onOpenInTab, settlers } = deferredOpen();
    renderDrawer({ onOpenInTab });
    await failCopy();
    expect(q('bp-open-tab-error')).toBeNull();

    // 同一輪事件裡連點兩下（還沒重繪成停用）也只送一次
    act(() => {
      q('bp-open-tab')?.click();
      q('bp-open-tab')?.click();
    });
    expect(onOpenInTab).toHaveBeenCalledTimes(1);
    // 處理中：按鈕暫時停用，連點不重送
    expect((q('bp-open-tab') as HTMLButtonElement).disabled).toBe(true);
    act(() => q('bp-open-tab')?.click());
    expect(onOpenInTab).toHaveBeenCalledTimes(1);
    expect(q('bp-open-tab-error')).toBeNull();

    await settle(() => settlers[0]!.resolve(false));
    const error = q('bp-open-tab-error')!;
    expect(error.textContent).toBe('Could not open a new tab. Try Download .md instead.');
    expect(error.getAttribute('role')).toBe('status');
    expect(error.className).toBe('mt-2 pl-6 text-[13px] leading-[18px] font-medium text-red-700');
    expect(error.querySelector('svg')).toBeNull();
    // 位置：E3 紅盒內、按鈕列的下一個兄弟
    expect(error.parentElement).toBe(q('bp-copy-failed'));
    expect(q('bp-download')?.parentElement?.nextElementSibling).toBe(error);
    expect(root.shadowRoot.querySelectorAll('[role="alert"]')).toHaveLength(1);
    // 失敗後立刻解除停用，可重試或改按 Download；主按鈕照常
    expect((q('bp-open-tab') as HTMLButtonElement).disabled).toBe(false);
    expect((q('bp-download') as HTMLButtonElement).disabled).toBe(false);
    expect((q('bp-copy') as HTMLButtonElement).disabled).toBe(false);
  });

  it('再按一次：先清掉上次的錯誤；這次成功就不再顯示', async () => {
    const { onOpenInTab, settlers } = deferredOpen();
    renderDrawer({ onOpenInTab });
    await failCopy();
    act(() => q('bp-open-tab')?.click());
    await settle(() => settlers[0]!.resolve(false));
    expect(q('bp-open-tab-error')).not.toBeNull();

    act(() => q('bp-open-tab')?.click());
    expect(q('bp-open-tab-error')).toBeNull();
    expect(onOpenInTab).toHaveBeenCalledTimes(2);
    await settle(() => settlers[1]!.resolve(true));
    expect(q('bp-open-tab-error')).toBeNull();
    expect((q('bp-open-tab') as HTMLButtonElement).disabled).toBe(false);
  });

  it('onOpenInTab 丟例外也當作失敗；回摘要模式錯誤跟著 E3 盒保留', async () => {
    const { onOpenInTab, settlers } = deferredOpen();
    renderDrawer({ onOpenInTab });
    await failCopy();
    act(() => q('bp-open-tab')?.click());
    await settle(() => settlers[0]!.reject(new Error('context invalidated')));
    expect(q('bp-open-tab-error')).not.toBeNull();
    act(() => q('bp-back')?.click());
    expect(q('bp-open-tab-error')).not.toBeNull();
  });

  it('重新打包（state 回到 packing）時清掉錯誤', async () => {
    const { onOpenInTab, settlers } = deferredOpen();
    const props = renderDrawer({ onOpenInTab });
    await failCopy();
    act(() => q('bp-open-tab')?.click());
    await settle(() => settlers[0]!.resolve(false));
    expect(q('bp-open-tab-error')).not.toBeNull();

    act(() => root.render(<Drawer {...props} state="packing" />));
    act(() => root.render(<Drawer {...props} state="ready" />));
    await failCopy();
    expect(q('bp-copy-failed')).not.toBeNull();
    expect(q('bp-open-tab-error')).toBeNull();
  });

  it('處理中換新打包：停用與防重送一併重設，新打包可馬上再按；舊請求晚回來（失敗）不套到新打包', async () => {
    const { onOpenInTab, settlers } = deferredOpen();
    const props = renderDrawer({ onOpenInTab });
    await failCopy();
    act(() => q('bp-open-tab')?.click());
    expect((q('bp-open-tab') as HTMLButtonElement).disabled).toBe(true);

    // 第一個請求還沒回來就重新打包
    act(() => root.render(<Drawer {...props} state="packing" />));
    act(() => root.render(<Drawer {...props} state="ready" />));
    await failCopy();
    expect((q('bp-open-tab') as HTMLButtonElement).disabled).toBe(false);
    act(() => q('bp-open-tab')?.click());
    expect(onOpenInTab).toHaveBeenCalledTimes(2);
    expect((q('bp-open-tab') as HTMLButtonElement).disabled).toBe(true);

    // 舊請求晚回來且失敗：新打包不顯示錯誤、仍在處理中（等的是第二個請求）
    await settle(() => settlers[0]!.resolve(false));
    expect(q('bp-open-tab-error')).toBeNull();
    expect((q('bp-open-tab') as HTMLButtonElement).disabled).toBe(true);
    act(() => q('bp-open-tab')?.click());
    expect(onOpenInTab).toHaveBeenCalledTimes(2);

    // 新請求成功：解除停用
    await settle(() => settlers[1]!.resolve(true));
    expect((q('bp-open-tab') as HTMLButtonElement).disabled).toBe(false);
    expect(q('bp-open-tab-error')).toBeNull();
  });

  it('E3 按鈕的停用樣式只在 disabled 時生效（一般態外觀不變）', async () => {
    renderDrawer({ onOpenInTab: vi.fn() });
    await failCopy();
    const classes = q('bp-open-tab')!.className.split(/\s+/);
    expect(classes).toEqual(expect.arrayContaining(['disabled:opacity-60', 'disabled:cursor-wait']));
    expect(classes).not.toContain('opacity-60');
    expect((q('bp-open-tab') as HTMLButtonElement).disabled).toBe(false);
  });

  it('en 與 zh_TW 都有 drawerOpenTabFailed', () => {
    expect(enDrawer.drawerOpenTabFailed.message).toBe(
      'Could not open a new tab. Try Download .md instead.',
    );
    expect(zhDrawer.drawerOpenTabFailed.message).toBe('無法開啟新分頁，請改用「下載 .md」。');
  });
});

describe('T044：遮蔽種類白話標籤（R005 #6）', () => {
  function redactionText(breakdown: Record<string, number>, total: number): string {
    renderDrawer({ payload: makePayload({ redactionSummary: { totalRedacted: total, breakdown } }) });
    return q('bp-redaction')?.textContent ?? '';
  }

  it('en：EMAIL／PARAM／HEADER 顯示白話標籤，順序與分隔符不變', () => {
    const text = redactionText({ EMAIL: 1, PARAM: 1, HEADER: 1 }, 3);
    expect(text).toContain('Email 1 · URL param 1 · Header 1');
    expect(text).not.toContain('PARAM');
    expect(text).not.toContain('HEADER');
  });

  it('未知種類照舊顯示原代碼與計數', () => {
    expect(redactionText({ FOO: 2 }, 2)).toContain('FOO 2');
  });

  it('zh_TW：PARAM 顯示「網址參數」', () => {
    restoreI18n();
    restoreI18n = installI18nShim('zh_TW');
    const text = redactionText({ EMAIL: 1, PARAM: 1, HEADER: 1 }, 3);
    expect(text).toContain('Email 1 · 網址參數 1 · 標頭 1');
  });

  it('12 種代碼在 en 與 zh_TW 都有白話鍵', () => {
    const keys = [
      'drawerKindJwt',
      'drawerKindToken',
      'drawerKindApiKey',
      'drawerKindAwsKey',
      'drawerKindGhToken',
      'drawerKindHeader',
      'drawerKindParam',
      'drawerKindField',
      'drawerKindEmail',
      'drawerKindCard',
      'drawerKindCustom',
      'drawerKindInput',
    ];
    const en = enDrawer as Record<string, { message: string }>;
    const zh = zhDrawer as Record<string, { message: string }>;
    for (const key of keys) {
      expect(en[key]?.message, key).toBeTruthy();
      expect(zh[key]?.message, key).toBeTruthy();
    }
  });
});

describe('T046：抽屜遺留清理', () => {
  it('zh_TW 快捷鍵未設定提示含原因與 chrome://extensions/shortcuts（E1、E2 都是）', () => {
    restoreI18n();
    restoreI18n = installI18nShim('zh_TW');
    renderDrawer({ payload: makePayload({ events: [CLICK_EVENT] }), manualShortcut: '' });
    expect(q('bp-state')?.dataset.state).toBe('e1');
    const e1 = q('bp-manual-hint')?.textContent ?? '';
    expect(e1).toContain('可能已被其他擴充功能使用');
    expect(e1).toContain('chrome://extensions/shortcuts');
    renderDrawer({ payload: makePayload({ events: [] }), manualShortcut: '' });
    expect(q('bp-state')?.dataset.state).toBe('e2');
    expect(q('bp-manual-hint')?.textContent).toBe(e1);
  });

  it('導覽計數：未定位為「– / N」（en dash）、在「上一處」左邊；按一次下一處為「1 / N」且不含「–」', () => {
    renderDrawer({ markdown: TAGGED });
    act(() => q('bp-fulltext')?.click());
    const count = q('bp-nav-count');
    expect(count?.textContent).toBe('– / 4');
    expect(count?.textContent).not.toContain('0');
    expect(count?.className).toContain('text-emerald-700');
    // 計數是右組第 1 個子元素，緊接著才是上一處
    expect(count?.nextElementSibling).toBe(q('bp-nav-prev'));
    act(() => q('bp-nav-next')?.click());
    expect(q('bp-nav-count')?.textContent).toBe('1 / 4');
    expect(q('bp-nav-count')?.textContent).not.toContain('–');
    expect(q('bp-nav-count')?.className).toContain('text-emerald-800');
  });

  it('12 種遮蔽代碼都顯示對應的白話標籤（JWT 的白話標籤本來就是 JWT）', () => {
    // 測試自備對照，不讀產品端的表：任何一種查不到就會回原代碼（例如 GH_TOKEN）而對不上
    const keyOf: Record<string, string> = {
      JWT: 'drawerKindJwt',
      TOKEN: 'drawerKindToken',
      API_KEY: 'drawerKindApiKey',
      AWS_KEY: 'drawerKindAwsKey',
      GH_TOKEN: 'drawerKindGhToken',
      HEADER: 'drawerKindHeader',
      PARAM: 'drawerKindParam',
      FIELD: 'drawerKindField',
      EMAIL: 'drawerKindEmail',
      CARD: 'drawerKindCard',
      CUSTOM: 'drawerKindCustom',
      INPUT: 'drawerKindInput',
    };
    expect(Object.keys(keyOf).sort()).toEqual([...REDACTION_KINDS].sort());
    const breakdown = Object.fromEntries(REDACTION_KINDS.map((k) => [k, 1]));
    for (const [locale, messages] of [
      ['en', enDrawer],
      ['zh_TW', zhDrawer],
    ] as const) {
      restoreI18n();
      restoreI18n = installI18nShim(locale);
      renderDrawer({
        payload: makePayload({
          redactionSummary: { totalRedacted: REDACTION_KINDS.length, breakdown },
        }),
      });
      const dict = messages as Record<string, { message: string }>;
      const expected = REDACTION_KINDS.map((k) => `${dict[keyOf[k] ?? k]?.message} 1`).join(' · ');
      expect(q('bp-redaction')?.textContent ?? '', locale).toContain(expected);
    }
  });
});

describe('T044：手動錄製標題列「共 N 秒」（R010 #3c）', () => {
  function subtitleText(overrides: Partial<BugPackPayload>): string {
    renderDrawer({ payload: makePayload(overrides) });
    return root.shadowRoot.textContent ?? '';
  }

  it('手動 15 秒：Manual recording · 15 s recorded，不含 Last 15 seconds', () => {
    const text = subtitleText({ mode: 'manual', durationSec: 15 });
    expect(text).toContain('Manual recording · 15 s recorded');
    expect(text).not.toContain('Last 15 seconds');
  });

  it('手動 1 秒：1 s recorded', () => {
    const text = subtitleText({ mode: 'manual', durationSec: 1 });
    expect(text).toContain('1 s recorded');
    expect(text).not.toContain('Last 1 second');
  });

  it('zh_TW 手動：手動錄製 · 共 15 秒；Dashcam 仍為最近 15 秒', () => {
    restoreI18n();
    restoreI18n = installI18nShim('zh_TW');
    expect(subtitleText({ mode: 'manual', durationSec: 15 })).toContain('手動錄製 · 共 15 秒');
    expect(subtitleText({ mode: 'dashcam', durationSec: 15 })).toContain('Dashcam · 最近 15 秒');
  });
});
