// 畫面截圖列與放大檢視層（T077）：狀態字串、回呼、Esc 與焦點、解碼失敗、closed shadow root
// 真實像素、尺寸與等高由 tests/e2e/drawer-shot.spec.ts 驗證
import { act } from 'preact/test-utils';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Drawer, isCloseKey, type DrawerProps } from '../src/content/ui/Drawer.tsx';
import { installKeyGuard } from '../src/content/ui/keyGuard.ts';
import { mountRoot, type MountedRoot } from '../src/content/ui/mountRoot.ts';
import { decodeShot } from '../src/content/ui/shotImage.ts';
import { installI18nShim } from '../src/dev/i18nShim.ts';
import type { BugPackPayload } from '../src/types/index.ts';

vi.mock('../src/content/ui/shotImage.ts', () => ({ decodeShot: vi.fn() }));

type Shot = NonNullable<DrawerProps['shot']>;
type Bitmap = { width: number; height: number; close: ReturnType<typeof vi.fn> };

const DATA_URL = 'data:image/jpeg;base64,U0VDUkVU';
const OK: Shot = { id: 'a', status: 'ok', kind: 'capture', dataUrl: DATA_URL };

const PAYLOAD: BugPackPayload = {
  url: 'http://localhost:3000/x',
  viewport: '1280x800',
  userAgent: 'test',
  mode: 'dashcam',
  durationSec: 15,
  promptPreset: 'generic',
  events: [{ id: 'e1', type: 'console', timestamp: 1, level: 'error', message: 'boom', count: 1 }],
  redactionSummary: { totalRedacted: 0, breakdown: {} },
  estimatedTokens: 1850,
  lateInjection: false,
  notCaptured: [],
  dropped: { quota: 0, expired: 0 },
};

let root: MountedRoot;
let restoreI18n: () => void;
let current: DrawerProps;

function makeBitmap(width = 1600, height = 900): Bitmap {
  return { width, height, close: vi.fn() };
}

/** 渲染（或沿用上次的 props 只改一部分），並等解碼的 Promise 跑完 */
async function show(props: Partial<DrawerProps>): Promise<void> {
  current = { ...current, ...props };
  await act(async () => {
    root.render(<Drawer {...current} />);
  });
}

function q(testId: string): HTMLElement | null {
  return root.shadowRoot.querySelector<HTMLElement>(`[data-testid="${testId}"]`);
}

async function click(testId: string): Promise<void> {
  const el = q(testId);
  if (!el) throw new Error(`找不到 ${testId}`);
  await act(async () => el.click());
}

function focusedId(): string | undefined {
  return (root.shadowRoot.activeElement as HTMLElement | null)?.dataset.testid;
}

async function pressEscape(): Promise<void> {
  const target = root.shadowRoot.activeElement ?? root.host;
  await act(async () => {
    target.dispatchEvent(
      new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, composed: true }),
    );
  });
}

beforeEach(() => {
  restoreI18n = installI18nShim();
  root = mountRoot();
  vi.mocked(decodeShot).mockReset();
  vi.mocked(decodeShot).mockImplementation(async () => makeBitmap() as unknown as ImageBitmap);
  vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockImplementation(
    () => ({ fillRect: vi.fn(), strokeRect: vi.fn(), drawImage: vi.fn() }) as unknown as never,
  );
  current = {
    state: 'ready',
    payload: PAYLOAD,
    markdown: '## Bug Report',
    onClose: vi.fn(),
    onPresetChange: vi.fn(),
    onNoteChange: vi.fn(),
    onShotRemove: vi.fn(),
    onShotRestore: vi.fn(),
    onShotDecodeError: vi.fn(),
  };
});

afterEach(() => {
  act(() => root.destroy());
  restoreI18n();
  vi.restoreAllMocks();
});

describe('縮圖列的五種狀態', () => {
  const IN_TEXT = 'No sensitive data detected in text';
  const cases: [string, Shot, string, string[]][] = [
    [
      '有圖',
      OK,
      'en',
      ['Screenshot', 'Remove', "Images aren't auto-redacted. Check before sending."],
    ],
    [
      '換頁後有圖',
      { ...OK, kind: 'afterNavigation' },
      'en',
      [
        'Screenshot (after navigation)',
        'Remove',
        "Images aren't auto-redacted. Check before sending.",
      ],
    ],
    ['已移除', { ...OK, status: 'removed' }, 'en', ['Screenshot not included', 'Undo']],
    [
      '沒拍到',
      { ...OK, status: 'failed' },
      'en',
      ["No screenshot this time. The text isn't affected."],
    ],
    [
      '換頁後在其他網站',
      { ...OK, status: 'otherSite', kind: 'afterNavigation' },
      'en',
      ['No screenshot: the tab had moved to another site.'],
    ],
    ['有圖', OK, 'zh_TW', ['畫面截圖', '移除', '圖片不會自動遮蔽，送出前請先看一眼。']],
    [
      '換頁後有圖',
      { ...OK, kind: 'afterNavigation' },
      'zh_TW',
      ['畫面截圖（換頁後）', '移除', '圖片不會自動遮蔽，送出前請先看一眼。'],
    ],
    ['已移除', { ...OK, status: 'removed' }, 'zh_TW', ['不附截圖', '復原']],
    ['沒拍到', { ...OK, status: 'failed' }, 'zh_TW', ['這次沒有截圖，文字內容不受影響。']],
    [
      '換頁後在其他網站',
      { ...OK, status: 'otherSite' },
      'zh_TW',
      ['換頁後已在其他網站，所以沒有附上截圖。'],
    ],
  ];

  it.each(cases)('%s（%#）', async (_name, shot, lang, texts) => {
    restoreI18n();
    restoreI18n = installI18nShim(lang);
    await show({ shot });
    // 逐一比對列內的文字節點：多出或缺少字串都會失敗
    const walker = document.createTreeWalker(q('bp-shot')!, NodeFilter.SHOW_TEXT);
    const found: string[] = [];
    while (walker.nextNode()) found.push(walker.currentNode.textContent ?? '');
    expect(found).toEqual(texts);
    expect(q('bp-shot-thumb') !== null).toBe(shot.status === 'ok');
  });

  it('沒傳 shot：沒有截圖列，遮蔽標題與 token 是 v1.0 字串', async () => {
    await show({});
    expect(q('bp-shot')).toBeNull();
    expect(q('bp-redaction')!.textContent).not.toContain(IN_TEXT);
    expect(q('bp-summary')!.textContent).toContain('~1,850 tokens');
    expect(q('bp-summary')!.textContent).not.toContain('image');
  });

  it('有圖時遮蔽標題講明只看文字、token 加「＋圖片」；移除後回到原字串', async () => {
    await show({ shot: OK });
    expect(q('bp-redaction')!.textContent).toContain(IN_TEXT);
    expect(q('bp-summary')!.textContent).toContain('~1,850 tokens + image');
    await show({ shot: { ...OK, status: 'removed' } });
    expect(q('bp-redaction')!.textContent).not.toContain(IN_TEXT);
    expect(q('bp-summary')!.textContent).not.toContain('image');
  });

  it.each([
    [1, 'Auto-redacted in text: 1 redaction'],
    [3, 'Auto-redacted in text: 3 redactions'],
  ])('有圖、遮蔽 %i 處：%s', async (total, title) => {
    const payload = {
      ...PAYLOAD,
      redactionSummary: { totalRedacted: total, breakdown: { EMAIL: total } },
    };
    await show({ shot: OK, payload });
    expect(q('bp-redaction')!.querySelector('span')!.textContent).toBe(title);
  });

  it('位置：遮蔽卡之後、E1 提示卡之前', async () => {
    await show({
      shot: OK,
      payload: { ...PAYLOAD, events: [{ ...PAYLOAD.events[0]!, level: 'warn' } as never] },
    });
    const order = [...root.shadowRoot.querySelectorAll<HTMLElement>('[data-testid]')]
      .map((el) => el.dataset.testid)
      .filter((id) => ['bp-redaction', 'bp-shot', 'bp-notice'].includes(id!));
    expect(order).toEqual(['bp-redaction', 'bp-shot', 'bp-notice']);
  });

  it('首次提示只在 showShotTip 且有圖時出現；連結呼叫 onOpenShotSettings', async () => {
    await show({ shot: OK });
    expect(q('bp-shot-tip')).toBeNull();
    const onOpenShotSettings = vi.fn();
    await show({ showShotTip: true, onOpenShotSettings });
    expect(q('bp-shot-tip')!.textContent).toContain('BugPack attaches a screenshot automatically.');
    expect(q('bp-shot')!.contains(q('bp-shot-tip'))).toBe(false);
    await click('bp-shot-settings');
    expect(onOpenShotSettings).toHaveBeenCalledTimes(1);
    await show({ shot: { ...OK, status: 'removed' } });
    expect(q('bp-shot-tip')).toBeNull();
  });
});

describe('移除與復原', () => {
  it('各自呼叫回呼；焦點移到取代它的按鈕', async () => {
    const onShotRemove = vi.fn(() => void show({ shot: { ...OK, status: 'removed' } }));
    const onShotRestore = vi.fn(() => void show({ shot: OK }));
    await show({ shot: OK, onShotRemove, onShotRestore });

    q('bp-shot-remove')!.focus();
    await click('bp-shot-remove');
    expect(onShotRemove).toHaveBeenCalledTimes(1);
    expect(onShotRestore).not.toHaveBeenCalled();
    expect(focusedId()).toBe('bp-shot-restore');

    await click('bp-shot-restore');
    expect(onShotRestore).toHaveBeenCalledTimes(1);
    expect(focusedId()).toBe('bp-shot-remove');
  });

  it('檢視層內移除：關閉檢視層、呼叫 onShotRemove、焦點到「復原」；復原後不會自己又打開', async () => {
    const onShotRemove = vi.fn(() => void show({ shot: { ...OK, status: 'removed' } }));
    await show({ shot: OK, onShotRemove });
    await click('bp-shot-thumb');
    await click('bp-shot-viewer-remove');
    expect(onShotRemove).toHaveBeenCalledTimes(1);
    expect(q('bp-shot-viewer')).toBeNull();
    expect(focusedId()).toBe('bp-shot-restore');
    await show({ shot: OK });
    expect(q('bp-shot-viewer')).toBeNull();
  });
});

describe('檢視層', () => {
  it('在 <aside> 外面；開啟時焦點在關閉鈕，關閉後回縮圖', async () => {
    await show({ shot: OK });
    await click('bp-shot-thumb');
    expect(q('bp-state')!.contains(q('bp-shot-viewer'))).toBe(false);
    expect(focusedId()).toBe('bp-shot-viewer-close');
    await click('bp-shot-viewer-close');
    expect(q('bp-shot-viewer')).toBeNull();
    expect(focusedId()).toBe('bp-shot-thumb');
  });

  it('點圖在符合視窗與 100% 之間切換', async () => {
    await show({ shot: OK });
    await click('bp-shot-thumb');
    const zoom = () => q('bp-shot-viewer')!.dataset.shotZoom;
    expect(zoom()).toBe('fit');
    await click('bp-shot-viewer-image');
    expect(zoom()).toBe('full');
    await click('bp-shot-viewer-image');
    expect(zoom()).toBe('fit');
  });

  it('點舞台空白處關閉，點圖不關閉', async () => {
    await show({ shot: OK });
    await click('bp-shot-thumb');
    await click('bp-shot-viewer-image');
    expect(q('bp-shot-viewer')).not.toBeNull();
    await click('bp-shot-stage');
    expect(q('bp-shot-viewer')).toBeNull();
  });

  it('Esc 第一次只關檢視層、焦點回縮圖；第二次才 onClose', async () => {
    await show({ shot: OK });
    await click('bp-shot-thumb');
    await pressEscape();
    expect(q('bp-shot-viewer')).toBeNull();
    expect(current.onClose).not.toHaveBeenCalled();
    expect(focusedId()).toBe('bp-shot-thumb');
    await pressEscape();
    expect(current.onClose).toHaveBeenCalledTimes(1);
  });

  it('page 版：第一次 Esc 關檢視層，第二次也不呼叫 onClose', async () => {
    await show({ shot: OK, variant: 'page' });
    await click('bp-shot-thumb');
    await pressEscape();
    expect(q('bp-shot-viewer')).toBeNull();
    expect(focusedId()).toBe('bp-shot-thumb');
    await pressEscape();
    expect(current.onClose).not.toHaveBeenCalled();
  });

  it('裝了 keyGuard（Esc 進不了抽屜）：靠 escapeRef 得到同樣的兩段行為', async () => {
    const escapeRef: NonNullable<DrawerProps['escapeRef']> = { current: null };
    await show({ shot: OK, escapeRef });
    const uninstall = installKeyGuard(() => root.host, {
      onGuardedKey: (event) => {
        if (isCloseKey(event) && !escapeRef.current?.()) current.onClose();
      },
    });
    try {
      await click('bp-shot-thumb');
      await pressEscape();
      expect(q('bp-shot-viewer')).toBeNull();
      expect(current.onClose).not.toHaveBeenCalled();
      await pressEscape();
      expect(current.onClose).toHaveBeenCalledTimes(1);
    } finally {
      uninstall();
    }
  });

  it('escapeRef：沒開回 false；開著回 true 並關閉，馬上再叫回 false；卸載後為 null', async () => {
    const escapeRef: NonNullable<DrawerProps['escapeRef']> = { current: null };
    await show({ shot: OK, escapeRef });
    expect(escapeRef.current!()).toBe(false);
    await click('bp-shot-thumb');
    const results: boolean[] = [];
    await act(async () => {
      results.push(escapeRef.current!(), escapeRef.current!());
    });
    expect(results).toEqual([true, false]);
    expect(q('bp-shot-viewer')).toBeNull();
    act(() => root.render(null));
    expect(escapeRef.current).toBeNull();
  });

  it.each([
    ['換新 id', { ...OK, id: 'b' }, 'bp-shot-thumb'],
    ['降為 failed', { ...OK, status: 'failed' as const }, 'bp-state'],
  ])('檢視層開著時%s：關閉，焦點留在抽屜裡', async (_name, next, focus) => {
    const escapeRef: NonNullable<DrawerProps['escapeRef']> = { current: null };
    await show({ shot: OK, escapeRef });
    await click('bp-shot-thumb');
    await show({ shot: next });
    expect(q('bp-shot-viewer')).toBeNull();
    expect(escapeRef.current!()).toBe(false);
    expect(focusedId()).toBe(focus);
    // 換回原本那張也不會自己打開
    await show({ shot: OK });
    expect(q('bp-shot-viewer')).toBeNull();
  });

  it('所有按鈕都有無障礙名稱', async () => {
    await show({ shot: OK });
    await click('bp-shot-thumb');
    const name = (id: string) => q(id)!.getAttribute('aria-label') ?? q(id)!.textContent;
    expect(name('bp-shot-thumb')).toBe('View screenshot larger');
    expect(name('bp-shot-remove')).toBe('Remove');
    expect(name('bp-shot-viewer')).toBe('Screenshot');
    expect(name('bp-shot-viewer-remove')).toBe('Remove');
    expect(name('bp-shot-viewer-close')).toBe('Close screenshot');
    expect(name('bp-shot-viewer-image')).toBe('Switch to 100% actual size');
    await click('bp-shot-viewer-image');
    expect(name('bp-shot-viewer-image')).toBe('Zoom to fit window');
  });

  it('打包中 → 完成：抽屜本體是同一個元素（外層多一層 Fragment 不可造成重新掛載）', async () => {
    vi.useFakeTimers();
    try {
      await show({ state: 'packing' });
      act(() => void vi.advanceTimersByTime(301));
      const aside = q('bp-state');
      expect(aside).not.toBeNull();
      await show({ state: 'ready', shot: OK });
      expect(q('bp-state')).toBe(aside);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('解碼', () => {
  it('壞圖：以正確 id 回報剛好 1 次，重新渲染、進出全文、開檢視層都不重複', async () => {
    vi.mocked(decodeShot).mockResolvedValue(null);
    await show({ shot: OK });
    await show({ shot: { ...OK } });
    await click('bp-fulltext');
    await click('bp-back');
    await click('bp-shot-thumb');
    expect(vi.mocked(decodeShot).mock.calls.length).toBeGreaterThan(1);
    expect(current.onShotDecodeError).toHaveBeenCalledTimes(1);
    expect(current.onShotDecodeError).toHaveBeenCalledWith('a');
  });

  it('status 是 ok 但沒有 dataUrl：也當解碼失敗', async () => {
    vi.mocked(decodeShot).mockImplementation(async (url) =>
      url === '' ? null : (makeBitmap() as unknown as ImageBitmap),
    );
    await show({ shot: { id: 'n', status: 'ok', kind: 'capture' } });
    expect(current.onShotDecodeError).toHaveBeenCalledWith('n');
  });

  it.each([
    ['換圖', { ...OK, id: 'b' }],
    ['移除', { ...OK, status: 'removed' as const }],
  ])('%s後舊圖才失敗：不回報', async (_name, next) => {
    let finish!: (bitmap: null) => void;
    vi.mocked(decodeShot).mockImplementationOnce(() => new Promise((r) => (finish = r)));
    await show({ shot: OK });
    await show({ shot: next });
    await act(async () => finish(null));
    expect(current.onShotDecodeError).not.toHaveBeenCalled();
  });

  it('卸載後才解完：不畫圖，bitmap 有釋放', async () => {
    let finish!: (bitmap: ImageBitmap) => void;
    vi.mocked(decodeShot).mockImplementationOnce(() => new Promise((r) => (finish = r)));
    await show({ shot: OK });
    act(() => root.render(null));
    const bitmap = makeBitmap();
    await act(async () => finish(bitmap as unknown as ImageBitmap));
    expect(bitmap.close).toHaveBeenCalledTimes(1);
    expect(HTMLCanvasElement.prototype.getContext).not.toHaveBeenCalled();
  });

  it('縮圖與檢視層各自的 bitmap 都有釋放', async () => {
    const bitmaps: Bitmap[] = [];
    vi.mocked(decodeShot).mockImplementation(async () => {
      bitmaps.push(makeBitmap());
      return bitmaps.at(-1) as unknown as ImageBitmap;
    });
    await show({ shot: OK });
    await click('bp-shot-thumb');
    act(() => root.render(null));
    expect(bitmaps.length).toBe(2);
    for (const bitmap of bitmaps) expect(bitmap.close).toHaveBeenCalledTimes(1);
  });

  it('畫布取不到 2d context：也走解碼失敗', async () => {
    vi.mocked(HTMLCanvasElement.prototype.getContext).mockReturnValue(null);
    await show({ shot: OK });
    expect(current.onShotDecodeError).toHaveBeenCalledTimes(1);
  });
});

describe('closed shadow root', () => {
  it('插入 DOM 之前就建好 closed root；canvas 只在裡面，宿主標尺寸', async () => {
    const original = Element.prototype.attachShadow;
    const created: { host: Element; mode: string; connected: boolean; root: ShadowRoot }[] = [];
    vi.spyOn(Element.prototype, 'attachShadow').mockImplementation(function (
      this: Element,
      init: ShadowRootInit,
    ) {
      const connected = this.isConnected || this.parentNode !== null;
      const shadow = original.call(this, init);
      created.push({ host: this, mode: init.mode, connected, root: shadow });
      return shadow;
    });
    await show({ shot: OK });
    expect(created).toHaveLength(1);
    const [entry] = created;
    expect(entry).toMatchObject({ mode: 'closed', connected: false });
    expect(entry!.host.tagName).toBe('DIV');
    expect(entry!.host.shadowRoot).toBeNull();
    expect(entry!.root.querySelectorAll('canvas')).toHaveLength(1);
    expect(root.shadowRoot.querySelector('canvas, img')).toBeNull();
    expect({ ...(entry!.host as HTMLElement).dataset }).toMatchObject({
      shotReady: 'true',
      shotWidth: '1600',
      shotHeight: '900',
    });
  });

  it('attachShadow 丟錯：走解碼失敗，open shadow root 裡沒有 canvas', async () => {
    vi.spyOn(Element.prototype, 'attachShadow').mockImplementation(() => {
      throw new DOMException('blocked', 'NotSupportedError');
    });
    await show({ shot: OK });
    expect(current.onShotDecodeError).toHaveBeenCalledTimes(1);
    expect(current.onShotDecodeError).toHaveBeenCalledWith('a');
    expect(root.shadowRoot.querySelector('canvas')).toBeNull();
    expect(q('bp-shot-canvas')).toBeNull();
  });
});
