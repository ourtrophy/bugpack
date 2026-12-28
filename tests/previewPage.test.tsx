// 預覽分頁（T011）：Drawer variant、跳轉橫幅的就地二段確認、讀取打包（不存在／過期）
import { render } from 'preact';
import { act } from 'preact/test-utils';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Drawer, type DrawerProps } from '../src/content/ui/Drawer.tsx';
import { PENDING_TTL_MS } from '../src/background/pendingPack.ts';
import enPreview from '../src/locales/en/preview.json';
import zhPreview from '../src/locales/zh_TW/preview.json';
import {
  EmptyState,
  loadPack,
  NavigationBanner,
  PreviewApp,
  readPackParam,
} from '../src/preview/main.tsx';
import type { PendingPack } from '../src/services/storage.ts';
import type { BugPackPayload } from '../src/types/index.ts';

const payload: BugPackPayload = {
  url: 'http://app.test/x',
  viewport: '1280x720',
  userAgent: 'ua',
  mode: 'manual',
  durationSec: 15,
  promptPreset: 'generic',
  events: [{ id: 'c1', type: 'click', timestamp: 1, selector: 'button', text: 'Go' }],
  redactionSummary: { totalRedacted: 0, breakdown: {} },
  estimatedTokens: 10,
  lateInjection: false,
  notCaptured: [],
  dropped: { quota: 0, expired: 0 },
};

let host: HTMLDivElement;

beforeEach(() => {
  host = document.createElement('div');
  document.body.appendChild(host);
});

afterEach(() => {
  render(null, host);
  host.remove();
  vi.unstubAllGlobals();
});

function renderDrawer(props: Partial<DrawerProps> = {}) {
  const onClose = vi.fn();
  act(() => {
    render(
      <Drawer
        state="ready"
        payload={payload}
        markdown="## Bug Report"
        onClose={onClose}
        onNoteChange={() => {}}
        onPresetChange={() => {}}
        {...props}
      />,
      host,
    );
  });
  const aside = host.querySelector('aside')!;
  return { aside, onClose };
}

describe('Drawer variant', () => {
  it('預設（drawer）：維持 fixed、420px、陰影、滑入動畫，關閉鈕只有圖示', () => {
    const { aside } = renderDrawer();
    const classes = aside.className.split(/\s+/);
    expect(classes).toEqual(
      expect.arrayContaining(['fixed', 'w-[420px]', 'h-screen', 'shadow-2xl', 'bp-drawer-in']),
    );
    expect(aside.hasAttribute('data-variant')).toBe(false);
    const close = host.querySelector('[data-testid="bp-close"]')!;
    expect(close.textContent).toBe('');
    expect(close.getAttribute('aria-label')).toBe('drawerClose');
  });

  it('page：不 fixed、不滑入、無陰影、最寬 720px、吃滿剩餘高度（不用 h-screen），關閉鈕為「關閉分頁」', () => {
    const { aside } = renderDrawer({ variant: 'page' });
    const classes = aside.className.split(/\s+/);
    for (const banned of ['fixed', 'bp-drawer-in', 'shadow-2xl', 'h-screen', 'w-[420px]']) {
      expect(classes).not.toContain(banned);
    }
    expect(classes).toEqual(
      expect.arrayContaining(['relative', 'max-w-[720px]', 'flex-1', 'min-h-0']),
    );
    expect(aside.getAttribute('data-variant')).toBe('page');
    const close = host.querySelector('[data-testid="bp-close"]')!;
    expect(close.textContent).toBe('previewCloseTab');
    expect(close.getAttribute('aria-label')).toBe('previewCloseTab');
  });

  it('Esc：drawer 關閉；page 不關分頁（只能按關閉鈕）', () => {
    const drawer = renderDrawer();
    act(() => {
      drawer.aside.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    });
    expect(drawer.onClose).toHaveBeenCalledTimes(1);

    render(null, host);
    const page = renderDrawer({ variant: 'page' });
    act(() => {
      page.aside.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    });
    expect(page.onClose).not.toHaveBeenCalled();
    act(() => {
      (host.querySelector('[data-testid="bp-close"]') as HTMLButtonElement).click();
    });
    expect(page.onClose).toHaveBeenCalledTimes(1);
  });
});

describe('跳轉橫幅：丟掉這次打包（就地二段確認）', () => {
  function renderBanner() {
    const onDiscard = vi.fn();
    act(() => {
      render(<NavigationBanner onDiscard={onDiscard} />, host);
    });
    const q = (id: string) => host.querySelector<HTMLElement>(`[data-testid="${id}"]`);
    return { onDiscard, q };
  }

  // T029 改：原案例「秒數單複數分開」（1 秒 → previewNavBannerOne、15 秒 → previewNavBanner）。
  // 橫幅不再寫秒數（秒數由標題列顯示），previewNavBannerOne 與 seconds prop 已移除
  it('橫幅文字不含秒數：固定一句說明，語系字串沒有數字與 placeholder，previewNavBannerOne 已移除', () => {
    const { q } = renderBanner();
    expect(q('preview-banner-text')?.textContent).toBe('previewNavBanner');

    const en = enPreview as Record<string, { message: string; placeholders?: unknown }>;
    const zh = zhPreview as Record<string, { message: string; placeholders?: unknown }>;
    expect(en.previewNavBanner!.message).toBe(
      'Recording stopped because the page navigated or reloaded. Everything recorded before that is packed below.',
    );
    expect(zh.previewNavBanner!.message).toBe(
      '頁面跳轉或重新載入，錄製已自動結束。跳轉前錄到的內容都在下面。',
    );
    for (const locale of [en, zh]) {
      expect(locale.previewNavBanner!.message).not.toMatch(/[0-9$]|second|秒/);
      expect(locale.previewNavBanner!.placeholders).toBeUndefined();
      expect(locale.previewNavBannerOne).toBeUndefined();
    }
  });

  it('「丟掉這次打包」是中性灰無框文字按鈕（hover 才顯紅）；確認態的按鈕焦點環間隔色跟著紅底', () => {
    const { q } = renderBanner();
    const classes = q('preview-discard')!.className.split(/\s+/);
    expect(classes).toEqual(
      expect.arrayContaining([
        'bg-transparent',
        'text-slate-600',
        'hover:text-red-700',
        'focus-visible:ring-offset-blue-50',
      ]),
    );
    // 一般態不帶紅字、白底、外框；也不用對比不足的 slate-500
    for (const banned of ['text-red-700', 'bg-white', 'border', 'text-slate-500']) {
      expect(classes).not.toContain(banned);
    }
    act(() => q('preview-discard')!.click());
    for (const id of ['preview-discard-confirm', 'preview-discard-cancel']) {
      expect(q(id)!.className.split(/\s+/)).toContain('focus-visible:ring-offset-red-50');
    }
  });

  it('第一下只進確認態，不丟；按「確定丟掉」才呼叫 onDiscard', () => {
    const { onDiscard, q } = renderBanner();
    act(() => q('preview-discard')!.click());
    expect(onDiscard).not.toHaveBeenCalled();
    expect(q('preview-banner')?.getAttribute('data-confirming')).toBe('true');
    expect(q('preview-banner')?.className).toContain('bg-red-50');
    act(() => q('preview-discard-confirm')!.click());
    expect(onDiscard).toHaveBeenCalledTimes(1);
  });

  it('進入確認態時焦點落在「取消」，不在「確定丟掉」（連按 Enter 不誤刪）；取消後回到「丟掉」', () => {
    const { q } = renderBanner();
    act(() => {
      q('preview-discard')!.focus();
      q('preview-discard')!.click();
    });
    expect(document.activeElement).toBe(q('preview-discard-cancel'));
    expect(document.activeElement).not.toBe(q('preview-discard-confirm'));
    act(() => q('preview-discard-cancel')!.click());
    expect(document.activeElement).toBe(q('preview-discard'));
  });

  it('取消或 Esc：回到一般態、不丟；Esc 不往下傳（不會觸發其他關閉）', () => {
    const { onDiscard, q } = renderBanner();
    act(() => q('preview-discard')!.click());
    act(() => q('preview-discard-cancel')!.click());
    expect(q('preview-banner')?.hasAttribute('data-confirming')).toBe(false);
    expect(q('preview-discard')).not.toBeNull();

    act(() => q('preview-discard')!.click());
    const later = vi.fn();
    document.body.addEventListener('keydown', later);
    act(() => {
      document.body.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    });
    document.body.removeEventListener('keydown', later);
    expect(later).not.toHaveBeenCalled();
    expect(q('preview-banner')?.hasAttribute('data-confirming')).toBe(false);
    expect(onDiscard).not.toHaveBeenCalled();

    // 一般態的 Esc 不攔
    const passthrough = vi.fn();
    document.body.addEventListener('keydown', passthrough);
    act(() => {
      document.body.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    });
    document.body.removeEventListener('keydown', passthrough);
    expect(passthrough).toHaveBeenCalledTimes(1);
  });

  it('T032：error 只在確認態顯示，放在橫幅最後、樣式照 R017；取消時呼叫 onDismissError', () => {
    const onDismissError = vi.fn();
    act(() => {
      render(<NavigationBanner onDiscard={() => {}} error onDismissError={onDismissError} />, host);
    });
    const q = (id: string) => host.querySelector<HTMLElement>(`[data-testid="${id}"]`);
    // 一般態：即使 error 為 true 也不顯示
    expect(q('preview-discard-error')).toBeNull();
    act(() => q('preview-discard')!.click());
    const error = q('preview-discard-error')!;
    expect(error).not.toBeNull();
    expect(q('preview-banner')!.lastElementChild).toBe(error);
    expect(error.className.split(/\s+/)).toEqual(
      expect.arrayContaining(['basis-full', 'min-w-0', 'pl-6', 'text-red-700', 'break-words']),
    );
    // 不加第二顆圖示
    expect(error.querySelector('svg')).toBeNull();
    act(() => q('preview-discard-cancel')!.click());
    expect(onDismissError).toHaveBeenCalledTimes(1);
  });

  it('T035：每次進入確認態呼叫 onEnterConfirm 一次；取消、Esc、確定丟掉都不呼叫', () => {
    const onEnterConfirm = vi.fn();
    act(() => {
      render(<NavigationBanner onDiscard={() => {}} onEnterConfirm={onEnterConfirm} />, host);
    });
    const q = (id: string) => host.querySelector<HTMLElement>(`[data-testid="${id}"]`);
    expect(onEnterConfirm).not.toHaveBeenCalled();
    act(() => q('preview-discard')!.click());
    expect(onEnterConfirm).toHaveBeenCalledTimes(1);
    act(() => q('preview-discard-confirm')!.click());
    act(() => q('preview-discard-cancel')!.click());
    expect(onEnterConfirm).toHaveBeenCalledTimes(1);
    act(() => q('preview-discard')!.click());
    expect(onEnterConfirm).toHaveBeenCalledTimes(2);
    act(() => {
      document.body.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    });
    expect(onEnterConfirm).toHaveBeenCalledTimes(2);
  });
});

describe('讀取打包', () => {
  const stored = new Map<string, unknown>();
  const makePack = (createdAt: number): PendingPack => ({
    packId: 'p1',
    tabId: 1,
    kind: 'navigation',
    createdAt,
    events: [{ id: 'c1', type: 'click', timestamp: 1, selector: 'button', text: 'Go' }],
    meta: {
      url: 'http://app.test/before',
      viewport: '1280x720',
      userAgent: 'ua',
      lateInjection: true,
      startedAt: 1_000,
      endedAt: 16_000,
      dropped: { quota: 0, expired: 0 },
    },
  });

  beforeEach(() => {
    stored.clear();
    vi.stubGlobal('chrome', {
      storage: {
        session: {
          get: async (key: string) => (stored.has(key) ? { [key]: stored.get(key) } : {}),
          setAccessLevel: async () => {},
        },
        local: { get: async () => ({}) },
      },
    });
  });

  it('readPackParam：?pack= 有值才回傳', () => {
    expect(readPackParam('?pack=abc')).toBe('abc');
    expect(readPackParam('?pack=')).toBeNull();
    expect(readPackParam('')).toBeNull();
  });

  it('存在且未過期：以 manual 模式打包，URL 為跳轉前網址、秒數為起訖差；讀取後不刪', async () => {
    stored.set('pending:p1', makePack(Date.now()));
    const session = await loadPack('p1');
    expect(session).not.toBeNull();
    expect(session!.payload.mode).toBe('manual');
    expect(session!.payload.durationSec).toBe(15);
    expect(session!.markdown).toContain('**URL**: `http://app.test/before`');
    expect(session!.markdown).toContain('**Mode**: manual');
    expect(stored.has('pending:p1')).toBe(true);
  });

  it('不存在、沒有 packId、或超過 30 分鐘 → null（空狀態）', async () => {
    expect(await loadPack('nope')).toBeNull();
    expect(await loadPack(null)).toBeNull();
    stored.set('pending:p1', makePack(Date.now() - PENDING_TTL_MS));
    expect(await loadPack('p1')).toBeNull();
  });
});

describe('T080：帶截圖', () => {
  const DATA_URL = 'data:image/jpeg;base64,AAAA';
  const stored = new Map<string, unknown>();
  const q = (id: string) => host.querySelector<HTMLElement>(`[data-testid="${id}"]`);
  const flush = async () => {
    for (let i = 0; i < 5; i += 1) {
      await act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 0));
      });
    }
  };
  const click = async (id: string) => {
    act(() => q(id)!.click());
    await flush();
  };
  const status = () => q('bp-shot')?.dataset.status;
  const storedShot = () => stored.get('shot:p1') as Record<string, unknown> | undefined;

  function seed(meta: Partial<PendingPack['meta']> = {}, shot: object | null = {}) {
    stored.set('pending:p1', {
      packId: 'p1',
      tabId: 1,
      kind: 'navigation',
      createdAt: Date.now(),
      events: [{ id: 'c1', type: 'click', timestamp: 1, selector: 'button', text: 'Go' }],
      meta: {
        url: 'http://app.test/before',
        viewport: '1280x720',
        userAgent: 'ua',
        lateInjection: true,
        startedAt: 1_000,
        endedAt: 16_000,
        dropped: { quota: 0, expired: 0 },
        ...meta,
      },
    });
    if (!shot) return;
    stored.set('shot:p1', {
      packId: 'p1',
      createdAt: 5,
      status: 'ok',
      kind: 'afterNavigation',
      dataUrl: DATA_URL,
      ...shot,
    });
  }

  /** 開預覽頁；重新整理＝再呼叫一次 */
  async function openApp() {
    render(null, host);
    act(() => render(<PreviewApp packId="p1" />, host));
    await flush();
  }

  async function markdown(): Promise<string> {
    await click('bp-fulltext');
    const text = q('bp-pre')?.textContent ?? '';
    await click('bp-back');
    return text;
  }

  beforeEach(() => {
    stored.clear();
    vi.stubGlobal('chrome', {
      runtime: { sendMessage: async () => ({ ok: true }) },
      storage: {
        session: {
          get: async (key: string | null) => {
            if (key === null) return Object.fromEntries(stored);
            return stored.has(key) ? { [key]: stored.get(key) } : {};
          },
          set: async (items: Record<string, unknown>) => {
            for (const [key, value] of Object.entries(items)) stored.set(key, value);
          },
          remove: async (key: string) => void stored.delete(key),
          setAccessLevel: async () => {},
        },
        local: { get: async () => ({}) },
      },
    });
    vi.stubGlobal('createImageBitmap', async () => ({ width: 80, height: 60, close: () => {} }));
    vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockImplementation(
      () => ({ fillRect: vi.fn(), strokeRect: vi.fn(), drawImage: vi.fn() }) as unknown as never,
    );
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('換頁後的圖：標題與 Markdown 都註明是換頁後', async () => {
    seed();
    await openApp();
    expect(status()).toBe('ok');
    expect(q('bp-shot')?.textContent).toContain('drawerShotTitleAfterNavigation');
    expect(await markdown()).toMatch(/\*\*Screenshot\*\*.*after navigation/);
    expect(q('bp-copy')?.textContent).toBe('drawerCopy');
  });

  it('抽屜帶來的圖：Markdown 是擷取當下；copyStep 讓按鈕從第二步開始', async () => {
    seed({ copyStep: 'image' }, { kind: 'capture' });
    await openApp();
    expect(await markdown()).toMatch(/\*\*Screenshot\*\*.*at capture time/);
    expect(q('bp-copy')?.textContent).toBe('drawerCopyShot');
  });

  it('沒有截圖紀錄：沒有截圖列，Markdown 沒有截圖說明；copyStep 忽略', async () => {
    seed({ copyStep: 'image' }, null);
    await openApp();
    expect(q('bp-shot')).toBeNull();
    expect(await markdown()).not.toContain('Screenshot');
    expect(q('bp-copy')?.textContent).toBe('drawerCopy');
  });

  it('移除：storage 馬上沒有圖；改備註仍沒有截圖說明；沒重新整理可以復原並存回', async () => {
    seed();
    await openApp();
    await click('bp-shot-remove');
    expect(status()).toBe('removed');
    expect(storedShot()).toEqual({
      packId: 'p1',
      createdAt: 5,
      status: 'removed',
      kind: 'afterNavigation',
    });
    expect(await markdown()).not.toContain('Screenshot');

    const note = q('bp-note') as HTMLInputElement;
    act(() => {
      note.value = 'some note';
      note.dispatchEvent(new Event('input', { bubbles: true }));
    });
    const noted = await markdown();
    expect(noted).toContain('some note');
    expect(noted).not.toContain('Screenshot');

    await click('bp-shot-restore');
    expect(status()).toBe('ok');
    expect(storedShot()).toMatchObject({ status: 'ok', dataUrl: DATA_URL });
    expect(await markdown()).toContain('**Screenshot**');
  });

  it('移除後重新整理：圖不再出現，也沒有按了沒用的復原', async () => {
    seed();
    await openApp();
    await click('bp-shot-remove');
    await openApp();
    expect(q('bp-copy')).not.toBeNull();
    expect(q('bp-shot')).toBeNull();
    expect(q('bp-shot-restore')).toBeNull();
  });

  it('解碼失敗：Markdown 沒有截圖說明、storage 不再有圖、按鈕回到第一步', async () => {
    let finishDecode!: () => void;
    vi.stubGlobal(
      'createImageBitmap',
      () => new Promise((_resolve, reject) => (finishDecode = () => reject(new Error('bad')))),
    );
    seed({ copyStep: 'image' });
    await openApp();
    expect(q('bp-copy')?.textContent).toBe('drawerCopyShot');
    finishDecode();
    await flush();
    expect(status()).toBe('failed');
    expect(storedShot()).toEqual({
      packId: 'p1',
      createdAt: 5,
      status: 'failed',
      kind: 'afterNavigation',
    });
    expect(await markdown()).not.toContain('Screenshot');
    expect(q('bp-copy')?.textContent).toBe('drawerCopy');
  });

  it('過期的打包：連同截圖一起清掉', async () => {
    seed();
    (stored.get('pending:p1') as PendingPack).createdAt = Date.now() - PENDING_TTL_MS;
    await openApp();
    expect(q('preview-empty')).not.toBeNull();
    expect(stored.size).toBe(0);
  });

  it('Esc：檢視層與確認態都開著時先關檢視層，長按不接著取消確認，再按一次才取消', async () => {
    seed();
    await openApp();
    const banner = () => q('preview-banner')?.dataset.confirming;
    const escape = (repeat = false) => {
      const event = new KeyboardEvent('keydown', {
        key: 'Escape',
        repeat,
        bubbles: true,
        cancelable: true,
      });
      act(() => void document.body.dispatchEvent(event));
      return event;
    };
    act(() => q('preview-discard')!.click());
    act(() => q('bp-shot-thumb')!.click());
    expect(q('bp-shot-viewer')).not.toBeNull();

    const bubbled = vi.fn();
    document.body.addEventListener('keydown', bubbled);
    expect(escape().defaultPrevented).toBe(true);
    expect(bubbled).not.toHaveBeenCalled();
    expect(q('bp-shot-viewer')).toBeNull();
    expect(banner()).toBe('true');
    escape(true);
    expect(banner()).toBe('true');
    escape();
    expect(banner()).toBeUndefined();
    document.body.removeEventListener('keydown', bubbled);
  });
});

describe('T029：丟掉走 SW（discardPack）與空狀態分兩種', () => {
  const stored = new Map<string, unknown>();
  const navPack: PendingPack = {
    packId: 'p1',
    tabId: 1,
    kind: 'navigation',
    createdAt: Date.now(),
    events: [{ id: 'c1', type: 'click', timestamp: 1, selector: 'button', text: 'Go' }],
    meta: {
      url: 'http://app.test/before',
      viewport: '1280x720',
      userAgent: 'ua',
      lateInjection: true,
      startedAt: 1_000,
      endedAt: 16_000,
      dropped: { quota: 0, expired: 0 },
    },
  };
  let sendMessage: ReturnType<typeof vi.fn<(message: unknown) => Promise<unknown>>>;
  const q = (id: string) => host.querySelector<HTMLElement>(`[data-testid="${id}"]`);
  /** 讓讀取打包、SW 回覆等非同步工作跑完並重繪 */
  const flush = async () => {
    for (let i = 0; i < 5; i += 1) {
      await act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 0));
      });
    }
  };

  beforeEach(() => {
    stored.clear();
    document.title = '';
    sendMessage = vi.fn<(message: unknown) => Promise<unknown>>(async () => ({ ok: true }));
    vi.stubGlobal('chrome', {
      runtime: { sendMessage },
      storage: {
        session: {
          get: async (key: string) => (stored.has(key) ? { [key]: stored.get(key) } : {}),
          setAccessLevel: async () => {},
        },
        local: { get: async () => ({}) },
      },
    });
  });

  async function openApp(packId: string | null) {
    act(() => {
      render(<PreviewApp packId={packId} />, host);
    });
    await flush();
  }

  it('按「確定丟掉」：送出 discardPack { packId }（只帶 id），等 SW 回覆後才顯示「已丟掉這次打包」', async () => {
    stored.set('pending:p1', navPack);
    await openApp('p1');
    expect(q('preview-banner')).not.toBeNull();
    expect(q('preview-empty')).toBeNull();

    let reply!: (response: unknown) => void;
    sendMessage.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          reply = resolve;
        }),
    );
    act(() => q('preview-discard')!.click());
    // 二段確認：焦點預設在「取消」
    expect(document.activeElement).toBe(q('preview-discard-cancel'));
    act(() => q('preview-discard-confirm')!.click());
    await flush();

    expect(sendMessage).toHaveBeenCalledTimes(1);
    expect(sendMessage).toHaveBeenCalledWith({ type: 'discardPack', packId: 'p1' });
    // SW 還沒回覆：不切空狀態；再按也不重送
    expect(q('preview-empty')).toBeNull();
    act(() => q('preview-discard-confirm')!.click());
    expect(sendMessage).toHaveBeenCalledTimes(1);

    reply({ ok: true });
    await flush();
    expect(q('preview-empty')?.getAttribute('data-reason')).toBe('discarded');
    expect(q('preview-empty-title')?.textContent).toBe('previewDiscardedTitle');
    expect(q('preview-empty-next')?.textContent).toBe('previewEmptyNext');
    expect(q('preview-banner')).toBeNull();
    expect(document.title).toBe('previewDocTitleDiscarded');
  });

  it.each([
    ['SW 回 { ok: false }', async () => ({ ok: false })],
    ['SW 沒回應', async () => undefined],
    [
      '送訊息失敗',
      async () => {
        throw new Error('Could not establish connection');
      },
    ],
  ])('%s：不切到空狀態（打包還在），可以再按一次', async (_label, impl) => {
    stored.set('pending:p1', navPack);
    await openApp('p1');
    sendMessage.mockImplementationOnce(impl);
    act(() => q('preview-discard')!.click());
    // 沒有錯誤時不顯示提示
    expect(q('preview-discard-error')).toBeNull();
    act(() => {
      q('preview-discard-confirm')!.focus();
      q('preview-discard-confirm')!.click();
    });
    await flush();
    expect(q('preview-empty')).toBeNull();
    expect(q('preview-banner')).not.toBeNull();

    // T032：仍在確認態、顯示錯誤提示（role="alert"），焦點留在「確定丟掉」可直接再按
    expect(q('preview-banner')?.getAttribute('data-confirming')).toBe('true');
    const error = q('preview-discard-error');
    expect(error).not.toBeNull();
    expect(error!.getAttribute('role')).toBe('alert');
    expect(error!.textContent).toBe('previewDiscardFailed');
    expect(error!.parentElement).toBe(q('preview-banner'));
    expect(document.activeElement).toBe(q('preview-discard-confirm'));
    expect(q('preview-discard-confirm')!.hasAttribute('disabled')).toBe(false);
    expect(stored.has('pending:p1')).toBe(true);

    // 重試成功
    act(() => q('preview-discard-confirm')!.click());
    await flush();
    expect(sendMessage).toHaveBeenCalledTimes(2);
    expect(q('preview-empty-title')?.textContent).toBe('previewDiscardedTitle');
    expect(q('preview-discard-error')).toBeNull();
  });

  /** 開好分頁、按一次「確定丟掉」並讓 SW 回失敗，停在有錯誤提示的確認態 */
  async function openWithDiscardError() {
    stored.set('pending:p1', navPack);
    await openApp('p1');
    sendMessage.mockImplementationOnce(async () => ({ ok: false }));
    act(() => q('preview-discard')!.click());
    act(() => q('preview-discard-confirm')!.click());
    await flush();
    expect(q('preview-discard-error')).not.toBeNull();
  }

  it('T032：失敗後按「取消」→ 錯誤消失；再進確認態不殘留舊錯誤', async () => {
    await openWithDiscardError();
    act(() => q('preview-discard-cancel')!.click());
    expect(q('preview-banner')?.hasAttribute('data-confirming')).toBe(false);
    expect(q('preview-discard-error')).toBeNull();
    act(() => q('preview-discard')!.click());
    expect(q('preview-banner')?.getAttribute('data-confirming')).toBe('true');
    expect(q('preview-discard-error')).toBeNull();
  });

  it('T032：失敗後按 Esc → 錯誤消失；再進確認態不殘留舊錯誤', async () => {
    await openWithDiscardError();
    act(() => {
      document.body.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    });
    expect(q('preview-banner')?.hasAttribute('data-confirming')).toBe(false);
    expect(q('preview-discard-error')).toBeNull();
    act(() => q('preview-discard')!.click());
    expect(q('preview-discard-error')).toBeNull();
  });

  it('T032：失敗後再按「確定丟掉」，SW 回覆前錯誤已消失；這次又失敗就再出現', async () => {
    await openWithDiscardError();
    let reply!: (response: unknown) => void;
    sendMessage.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          reply = resolve;
        }),
    );
    act(() => q('preview-discard-confirm')!.click());
    await flush();
    expect(sendMessage).toHaveBeenCalledTimes(2);
    expect(q('preview-discard-error')).toBeNull();
    expect(q('preview-banner')?.getAttribute('data-confirming')).toBe('true');

    reply({ ok: false });
    await flush();
    expect(q('preview-discard-error')?.textContent).toBe('previewDiscardFailed');
  });

  /** T035：開好分頁、進確認態並按「確定丟掉」，SW 回覆用 deferred 卡住；回傳放行函式 */
  async function sendPendingDiscard() {
    stored.set('pending:p1', navPack);
    await openApp('p1');
    let reply!: (response: unknown) => void;
    sendMessage.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          reply = resolve;
        }),
    );
    act(() => q('preview-discard')!.click());
    act(() => q('preview-discard-confirm')!.click());
    await flush();
    expect(sendMessage).toHaveBeenCalledTimes(1);
    expect(q('preview-banner')?.getAttribute('data-confirming')).toBe('true');
    return (response: unknown) => reply(response);
  }

  const pressEsc = () =>
    act(() => {
      document.body.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    });

  it.each([
    ['取消', () => act(() => q('preview-discard-cancel')!.click())],
    ['Esc', pressEsc],
  ])(
    'T035：送出後、SW 回覆前按%s離開確認態 → 遲到的失敗不留錯誤；再進確認態也沒有舊錯誤',
    async (_label, leave) => {
      const reply = await sendPendingDiscard();
      leave();
      expect(q('preview-banner')?.hasAttribute('data-confirming')).toBe(false);

      reply({ ok: false });
      await flush();
      // 仍在一般態、打包還在、沒有錯誤
      expect(q('preview-empty')).toBeNull();
      expect(q('preview-banner')?.hasAttribute('data-confirming')).toBe(false);
      expect(q('preview-discard-error')).toBeNull();

      act(() => q('preview-discard')!.click());
      expect(q('preview-banner')?.getAttribute('data-confirming')).toBe('true');
      expect(q('preview-discard-error')).toBeNull();
    },
  );

  it('T035：送出後按取消、先再進確認態，遲到的失敗才到 → 仍不顯示錯誤（序號已過期）', async () => {
    const reply = await sendPendingDiscard();
    act(() => q('preview-discard-cancel')!.click());
    act(() => q('preview-discard')!.click());
    expect(q('preview-banner')?.getAttribute('data-confirming')).toBe('true');

    reply({ ok: false });
    await flush();
    expect(q('preview-banner')?.getAttribute('data-confirming')).toBe('true');
    expect(q('preview-discard-error')).toBeNull();
  });

  it('T035：送出後按取消，SW 回 { ok: true } → 仍切到「已丟掉這次打包」空狀態', async () => {
    const reply = await sendPendingDiscard();
    act(() => q('preview-discard-cancel')!.click());
    expect(q('preview-banner')?.hasAttribute('data-confirming')).toBe(false);

    reply({ ok: true });
    await flush();
    expect(q('preview-empty')?.getAttribute('data-reason')).toBe('discarded');
    expect(q('preview-empty-title')?.textContent).toBe('previewDiscardedTitle');
    expect(q('preview-banner')).toBeNull();
  });

  /** T038：送出 → 取消 → 再進確認態 → 按「確定」（請求仍在進行中，認領它） */
  async function reclaimPendingDiscard() {
    const reply = await sendPendingDiscard();
    act(() => q('preview-discard-cancel')!.click());
    expect(q('preview-banner')?.hasAttribute('data-confirming')).toBe(false);
    act(() => q('preview-discard')!.click());
    expect(q('preview-banner')?.getAttribute('data-confirming')).toBe('true');
    act(() => q('preview-discard-confirm')!.click());
    await flush();
    // 不重送：仍只有第一次的請求
    expect(sendMessage).toHaveBeenCalledTimes(1);
    expect(q('preview-banner')?.getAttribute('data-confirming')).toBe('true');
    return reply;
  }

  it('T038：送出→取消→再進確認態→按確定，遲到的失敗 → 顯示錯誤，且不重送', async () => {
    const reply = await reclaimPendingDiscard();
    expect(q('preview-discard-error')).toBeNull();

    reply({ ok: false });
    await flush();
    expect(q('preview-banner')?.getAttribute('data-confirming')).toBe('true');
    expect(q('preview-discard-error')?.textContent).toBe('previewDiscardFailed');
    expect(q('preview-empty')).toBeNull();
    expect(sendMessage).toHaveBeenCalledTimes(1);
  });

  it('T038：送出→取消→再進確認態→按確定，回覆成功 → 切到「已丟掉這次打包」空狀態', async () => {
    const reply = await reclaimPendingDiscard();

    reply({ ok: true });
    await flush();
    expect(q('preview-empty')?.getAttribute('data-reason')).toBe('discarded');
    expect(q('preview-empty-title')?.textContent).toBe('previewDiscardedTitle');
    expect(q('preview-banner')).toBeNull();
    expect(sendMessage).toHaveBeenCalledTimes(1);
  });

  it('T038：送出→取消→再進確認態→按確定→再取消，遲到的失敗 → 不顯示；再進確認態也沒有錯誤', async () => {
    const reply = await reclaimPendingDiscard();
    act(() => q('preview-discard-cancel')!.click());
    expect(q('preview-banner')?.hasAttribute('data-confirming')).toBe(false);

    reply({ ok: false });
    await flush();
    expect(q('preview-empty')).toBeNull();
    expect(q('preview-banner')?.hasAttribute('data-confirming')).toBe(false);
    expect(q('preview-discard-error')).toBeNull();

    act(() => q('preview-discard')!.click());
    expect(q('preview-banner')?.getAttribute('data-confirming')).toBe('true');
    expect(q('preview-discard-error')).toBeNull();
    expect(sendMessage).toHaveBeenCalledTimes(1);
  });

  // T048：失敗回覆抵達時人在確認態（錯誤會被畫出來），讓「取消時作廢認領」有獨立鑑別力
  it('T048：認領→再取消→再進確認態但不按確定，遲到的失敗 → 不顯示錯誤', async () => {
    const reply = await reclaimPendingDiscard();
    act(() => q('preview-discard-cancel')!.click());
    expect(q('preview-banner')?.hasAttribute('data-confirming')).toBe(false);
    act(() => q('preview-discard')!.click());
    expect(q('preview-banner')?.getAttribute('data-confirming')).toBe('true');

    reply({ ok: false });
    await flush();
    expect(q('preview-banner')?.getAttribute('data-confirming')).toBe('true');
    expect(q('preview-discard-error')).toBeNull();
    expect(q('preview-empty')).toBeNull();
    expect(sendMessage).toHaveBeenCalledTimes(1);
  });

  it('T032：錯誤提示文案 en／zh_TW 都有，且照美術指示 R017', () => {
    const en = enPreview as Record<string, { message: string }>;
    const zh = zhPreview as Record<string, { message: string }>;
    expect(en.previewDiscardFailed!.message).toBe(
      'Could not discard this pack. Try again or close this tab.',
    );
    expect(zh.previewDiscardFailed!.message).toBe('無法丟掉這次打包，請再試一次或關閉分頁。');
  });

  it('直接開不存在的 pack：顯示「已過期」標題與分頁標題，不送 discardPack', async () => {
    await openApp('no-such-pack');
    expect(q('preview-empty')?.getAttribute('data-reason')).toBe('expired');
    expect(q('preview-empty-title')?.textContent).toBe('previewEmptyTitle');
    expect(q('preview-empty-next')?.textContent).toBe('previewEmptyNext');
    expect(document.title).toBe('previewDocTitleExpired');
    expect(sendMessage).not.toHaveBeenCalled();
  });

  it('已過期的 pack（超過 30 分鐘）：同樣是「已過期」', async () => {
    stored.set('pending:p1', { ...navPack, createdAt: Date.now() - PENDING_TTL_MS });
    await openApp('p1');
    expect(q('preview-empty-title')?.textContent).toBe('previewEmptyTitle');
    expect(document.title).toBe('previewDocTitleExpired');
  });

  it('EmptyState：兩種都用中性灰圖示（不用紅、綠）；預設是已過期', () => {
    act(() => {
      render(<EmptyState reason="discarded" />, host);
    });
    const discardedIcon = q('preview-empty')!.querySelector('div')!;
    expect(discardedIcon.className).toContain('text-slate-600');
    expect(discardedIcon.className).not.toMatch(/red|green|emerald/);
    expect(discardedIcon.querySelector('path')?.getAttribute('d')).toBe('M3.5 8.5l3 3 6-6.5');

    render(null, host);
    act(() => {
      render(<EmptyState />, host);
    });
    expect(q('preview-empty')?.getAttribute('data-reason')).toBe('expired');
    expect(q('preview-empty')!.querySelector('div')!.className).toContain('text-slate-500');
  });

  it('空狀態文案：說明不出現內部用語 Pending；en／zh_TW 都有新字串', () => {
    const en = enPreview as Record<string, { message: string }>;
    const zh = zhPreview as Record<string, { message: string }>;
    expect(en.previewEmptyBody!.message).toBe(
      'Packs are cleared after 30 minutes or when Chrome closes.',
    );
    expect(en.previewEmptyBody!.message).not.toMatch(/pending/i);
    expect(en.previewEmptyNext!.message).toBe(
      'To try again, go back to the page and reproduce the bug.',
    );
    expect(zh.previewEmptyNext!.message).toBe('要重來的話，回到原頁面再重現一次 Bug。');
    expect(en.previewDiscardedTitle!.message).toBe('Pack discarded');
    expect(zh.previewDiscardedTitle!.message).toBe('已丟掉這次打包');
    expect(en.previewDocTitleDiscarded!.message).toBe('BugPack · Pack discarded');
    expect(zh.previewDocTitleDiscarded!.message).toBe('BugPack · 已丟掉這次打包');
    expect(Object.keys(en).sort()).toEqual(Object.keys(zh).sort());
  });
});
