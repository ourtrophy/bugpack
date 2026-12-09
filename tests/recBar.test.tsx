// RecBar（T017）：300 筆上限提示的顯示條件、角落吸附計算、計時格式；元件的附帶條優先序、確認列焦點、按鈕回呼
import { act } from 'preact/test-utils';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mountRoot, RECBAR_TAG, type MountedRoot } from '../src/content/ui/mountRoot.ts';
import {
  clampPoint,
  cornerAnchor,
  cornerMargin,
  cornerPoint,
  DRAWER_GAP_PX,
  DRAWER_WIDTH_PX,
  drawerInset,
  formatElapsed,
  isCapReached,
  nearestCorner,
  RecBar,
  recBarWidth,
  SNAP_MS,
  type RecBarProps,
  type RecBarStatus,
} from '../src/content/ui/RecBar.tsx';
import { installI18nShim } from '../src/dev/i18nShim.ts';
import { LIMITS } from '../src/types/index.ts';

describe('isCapReached（300 筆上限提示）', () => {
  it('總數未到上限且沒丟過：不顯示', () => {
    expect(isCapReached(0, 0)).toBe(false);
    expect(isCapReached(LIMITS.bufferTotal - 1, 0)).toBe(false);
  });

  it('總數到達 LIMITS.bufferTotal：顯示', () => {
    expect(isCapReached(LIMITS.bufferTotal, 0)).toBe(true);
    expect(isCapReached(LIMITS.bufferTotal + 1, 0)).toBe(true);
  });

  it('總數沒到但分類配額已丟過（dropped.quota > 0）：顯示', () => {
    expect(isCapReached(151, 1)).toBe(true);
    expect(isCapReached(0, 1)).toBe(true);
  });
});

describe('nearestCorner（放開時吸附的角落）', () => {
  const viewport = { width: 1000, height: 800 };
  const size = { width: 360, height: 46 };

  it('中心點在四個象限各自對應 tl／tr／bl／br', () => {
    expect(nearestCorner({ left: 10, top: 10, ...size }, viewport)).toBe('tl');
    expect(nearestCorner({ left: 600, top: 10, ...size }, viewport)).toBe('tr');
    expect(nearestCorner({ left: 10, top: 700, ...size }, viewport)).toBe('bl');
    expect(nearestCorner({ left: 600, top: 700, ...size }, viewport)).toBe('br');
  });

  it('以中心點判斷而非左上角：左上角在左半、中心在右半 → 右', () => {
    // left 400 < 500，但中心 400 + 180 = 580 ≥ 500
    expect(nearestCorner({ left: 400, top: 10, ...size }, viewport)).toBe('tr');
    // 中心 319 + 180 = 499 < 500
    expect(nearestCorner({ left: 319, top: 10, ...size }, viewport)).toBe('tl');
  });

  it('剛好在中線上算右／下', () => {
    expect(nearestCorner({ left: 320, top: 377, ...size }, viewport)).toBe('br');
  });
});

describe('角落定位', () => {
  it('邊距：視窗 < 480px 為 8px，否則 16px', () => {
    expect(cornerMargin(360)).toBe(8);
    expect(cornerMargin(479)).toBe(8);
    expect(cornerMargin(480)).toBe(16);
    expect(cornerMargin(1280)).toBe(16);
  });

  it('錨點：各角用對應的 top/bottom、left/right', () => {
    expect(cornerAnchor('br', 16)).toEqual({ bottom: '16px', right: '16px' });
    expect(cornerAnchor('bl', 16)).toEqual({ bottom: '16px', left: '16px' });
    expect(cornerAnchor('tr', 8)).toEqual({ top: '8px', right: '8px' });
    expect(cornerAnchor('tl', 8)).toEqual({ top: '8px', left: '8px' });
  });

  it('角落換算 left/top（吸附動畫終點）', () => {
    const size = { width: 360, height: 46 };
    const viewport = { width: 1000, height: 800 };
    expect(cornerPoint('tl', size, viewport, 16)).toEqual({ left: 16, top: 16 });
    expect(cornerPoint('br', size, viewport, 16)).toEqual({ left: 624, top: 738 });
    expect(cornerPoint('tr', size, viewport, 16)).toEqual({ left: 624, top: 16 });
    expect(cornerPoint('bl', size, viewport, 16)).toEqual({ left: 16, top: 738 });
  });

  it('T031 讓位常數：抽屜 420、淨距 24（美術 R016）', () => {
    expect(DRAWER_WIDTH_PX).toBe(420);
    expect(DRAWER_GAP_PX).toBe(24);
    expect(drawerInset(true, 1280)).toBe(420);
    expect(drawerInset(true, 360)).toBe(360);
    expect(drawerInset(false, 1280)).toBe(0);
    expect(recBarWidth(1280)).toBe(360);
    expect(recBarWidth(360)).toBe(344);
  });

  it('T031 錨點讓位：rightInset=420（1280 寬）右側角落 right=444，左側角落不受影響', () => {
    const avoid = { rightInset: 420, viewportWidth: 1280, barWidth: 360 };
    expect(cornerAnchor('br', 16, avoid)).toEqual({ bottom: '16px', right: '444px' });
    expect(cornerAnchor('tr', 16, avoid)).toEqual({ top: '16px', right: '444px' });
    expect(cornerAnchor('bl', 16, avoid)).toEqual({ bottom: '16px', left: '16px' });
    expect(cornerAnchor('tl', 16, avoid)).toEqual({ top: '16px', left: '16px' });
    // rightInset=0＝不讓位，與沒帶 avoid 相同
    expect(cornerAnchor('br', 16, { ...avoid, rightInset: 0 })).toEqual({
      bottom: '16px',
      right: '16px',
    });
    // 門檻 820：剛好放得下（左緣 16）
    expect(cornerAnchor('br', 16, { ...avoid, viewportWidth: 820 })).toEqual({
      bottom: '16px',
      right: '444px',
    });
  });

  it('T031 錨點讓位：空間不夠（800、819、窄視窗）改左側錨點 left=margin', () => {
    expect(cornerAnchor('br', 16, { rightInset: 420, viewportWidth: 800, barWidth: 360 })).toEqual({
      bottom: '16px',
      left: '16px',
    });
    expect(cornerAnchor('tr', 16, { rightInset: 420, viewportWidth: 819, barWidth: 360 })).toEqual({
      top: '16px',
      left: '16px',
    });
    expect(cornerAnchor('br', 8, { rightInset: 360, viewportWidth: 360, barWidth: 344 })).toEqual({
      bottom: '8px',
      left: '8px',
    });
  });

  it('T031 吸附終點讓位：與錨點一致；rightInset 預設 0 時結果不變', () => {
    const size = { width: 360, height: 46 };
    expect(cornerPoint('br', size, { width: 1280, height: 720 }, 16, 420)).toEqual({
      left: 476,
      top: 658,
    });
    expect(cornerPoint('tr', size, { width: 1280, height: 720 }, 16, 420)).toEqual({
      left: 476,
      top: 16,
    });
    expect(cornerPoint('bl', size, { width: 1280, height: 720 }, 16, 420)).toEqual({
      left: 16,
      top: 658,
    });
    expect(cornerPoint('br', size, { width: 800, height: 600 }, 16, 420)).toEqual({
      left: 16,
      top: 538,
    });
    expect(cornerPoint('br', size, { width: 1280, height: 720 }, 16, 0)).toEqual({
      left: 904,
      top: 658,
    });
  });

  it('拖曳中夾在視窗內', () => {
    const size = { width: 360, height: 46 };
    const viewport = { width: 1000, height: 800 };
    expect(clampPoint({ left: -50, top: -50 }, size, viewport, 16)).toEqual({ left: 16, top: 16 });
    expect(clampPoint({ left: 900, top: 900 }, size, viewport, 16)).toEqual({
      left: 624,
      top: 738,
    });
    expect(clampPoint({ left: 300, top: 300 }, size, viewport, 16)).toEqual({
      left: 300,
      top: 300,
    });
  });
});

describe('formatElapsed', () => {
  it('mm:ss 兩位補零；超過 1 小時分鐘繼續累加；負值算 0', () => {
    expect(formatElapsed(0)).toBe('00:00');
    expect(formatElapsed(2_999)).toBe('00:02');
    expect(formatElapsed(65_000)).toBe('01:05');
    expect(formatElapsed(3_600_000)).toBe('60:00');
    expect(formatElapsed(-5_000)).toBe('00:00');
  });
});

// ---------- 元件 ----------

let root: MountedRoot;
let restoreI18n: () => void;
let status: RecBarStatus;
let clock: number;

function renderBar(props: Partial<RecBarProps> = {}): RecBarProps {
  const full: RecBarProps = {
    startedAt: 1_000,
    corner: 'br',
    showTip: false,
    packing: false,
    packError: false,
    readStatus: () => status,
    onStop: vi.fn(),
    onDiscard: vi.fn(),
    onDismissTip: vi.fn(),
    onCornerChange: vi.fn(),
    drawerOpen: false,
    now: () => clock,
    ...props,
  };
  act(() => root.render(<RecBar {...full} />));
  return full;
}

function q(testId: string): HTMLElement | null {
  return root.shadowRoot.querySelector<HTMLElement>(`[data-testid="${testId}"]`);
}

beforeEach(() => {
  vi.useFakeTimers();
  restoreI18n = installI18nShim();
  root = mountRoot(RECBAR_TAG);
  status = { count: 0, droppedQuota: 0 };
  clock = 1_000;
});

afterEach(() => {
  act(() => root.destroy());
  restoreI18n();
  vi.useRealTimers();
});

describe('RecBar 元件', () => {
  it('掛在 <bugpack-recbar> 宿主；每秒更新計時與事件數（en 單複數）', async () => {
    expect(root.host.tagName.toLowerCase()).toBe('bugpack-recbar');
    status = { count: 1, droppedQuota: 0 };
    renderBar();
    expect(q('bp-recbar-timer')?.textContent).toBe('00:00');
    expect(q('bp-recbar-count')?.textContent).toBe('1 event');

    status = { count: 12, droppedQuota: 0 };
    clock = 3_500;
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1_000);
    });
    expect(q('bp-recbar-timer')?.textContent).toBe('00:02');
    expect(q('bp-recbar-count')?.textContent).toBe('12 events');
  });

  it('計時對齊 startedAt 的整秒：掛載時已過 0.7 秒，再 0.3 秒就顯示 00:01（不慢近 1 秒）', async () => {
    clock = 1_700; // startedAt 1_000 → 已過 700ms
    renderBar();
    expect(q('bp-recbar-timer')?.textContent).toBe('00:00');

    clock = 1_999;
    await act(async () => {
      await vi.advanceTimersByTimeAsync(299);
    });
    expect(q('bp-recbar-timer')?.textContent).toBe('00:00');

    clock = 2_000;
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1);
    });
    expect(q('bp-recbar-timer')?.textContent).toBe('00:01');

    // 下一次也排在整秒：再 1 秒到 00:02
    clock = 3_000;
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1_000);
    });
    expect(q('bp-recbar-timer')?.textContent).toBe('00:02');
  });

  it('300 筆：count 到上限或 dropped.quota > 0 時顯示琥珀條，不顯示首次提示', async () => {
    renderBar({ showTip: true });
    expect(q('bp-recbar-cap')).toBeNull();
    expect(q('bp-recbar-tip')).not.toBeNull();

    status = { count: 200, droppedQuota: 3 };
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1_000);
    });
    // T028 #13：文案不再寫固定數字
    expect(q('bp-recbar-cap')?.textContent).toBe(
      'Too many events — older ones are being dropped. Stop soon.',
    );
    expect(q('bp-recbar-cap')?.getAttribute('role')).toBe('status');
    expect(q('bp-recbar-tip')).toBeNull();
  });

  it('打包失敗優先於 300 筆；錯誤條的 [放棄] 進確認列，停止並打包可重試', () => {
    status = { count: LIMITS.bufferTotal, droppedQuota: 0 };
    const props = renderBar({ packError: true, showTip: true });
    expect(q('bp-recbar-error')?.getAttribute('role')).toBe('alert');
    expect(q('bp-recbar-cap')).toBeNull();
    expect(q('bp-recbar-tip')).toBeNull();

    const stop = q('bp-recbar-stop') as HTMLButtonElement;
    expect(stop.disabled).toBe(false);
    act(() => stop.click());
    expect(props.onStop).toHaveBeenCalledTimes(1);

    act(() => q('bp-recbar-error-discard')!.click());
    expect(q('bp-recbar-confirm')).not.toBeNull();
    expect(props.onDiscard).not.toHaveBeenCalled();
  });

  it('打包中：停止並打包停用', () => {
    renderBar({ packing: true });
    expect((q('bp-recbar-stop') as HTMLButtonElement).disabled).toBe(true);
  });

  it('× → 確認列（焦點在繼續錄、收起附帶條）→ 繼續錄回主列（焦點回 ×）→ 再 × → 放棄', () => {
    const props = renderBar({ showTip: true });
    act(() => q('bp-recbar-discard')!.click());
    expect(q('bp-recbar-confirm')).not.toBeNull();
    expect(q('bp-recbar-tip')).toBeNull();
    expect(root.shadowRoot.activeElement).toBe(q('bp-recbar-confirm-continue'));

    act(() => q('bp-recbar-confirm-continue')!.click());
    expect(q('bp-recbar-confirm')).toBeNull();
    expect(q('bp-recbar-tip')).not.toBeNull();
    expect(root.shadowRoot.activeElement).toBe(q('bp-recbar-discard'));
    expect(props.onDiscard).not.toHaveBeenCalled();

    act(() => q('bp-recbar-discard')!.click());
    act(() => q('bp-recbar-confirm-discard')!.click());
    expect(props.onDiscard).toHaveBeenCalledTimes(1);
  });

  it('點首次提示＝onDismissTip', () => {
    const props = renderBar({ showTip: true });
    act(() => q('bp-recbar-tip')!.click());
    expect(props.onDismissTip).toHaveBeenCalledTimes(1);
  });

  it('角落：底角 flex-col-reverse＋錨點 right/bottom；頂角 flex-col＋top/left', () => {
    renderBar({ corner: 'br' });
    let bar = q('bp-recbar')!;
    expect(bar.className).toContain('flex-col-reverse');
    expect(bar.style.bottom).toBe('16px');
    expect(bar.style.right).toBe('16px');

    renderBar({ corner: 'tl' });
    bar = q('bp-recbar')!;
    expect(bar.className).not.toContain('flex-col-reverse');
    expect(bar.className).toContain('flex-col');
    expect(bar.style.top).toBe('16px');
    expect(bar.style.left).toBe('16px');
    expect(bar.style.bottom).toBe('');
  });

  it('拖曳：按鈕上按下再移動 >4px 不進入拖曳、不呼叫 onCornerChange；非按鈕區同樣動作會拖曳（對照組）', () => {
    const props = renderBar();
    const drag = (target: Element): void => {
      const init = { bubbles: true, composed: true, button: 0, pointerId: 1 };
      act(() => {
        target.dispatchEvent(new PointerEvent('pointerdown', { ...init, clientX: 100, clientY: 100 }));
      });
      act(() => {
        window.dispatchEvent(new PointerEvent('pointermove', { ...init, clientX: 120, clientY: 110 }));
      });
      act(() => {
        window.dispatchEvent(new PointerEvent('pointerup', { ...init, clientX: 120, clientY: 110 }));
      });
    };

    // 停止並打包、× 兩顆按鈕上：不拖
    drag(q('bp-recbar-stop')!);
    drag(q('bp-recbar-discard')!);
    expect(props.onCornerChange).not.toHaveBeenCalled();
    expect(q('bp-recbar')!.className).not.toContain('cursor-grabbing');

    // 對照組：事件數（非按鈕）上同樣動作會拖曳並吸附角落，證明上面的事件確實有送到
    drag(q('bp-recbar-count')!);
    expect(props.onCornerChange).toHaveBeenCalledTimes(1);
  });

  describe('T031：抽屜開著時讓位', () => {
    let restoreViewport: () => void;
    beforeEach(() => {
      // 視窗 1280×720（RecBar 用 documentElement.clientWidth || innerWidth）
      const spies = [
        vi.spyOn(document.documentElement, 'clientWidth', 'get').mockReturnValue(1280),
        vi.spyOn(document.documentElement, 'clientHeight', 'get').mockReturnValue(720),
      ];
      restoreViewport = () => spies.forEach((spy) => spy.mockRestore());
    });
    afterEach(() => restoreViewport());

    const settle = async (): Promise<void> => {
      await act(async () => {
        await vi.advanceTimersByTimeAsync(SNAP_MS + 50);
      });
    };

    it('br＋drawerOpen：首次掛載直接 right 444（不播動畫）；關掉後回 right 16；onCornerChange 都沒被呼叫', async () => {
      const props = renderBar({ corner: 'br', drawerOpen: true });
      let bar = q('bp-recbar')!;
      expect(bar.style.right).toBe('444px');
      expect(bar.style.bottom).toBe('16px');
      expect(bar.style.left).toBe('');
      expect(bar.className).not.toContain('bp-recbar-snap');
      expect(bar.dataset.corner).toBe('br');

      renderBar({ ...props, drawerOpen: false });
      await settle();
      bar = q('bp-recbar')!;
      expect(bar.style.right).toBe('16px');
      expect(bar.style.bottom).toBe('16px');
      expect(bar.style.left).toBe('');
      expect(bar.className).not.toContain('bp-recbar-snap');

      renderBar({ ...props, drawerOpen: true });
      await settle();
      bar = q('bp-recbar')!;
      expect(bar.style.right).toBe('444px');
      expect(bar.dataset.corner).toBe('br');
      expect(props.onCornerChange).not.toHaveBeenCalled();
    });

    it('drawerOpen 改變時用 .bp-recbar-snap 從目前位置滑到讓位後位置（left/top 補間），結束交回錨點', async () => {
      const props = renderBar({ corner: 'br', drawerOpen: false });
      renderBar({ ...props, drawerOpen: true });
      // layout effect 內 getBoundingClientRect() 強制排版後設終點：開過渡、終點為讓位後的 left/top（1280 - 444 - 寬）
      await act(async () => {
        await vi.advanceTimersByTimeAsync(20);
      });
      const bar = q('bp-recbar')!;
      expect(bar.className).toContain('bp-recbar-snap');
      expect(bar.style.right).toBe('');
      expect(bar.style.left).not.toBe('');
      await settle();
      expect(bar.className).not.toContain('bp-recbar-snap');
      expect(bar.style.right).toBe('444px');
      expect(bar.style.left).toBe('');
    });

    it('左側角落：抽屜開關不移動、不播動畫', async () => {
      const props = renderBar({ corner: 'bl', drawerOpen: false });
      renderBar({ ...props, drawerOpen: true });
      await act(async () => {
        await vi.advanceTimersByTimeAsync(20);
      });
      const bar = q('bp-recbar')!;
      expect(bar.className).not.toContain('bp-recbar-snap');
      expect(bar.style.left).toBe('16px');
      expect(bar.style.bottom).toBe('16px');
    });

    // ---------- T035：讓位狀態機（連續開關、拖曳中開關、reduced-motion） ----------

    const BAR_SIZE = { width: 360, height: 46 };
    /**
     * jsdom 不排版，getBoundingClientRect 一律回 0：改成依錄製條的 inline style 換算
     * （left/top 直接用；right/bottom 錨點用 1280×720 視窗與 360×46 換回 left/top）
     */
    const mockBarRect = () =>
      vi
        .spyOn(HTMLElement.prototype, 'getBoundingClientRect')
        .mockImplementation(function (this: HTMLElement) {
          const s = this.style;
          const left = s.left ? parseFloat(s.left) : 1280 - parseFloat(s.right || '0') - BAR_SIZE.width;
          const top = s.top ? parseFloat(s.top) : 720 - parseFloat(s.bottom || '0') - BAR_SIZE.height;
          return {
            left,
            top,
            x: left,
            y: top,
            width: BAR_SIZE.width,
            height: BAR_SIZE.height,
            right: left + BAR_SIZE.width,
            bottom: top + BAR_SIZE.height,
            toJSON: () => ({}),
          } as DOMRect;
        });
    const advance = async (ms: number): Promise<void> => {
      await act(async () => {
        await vi.advanceTimersByTimeAsync(ms);
      });
    };

    it('T035 連續開關：br、1280，drawerOpen 每 50ms 切換 false→true→false→true；只有最後一次過渡生效，200ms 後 right 444、不呼叫 onCornerChange', async () => {
      const rectSpy = mockBarRect();
      try {
        const props = renderBar({ corner: 'br', drawerOpen: false });
        renderBar({ ...props, drawerOpen: true });
        await advance(50);
        renderBar({ ...props, drawerOpen: false });
        await advance(50);
        renderBar({ ...props, drawerOpen: true });
        // 以第一次切換為 0ms：三次切換在 0、50、100ms，吸附計時器（SNAP_MS 180，若沒被取消）分別在 180、230、280ms 到期。
        // 累計 200ms（最後一次切換後 100ms）：第一個計時器（180ms）若沒被取消已到期，不可提早結束過渡
        await advance(100);
        let bar = q('bp-recbar')!;
        expect(bar.className).toContain('bp-recbar-snap');
        expect(bar.style.left).toBe('476px'); // 讓位後終點：1280 - 444 - 360
        expect(bar.style.right).toBe('');
        // T047：累計 250ms（最後一次切換後 150ms）：第二個計時器（230ms）若沒被取消也已到期，過渡仍不可結束
        await advance(50);
        bar = q('bp-recbar')!;
        expect(bar.className).toContain('bp-recbar-snap');
        expect(bar.style.left).toBe('476px');
        expect(bar.style.right).toBe('');
        // 再 50ms（累計 300ms，最後一次切換後 200ms，已過最後一個計時器的 280ms）：過渡結束、交回讓位後的錨點
        await advance(50);
        bar = q('bp-recbar')!;
        expect(bar.style.right).toBe('444px');
        expect(bar.style.bottom).toBe('16px');
        expect(bar.style.left).toBe('');
        expect(bar.className).not.toContain('bp-recbar-snap');
        expect(props.onCornerChange).toHaveBeenCalledTimes(0);
      } finally {
        rectSpy.mockRestore();
      }
    });

    it('T035 拖曳中開關：位置維持拖曳點、不播讓位動畫；放開時吸附到讓位後的 br（右緣 1280−444），onCornerChange 只呼叫 1 次', async () => {
      const rectSpy = mockBarRect();
      try {
        const props = renderBar({ corner: 'br', drawerOpen: false });
        const init = { bubbles: true, composed: true, button: 0, pointerId: 1 };
        // 錄製條在 right 16／bottom 16 → left 904、top 658；從事件數（非按鈕）上按下拖曳
        act(() => {
          q('bp-recbar-count')!.dispatchEvent(
            new PointerEvent('pointerdown', { ...init, clientX: 1000, clientY: 680 }),
          );
        });
        act(() => {
          window.dispatchEvent(new PointerEvent('pointermove', { ...init, clientX: 980, clientY: 670 }));
        });
        let bar = q('bp-recbar')!;
        expect(bar.className).toContain('cursor-grabbing');
        expect(bar.style.left).toBe('884px');
        expect(bar.style.top).toBe('648px');

        // 拖曳中抽屜打開：不搶位置、不加 .bp-recbar-snap
        renderBar({ ...props, drawerOpen: true });
        await advance(50);
        bar = q('bp-recbar')!;
        expect(bar.style.left).toBe('884px');
        expect(bar.style.top).toBe('648px');
        expect(bar.className).not.toContain('bp-recbar-snap');
        expect(props.onCornerChange).not.toHaveBeenCalled();

        act(() => {
          window.dispatchEvent(new PointerEvent('pointerup', { ...init, clientX: 980, clientY: 670 }));
        });
        bar = q('bp-recbar')!;
        expect(props.onCornerChange).toHaveBeenCalledTimes(1);
        expect(props.onCornerChange).toHaveBeenCalledWith('br');
        // 吸附終點用讓位後的位置：右緣 = 1280 − 444
        expect(bar.className).toContain('bp-recbar-snap');
        expect(parseFloat(bar.style.left) + BAR_SIZE.width).toBe(1280 - 444);
        expect(bar.style.top).toBe('658px');

        await advance(SNAP_MS + 50);
        bar = q('bp-recbar')!;
        expect(bar.className).not.toContain('bp-recbar-snap');
        expect(bar.style.right).toBe('444px');
        expect(props.onCornerChange).toHaveBeenCalledTimes(1);
      } finally {
        rectSpy.mockRestore();
      }
    });

    it('T035 reduced-motion：drawerOpen false→true 立即 right 444、沒有 .bp-recbar-snap、不排吸附計時器', () => {
      vi.stubGlobal(
        'matchMedia',
        (query: string) =>
          ({
            matches: query === '(prefers-reduced-motion: reduce)',
            media: query,
            addEventListener: () => {},
            removeEventListener: () => {},
          }) as unknown as MediaQueryList,
      );
      try {
        const props = renderBar({ corner: 'br', drawerOpen: false });
        // 錄製條本身有每秒更新計時的計時器：以切換前的數量為基準，切換後不可多出吸附計時器
        const timersBefore = vi.getTimerCount();
        expect(timersBefore).toBe(1);
        renderBar({ ...props, drawerOpen: true });
        const bar = q('bp-recbar')!;
        expect(bar.style.right).toBe('444px');
        expect(bar.style.bottom).toBe('16px');
        expect(bar.style.left).toBe('');
        expect(bar.className).not.toContain('bp-recbar-snap');
        expect(vi.getTimerCount()).toBe(timersBefore);
        expect(props.onCornerChange).not.toHaveBeenCalled();
      } finally {
        vi.unstubAllGlobals();
      }
    });
  });

  it('不監聽鍵盤：在錄製條上按 Esc 不觸發任何回呼', () => {
    const props = renderBar();
    const stop = q('bp-recbar-stop')!;
    act(() => {
      stop.dispatchEvent(
        new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, composed: true }),
      );
    });
    expect(props.onStop).not.toHaveBeenCalled();
    expect(props.onDiscard).not.toHaveBeenCalled();
    expect(q('bp-recbar-confirm')).toBeNull();
  });
});

describe('T028：300 筆提示、首次提示、被取代資訊條', () => {
  it('300 筆提示：文字不含數字；主列事件數維持灰色（不是琥珀色），只有附帶條是琥珀色', async () => {
    renderBar();
    status = { count: LIMITS.bufferTotal, droppedQuota: 0 };
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1_000);
    });
    const cap = q('bp-recbar-cap')!;
    expect(cap.textContent).not.toMatch(/\d/);
    expect(cap.className).toContain('bg-amber-50');
    const count = q('bp-recbar-count')!;
    expect(count.className).not.toMatch(/amber/);
    expect(count.className).toContain('text-slate-600');
  });

  it('300 筆提示繁中', async () => {
    restoreI18n();
    restoreI18n = installI18nShim('zh_TW');
    status = { count: LIMITS.bufferTotal, droppedQuota: 0 };
    renderBar();
    expect(q('bp-recbar-cap')?.textContent).toBe('事件太多，較早的記錄正在被丟掉，建議盡快停止。');
  });

  it('首次提示：英文新句、沒有 ×（svg），右側是「Got it」，按下呼叫 onDismissTip', () => {
    const props = renderBar({ showTip: true });
    const tip = q('bp-recbar-tip')!;
    expect(tip.querySelector('svg')).toBeNull();
    expect(tip.hasAttribute('title')).toBe(false);
    expect(q('bp-recbar-tip-dismiss')?.textContent).toBe('Got it');
    expect(tip.textContent).toBe(
      'Only actions from now on are recorded — reproduce the bug again.Got it',
    );
    act(() => q('bp-recbar-tip-dismiss')!.click());
    expect(props.onDismissTip).toHaveBeenCalledTimes(1);
  });

  it('首次提示繁中：「知道了」', () => {
    restoreI18n();
    restoreI18n = installI18nShim('zh_TW');
    renderBar({ showTip: true });
    expect(q('bp-recbar-tip-dismiss')?.textContent).toBe('知道了');
    expect(q('bp-recbar-tip')?.textContent).toContain('只記錄從現在開始的操作，請重現一次 Bug。');
  });

  it('packing true → false 且無錯誤：出現被取代資訊條（中性藍、role=status），8 秒後消失', async () => {
    renderBar({ packing: true });
    expect(q('recbar-superseded')).toBeNull();
    renderBar({ packing: false });
    const strip = q('recbar-superseded')!;
    expect(strip.getAttribute('role')).toBe('status');
    expect(strip.className).toContain('bg-blue-50');
    expect(strip.className).not.toMatch(/red|amber/);
    expect(strip.textContent).toBe(
      'Still recording. Press Stop & pack again to pack this recording.',
    );
    await act(async () => {
      await vi.advanceTimersByTimeAsync(7_999);
    });
    expect(q('recbar-superseded')).not.toBeNull();
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1);
    });
    expect(q('recbar-superseded')).toBeNull();
  });

  it('同時 packError 為 true：顯示錯誤條，不顯示被取代條', () => {
    renderBar({ packing: true });
    renderBar({ packing: false, packError: true });
    expect(q('bp-recbar-error')).not.toBeNull();
    expect(q('recbar-superseded')).toBeNull();
  });

  it('優先順序：被取代 ＞ 300 筆 ＞ 首次提示；收起後露出下一條', async () => {
    status = { count: LIMITS.bufferTotal, droppedQuota: 0 };
    renderBar({ packing: true, showTip: true });
    renderBar({ packing: false, showTip: true });
    expect(q('recbar-superseded')).not.toBeNull();
    expect(q('bp-recbar-cap')).toBeNull();
    expect(q('bp-recbar-tip')).toBeNull();
    await act(async () => {
      await vi.advanceTimersByTimeAsync(8_000);
    });
    expect(q('recbar-superseded')).toBeNull();
    expect(q('bp-recbar-cap')).not.toBeNull();
  });

  it('再按「停止並打包」或進入放棄確認 → 收起（按「繼續錄」回來也不再出現）', () => {
    renderBar({ packing: true });
    const props = renderBar({ packing: false });
    expect(q('recbar-superseded')).not.toBeNull();
    act(() => q('bp-recbar-stop')!.click());
    expect(props.onStop).toHaveBeenCalledTimes(1);
    expect(q('recbar-superseded')).toBeNull();

    const again = renderBar({ packing: true });
    const latest = renderBar({ packing: false });
    expect(q('recbar-superseded')).not.toBeNull();
    act(() => q('bp-recbar-discard')!.click());
    act(() => q('bp-recbar-confirm-continue')!.click());
    expect(q('recbar-superseded')).toBeNull();
    expect(again.onDiscard).not.toHaveBeenCalled();
    expect(latest.onDiscard).not.toHaveBeenCalled();
  });

  it('打包成功前又開始打包（packing 再變 true）→ 收起；第二次被取代重新計時 8 秒', async () => {
    renderBar({ packing: true });
    renderBar({ packing: false });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(5_000);
    });
    renderBar({ packing: true });
    expect(q('recbar-superseded')).toBeNull();
    renderBar({ packing: false });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(5_000);
    });
    expect(q('recbar-superseded')).not.toBeNull();
    await act(async () => {
      await vi.advanceTimersByTimeAsync(3_000);
    });
    expect(q('recbar-superseded')).toBeNull();
  });
});

describe('T044：事件數 title 說明計數口徑（R010 #11c）', () => {
  it('en：事件數元素有 title，畫面文字不變', () => {
    status = { count: 12, droppedQuota: 0 };
    renderBar();
    const count = q('bp-recbar-count')!;
    expect(count.getAttribute('title')).toBe('All recorded events (actions, console, network)');
    expect(count.textContent).toBe('12 events');
  });

  it('zh_TW：title 為繁中說明', () => {
    restoreI18n();
    restoreI18n = installI18nShim('zh_TW');
    renderBar();
    expect(q('bp-recbar-count')?.getAttribute('title')).toBe(
      '所有記錄到的事件（操作、Console、網路）',
    );
  });
});

describe('T047：停止鈕 title 顯示快捷鍵、確認列靜態紅點（R010 #10、#12）', () => {
  it('en：stopShortcut="Ctrl+Shift+E" → title「Stop & pack (Ctrl+Shift+E)」，按鈕文字不變', () => {
    renderBar({ stopShortcut: 'Ctrl+Shift+E' });
    const stop = q('bp-recbar-stop')!;
    expect(stop.getAttribute('title')).toBe('Stop & pack (Ctrl+Shift+E)');
    expect(stop.textContent).toBe('Stop & pack');
  });

  it.each([[''], ['   '], [undefined]])('stopShortcut=%j → title 為「Stop & pack」，不含括號', (stopShortcut) => {
    renderBar({ stopShortcut });
    const title = q('bp-recbar-stop')!.getAttribute('title')!;
    expect(title).toBe('Stop & pack');
    expect(title).not.toContain('(');
    expect(title).not.toContain('（');
  });

  it('zh_TW：title「停止並打包（Ctrl+Shift+E）」；未設定時不含括號', () => {
    restoreI18n();
    restoreI18n = installI18nShim('zh_TW');
    const props = renderBar({ stopShortcut: 'Ctrl+Shift+E' });
    expect(q('bp-recbar-stop')!.getAttribute('title')).toBe('停止並打包（Ctrl+Shift+E）');
    expect(q('bp-recbar-stop')!.textContent).toBe('停止並打包');
    renderBar({ ...props, stopShortcut: '' });
    expect(q('bp-recbar-stop')!.getAttribute('title')).toBe('停止並打包');
  });

  it('stopShortcut 改變時 title 跟著更新（快捷鍵回應晚到）', () => {
    const props = renderBar();
    expect(q('bp-recbar-stop')!.getAttribute('title')).toBe('Stop & pack');
    renderBar({ ...props, stopShortcut: 'Alt+R' });
    expect(q('bp-recbar-stop')!.getAttribute('title')).toBe('Stop & pack (Alt+R)');
  });

  it('確認列：grip 後有靜態紅點（不帶 bp-rec-dot、aria-hidden），在問句之前；回主列後消失', () => {
    renderBar();
    expect(q('bp-recbar-confirm-dot')).toBeNull();
    act(() => q('bp-recbar-discard')!.click());
    const dot = q('bp-recbar-confirm-dot')!;
    expect(dot).not.toBeNull();
    expect(dot.getAttribute('aria-hidden')).toBe('true');
    expect(dot.classList.contains('bp-rec-dot')).toBe(false);
    for (const cls of ['w-2', 'h-2', 'rounded-full', 'bg-red-600', 'shrink-0']) {
      expect(dot.classList.contains(cls)).toBe(true);
    }
    const confirm = q('bp-recbar-confirm')!;
    // 外層不加 gap（避免與 grip 的 mr-1.5 疊加，紅點位置與主列一致）
    expect(confirm.classList.contains('gap-1.5')).toBe(false);
    // 順序：grip（svg）→ 紅點 → 問句
    expect(confirm.firstElementChild?.tagName.toLowerCase()).toBe('svg');
    expect(dot.nextElementSibling?.textContent).toBe('Discard recording?');
    act(() => q('bp-recbar-confirm-continue')!.click());
    expect(q('bp-recbar-confirm-dot')).toBeNull();
  });
});
