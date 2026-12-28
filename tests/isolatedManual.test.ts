// ISOLATED 入口的手動錄製接線（T010）：injectMode 旗標、每秒同步、pagehide、停止打包失敗時的收尾
// 事件來源（bridge、domRecorder）、打包（pipeline）與抽屜都換成假的，只看 index.ts 自己的狀態機
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { DEFAULT_SETTINGS, LIMITS, type TimelineEvent } from '../src/types/index.ts';
import type { RecSyncMessage } from '../src/types/messages.ts';

const INJECT_MODE_KEY = Symbol.for('bugpack.injectMode');
const scope = globalThis as unknown as Record<symbol, unknown>;

const mocks = vi.hoisted(() => ({
  /** domRecorder 的 onEvent：測試用它餵事件 */
  onEvent: undefined as ((event: unknown) => void) | undefined,
  /** domRecorder 的 isOwnUi：測試用它確認自己的 UI 不記入時間軸 */
  isOwnUi: undefined as ((event: Event) => boolean) | undefined,
  preparePayload: vi.fn(),
  /** pipeline 的 renderPayload：測試可讓它拋例外（T017 第 1 輪退件第 3 點） */
  renderPayload: vi.fn(),
  /** 抽屜宿主（<bugpack-root>）的 render */
  render: vi.fn(),
  /** 錄製條宿主（<bugpack-recbar>，T017）：與抽屜分開記，抽屜的既有斷言不受影響 */
  recBarRender: vi.fn(),
  recBarDestroy: vi.fn(),
  recBarHost: undefined as HTMLElement | undefined,
  uiState: { recBarCorner: 'br', recTipShownCount: 0, recTipDismissed: false } as Record<
    string,
    unknown
  >,
  updateUiState: vi.fn(),
}));

vi.mock('../src/shared/bridge.ts', () => ({
  createIsolatedBridge: () => ({ dispose: vi.fn() }),
}));
vi.mock('../src/content/isolated/domRecorder.ts', () => ({
  startDomRecorder: (options: {
    onEvent: (event: unknown) => void;
    isOwnUi: (event: Event) => boolean;
  }) => {
    mocks.onEvent = options.onEvent;
    mocks.isOwnUi = options.isOwnUi;
    return { flush: vi.fn(), stop: vi.fn(), recordNavigation: vi.fn() };
  },
}));
vi.mock('../src/core/pipeline.ts', () => ({
  preparePayload: mocks.preparePayload,
  renderPayload: mocks.renderPayload,
}));
vi.mock('../src/content/ui/mountRoot.ts', () => ({
  RECBAR_TAG: 'bugpack-recbar',
  mountRoot: (tag?: string) => {
    if (tag === 'bugpack-recbar') {
      const host = document.createElement('bugpack-recbar');
      mocks.recBarHost = host;
      return { host, render: mocks.recBarRender, destroy: mocks.recBarDestroy };
    }
    return {
      host: document.createElement('div'),
      render: mocks.render,
      destroy: vi.fn(),
    };
  },
}));
// 截圖流程在 isolatedShot.test.ts 測；這裡一律當作沒拍到
vi.mock('../src/content/isolated/shotClient.ts', () => ({
  takeShot: async () => ({ status: 'failed' }),
  handleShotUi: async () => ({ ok: true }),
  dispose: vi.fn(),
}));
vi.mock('../src/content/ui/Drawer.tsx', () => ({
  Drawer: () => null,
  isCloseKey: () => false,
}));
vi.mock('../src/content/ui/RecBar.tsx', () => ({
  RecBar: () => null,
}));
vi.mock('../src/services/storage.ts', () => ({
  DEFAULT_UI_STATE: { recBarCorner: 'br', recTipShownCount: 0, recTipDismissed: false },
  getSettings: async () => DEFAULT_SETTINGS,
  updateSettings: async () => DEFAULT_SETTINGS,
  getUiState: async () => ({ ...mocks.uiState }),
  updateUiState: mocks.updateUiState,
}));

type RuntimeListener = (
  message: unknown,
  sender: { id: string },
  sendResponse: (response?: unknown) => void,
) => boolean | undefined;

let listener: RuntimeListener;
let sendMessage: ReturnType<typeof vi.fn<(message: { type: string }) => Promise<unknown>>>;

async function loadIsolated(): Promise<void> {
  sendMessage = vi.fn<(message: { type: string }) => Promise<unknown>>(async () => undefined);
  vi.stubGlobal('chrome', {
    runtime: {
      id: 'bugpack',
      sendMessage,
      onMessage: {
        addListener: (cb: RuntimeListener) => {
          listener = cb;
        },
        removeListener: vi.fn(),
      },
    },
  });
  vi.resetModules();
  await import('../src/content/isolated/index.ts');
}

/** 送 runtime 訊息給 ISOLATED，等它回應 */
function send(message: unknown): Promise<unknown> {
  return new Promise((resolve) => {
    listener(message, { id: 'bugpack' }, resolve);
  });
}

const sentOf = (type: string) =>
  sendMessage.mock.calls.map(([message]) => message).filter((message) => message.type === type);
const recSyncs = () => sentOf('recSync') as unknown as RecSyncMessage[];

let clickSeq = 0;
function pushClick(): TimelineEvent {
  const event: TimelineEvent = {
    id: `c${++clickSeq}`,
    type: 'click',
    timestamp: Date.now(),
    selector: '#boom',
    text: `Click ${clickSeq}`,
  };
  mocks.onEvent?.(event);
  return event;
}

const tick = (ms: number = LIMITS.manualSyncMs) => vi.advanceTimersByTimeAsync(ms);

beforeEach(() => {
  vi.useFakeTimers();
  clickSeq = 0;
  mocks.render.mockClear();
  mocks.recBarRender.mockClear();
  mocks.recBarDestroy.mockClear();
  mocks.recBarHost = undefined;
  mocks.uiState = { recBarCorner: 'br', recTipShownCount: 0, recTipDismissed: false };
  mocks.updateUiState.mockReset();
  mocks.updateUiState.mockImplementation(async () => ({}));
  mocks.preparePayload.mockReset();
  mocks.preparePayload.mockImplementation((events: TimelineEvent[]) => ({ events }));
  mocks.renderPayload.mockReset();
  mocks.renderPayload.mockImplementation(() => ({ payload: { estimatedTokens: 0 }, markdown: 'md' }));
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  delete scope[INJECT_MODE_KEY];
});

describe('injectMode 旗標', () => {
  it("'manual' 注入：不回報 tabStatus、capture 回 { ok: false }、pong 為晚注入且 dashcam: false；旗標讀完就刪", async () => {
    scope[INJECT_MODE_KEY] = 'manual';
    await loadIsolated();

    expect(scope[INJECT_MODE_KEY]).toBeUndefined();
    expect(sentOf('tabStatus')).toEqual([]);
    expect(await send({ type: 'capture' })).toEqual({ ok: false });
    expect(mocks.render).not.toHaveBeenCalled();
    expect(await send({ type: 'ping' })).toEqual({
      type: 'pong',
      lateInjection: true,
      dashcam: false,
      recording: false,
    });
  });

  it('沒有旗標（Dashcam 注入）：回報 tabStatus、capture 開抽屜、pong 的 dashcam 為 true', async () => {
    await loadIsolated();

    expect(sentOf('tabStatus')).toEqual([{ type: 'tabStatus', recording: true }]);
    expect(await send({ type: 'capture' })).toEqual({ ok: true });
    expect(mocks.render).toHaveBeenCalledTimes(1);
    expect(await send({ type: 'ping' })).toEqual({
      type: 'pong',
      lateInjection: false,
      dashcam: true,
      recording: false,
    });
  });
});

describe('ping { withBuffer: true }（T012：Popup 狀態 A 的「已保留 N 秒」）', () => {
  it('Dashcam 注入：bufferedSec 為啟動至今的整秒數，滿 60 就停在 60', async () => {
    await loadIsolated();
    expect(await send({ type: 'ping', withBuffer: true })).toEqual({
      type: 'pong',
      lateInjection: false,
      dashcam: true,
      bufferedSec: 0,
      recording: false,
    });
    await tick(41_999);
    expect(await send({ type: 'ping', withBuffer: true })).toMatchObject({ bufferedSec: 41 });
    await tick(1);
    expect(await send({ type: 'ping', withBuffer: true })).toMatchObject({ bufferedSec: 42 });
    await tick(18_000);
    expect(await send({ type: 'ping', withBuffer: true })).toMatchObject({ bufferedSec: 60 });
    await tick(600_000);
    expect(await send({ type: 'ping', withBuffer: true })).toMatchObject({ bufferedSec: 60 });
  });

  it("'manual' 注入（沒有 Dashcam buffer）：不帶 bufferedSec", async () => {
    scope[INJECT_MODE_KEY] = 'manual';
    await loadIsolated();
    const pong = await send({ type: 'ping', withBuffer: true });
    expect(pong).toEqual({ type: 'pong', lateInjection: true, dashcam: false, recording: false });
    expect(pong).not.toHaveProperty('bufferedSec');
  });

  it('SW 的一般 ping（沒帶 withBuffer）：回覆不含 bufferedSec', async () => {
    await loadIsolated();
    await tick(5_000);
    expect(await send({ type: 'ping' })).not.toHaveProperty('bufferedSec');
  });
});

describe('startManual 與每秒同步', () => {
  it('開始時馬上同步一次（帶 meta）；之後每秒有新事件才送完整快照', async () => {
    await loadIsolated();
    pushClick(); // 開始之前的事件不算
    expect(await send({ type: 'startManual', startedAt: 500 })).toEqual({ ok: true });

    expect(recSyncs()).toHaveLength(1);
    expect(recSyncs()[0]).toMatchObject({ type: 'recSync', startedAt: 500, events: [] });
    expect(recSyncs()[0]!.meta).toEqual({
      url: location.href,
      viewport: `${window.innerWidth}x${window.innerHeight}`,
      userAgent: navigator.userAgent,
      lateInjection: false,
    });
    expect(recSyncs()[0]!.final).toBeUndefined();

    const first = pushClick();
    await tick();
    expect(recSyncs()).toHaveLength(2);
    expect(recSyncs()[1]!.events).toEqual([first]);

    // 沒有新事件：不送
    await tick(3 * LIMITS.manualSyncMs);
    expect(recSyncs()).toHaveLength(2);

    const second = pushClick();
    await tick();
    expect(recSyncs()[2]!.events).toEqual([first, second]);
  });

  it('discardManual：停止同步，之後 stopManual 回 { ok: false }', async () => {
    await loadIsolated();
    await send({ type: 'startManual', startedAt: 500 });
    expect(await send({ type: 'discardManual' })).toEqual({ ok: true });
    pushClick();
    await tick(3 * LIMITS.manualSyncMs);

    expect(recSyncs()).toHaveLength(1);
    expect(await send({ type: 'stopManual' })).toEqual({ ok: false, reason: 'notRecording' });
    expect(mocks.preparePayload).not.toHaveBeenCalled();
  });
});

describe('pagehide', () => {
  it('送出 final 的最後一批後結束錄製：從 bfcache 回來也不再同步，stopManual 回 { ok: false }', async () => {
    await loadIsolated();
    await send({ type: 'startManual', startedAt: 500 });
    const first = pushClick();
    window.dispatchEvent(new Event('pagehide'));

    expect(recSyncs()).toHaveLength(2);
    expect(recSyncs()[1]).toMatchObject({ startedAt: 500, final: true, events: [first] });

    // bfcache 返回：舊頁繼續產生事件，但不可再送同步
    window.dispatchEvent(new Event('pageshow'));
    pushClick();
    await tick(3 * LIMITS.manualSyncMs);
    expect(recSyncs()).toHaveLength(2);

    expect(await send({ type: 'stopManual' })).toEqual({ ok: false, reason: 'notRecording' });
    expect(mocks.preparePayload).not.toHaveBeenCalled();
  });

  it('沒在錄時 pagehide 不送任何同步', async () => {
    await loadIsolated();
    window.dispatchEvent(new Event('pagehide'));
    expect(recSyncs()).toEqual([]);
  });
});

describe('stopManual', () => {
  it('打包成功：以 mode manual 打包全部事件、開抽屜、回 { ok: true }，之後不再同步', async () => {
    await loadIsolated();
    await send({ type: 'startManual', startedAt: Date.now() - 4_000 });
    const first = pushClick();
    expect(await send({ type: 'stopManual' })).toEqual({ ok: true });

    expect(mocks.preparePayload).toHaveBeenCalledTimes(1);
    const [events, meta] = mocks.preparePayload.mock.calls[0]!;
    expect(events).toEqual([first]);
    expect(meta).toMatchObject({ mode: 'manual', durationSec: 4, url: location.href });
    expect(mocks.render).toHaveBeenCalledTimes(1);

    const before = recSyncs().length;
    pushClick();
    await tick(3 * LIMITS.manualSyncMs);
    expect(recSyncs()).toHaveLength(before);
    expect(await send({ type: 'stopManual' })).toEqual({ ok: false, reason: 'notRecording' });
  });

  it('打包丟例外：回 { ok: false }，錄製照常繼續、buffer 不丟；再停一次成功且含先前的事件', async () => {
    await loadIsolated();
    await send({ type: 'startManual', startedAt: 500 });
    const first = pushClick();
    mocks.preparePayload.mockImplementationOnce(() => {
      throw new Error('pipeline exploded');
    });

    expect(await send({ type: 'stopManual' })).toEqual({ ok: false, reason: 'error' });
    expect(mocks.render).not.toHaveBeenCalled();

    // 還在錄：新事件照樣每秒同步（SW 那邊的 rec: 也還在，兩邊一致）
    const before = recSyncs().length;
    const second = pushClick();
    await tick();
    expect(recSyncs()).toHaveLength(before + 1);
    expect(recSyncs().at(-1)!.events).toEqual([first, second]);

    // 再按一次：這次打包成功，先前的事件都還在
    expect(await send({ type: 'stopManual' })).toEqual({ ok: true });
    expect(mocks.preparePayload.mock.calls.at(-1)![0]).toEqual([first, second]);
    expect(mocks.render).toHaveBeenCalledTimes(1);
    expect(await send({ type: 'stopManual' })).toEqual({ ok: false, reason: 'notRecording' });
  });
});

// ── 錄製條（T017）：掛載、停止並打包、放棄、打包失敗、ui 狀態 ──

interface RecBarPropsLike {
  startedAt: number;
  corner: string;
  showTip: boolean;
  packing: boolean;
  packError: boolean;
  readStatus: () => { count: number; droppedQuota: number };
  onStop: () => void;
  onDiscard: () => void;
  onDismissTip: () => void;
  onCornerChange: (corner: string) => void;
}

/** 最後一次畫錄製條的 props */
function recBarProps(): RecBarPropsLike {
  const vnode = mocks.recBarRender.mock.lastCall?.[0] as { props: RecBarPropsLike } | undefined;
  if (!vnode) throw new Error('錄製條沒有畫過');
  return vnode.props;
}

/** 開始錄製並等錄製條掛上（讀 ui 狀態是非同步） */
async function startWithBar(startedAt: number = 500): Promise<void> {
  await send({ type: 'startManual', startedAt });
  await tick(0);
}

describe('錄製條', () => {
  it('startManual 後掛上錄製條（角落取自 ui 狀態）、首次提示顯示並 +1；discardManual 卸載', async () => {
    mocks.uiState = { recBarCorner: 'tl', recTipShownCount: 1, recTipDismissed: false };
    await loadIsolated();
    await startWithBar(500);

    expect(mocks.recBarRender).toHaveBeenCalled();
    expect(recBarProps()).toMatchObject({
      startedAt: 500,
      corner: 'tl',
      showTip: true,
      packing: false,
      packError: false,
    });
    expect(mocks.updateUiState).toHaveBeenCalledWith({ recTipShownCount: 2 });
    // 抽屜宿主沒被動到
    expect(mocks.render).not.toHaveBeenCalled();

    await send({ type: 'discardManual' });
    expect(mocks.recBarDestroy).toHaveBeenCalledTimes(1);
  });

  it('首次提示已顯示 2 次或已 dismissed：不顯示、不再 +1', async () => {
    mocks.uiState = { recBarCorner: 'br', recTipShownCount: 2, recTipDismissed: false };
    await loadIsolated();
    await startWithBar();
    expect(recBarProps().showTip).toBe(false);
    expect(mocks.updateUiState).not.toHaveBeenCalled();

    mocks.uiState = { recBarCorner: 'br', recTipShownCount: 0, recTipDismissed: true };
    await startWithBar(600);
    expect(recBarProps().showTip).toBe(false);
    expect(mocks.updateUiState).not.toHaveBeenCalled();
  });

  it('點提示＝dismissed；拖到角落＝存 recBarCorner 並以新角落重畫', async () => {
    await loadIsolated();
    await startWithBar();

    recBarProps().onDismissTip();
    expect(mocks.updateUiState).toHaveBeenCalledWith({ recTipDismissed: true });
    expect(recBarProps().showTip).toBe(false);

    recBarProps().onCornerChange('tl');
    expect(mocks.updateUiState).toHaveBeenCalledWith({ recBarCorner: 'tl' });
    expect(recBarProps().corner).toBe('tl');
  });

  it('readStatus 回報 manual buffer 的事件數', async () => {
    await loadIsolated();
    await startWithBar();
    pushClick();
    pushClick();
    expect(recBarProps().readStatus()).toEqual({ count: 2, droppedQuota: 0 });
  });

  it('錄製條宿主的事件算自己的 UI（不記入時間軸）；卸載後不再算', async () => {
    await loadIsolated();
    await startWithBar();
    const host = mocks.recBarHost!;
    const fromBar = {
      composedPath: () => [document.createElement('button'), host],
    } as unknown as Event;
    const fromPage = { composedPath: () => [document.body] } as unknown as Event;
    expect(mocks.isOwnUi!(fromBar)).toBe(true);
    expect(mocks.isOwnUi!(fromPage)).toBe(false);

    await send({ type: 'discardManual' });
    expect(mocks.isOwnUi!(fromBar)).toBe(false);
  });

  it('停止並打包：先收起錄製條再開抽屜，送 manualStoppedByPage，錄製結束', async () => {
    await loadIsolated();
    await startWithBar();
    const first = pushClick();

    recBarProps().onStop();
    await tick(0);

    expect(mocks.preparePayload).toHaveBeenCalledTimes(1);
    expect(mocks.preparePayload.mock.calls[0]![0]).toEqual([first]);
    expect(mocks.recBarDestroy).toHaveBeenCalledTimes(1);
    expect(mocks.render).toHaveBeenCalledTimes(1);
    // 收起錄製條在開抽屜之前
    expect(mocks.recBarDestroy.mock.invocationCallOrder[0]!).toBeLessThan(
      mocks.render.mock.invocationCallOrder[0]!,
    );
    expect(sentOf('manualStoppedByPage')).toEqual([{ type: 'manualStoppedByPage' }]);
    expect(await send({ type: 'stopManual' })).toEqual({ ok: false, reason: 'notRecording' });
  });

  it('打包失敗：錄製條顯示錯誤（可重試），不送 manualStoppedByPage、錄製照常；重試成功', async () => {
    await loadIsolated();
    await startWithBar();
    const first = pushClick();
    mocks.preparePayload.mockImplementationOnce(() => {
      throw new Error('pipeline exploded');
    });

    recBarProps().onStop();
    await tick(0);
    expect(recBarProps()).toMatchObject({ packing: false, packError: true });
    expect(mocks.recBarDestroy).not.toHaveBeenCalled();
    expect(mocks.render).not.toHaveBeenCalled();
    expect(sentOf('manualStoppedByPage')).toEqual([]);

    // 還在錄：新事件照常每秒同步
    const before = recSyncs().length;
    const second = pushClick();
    await tick();
    expect(recSyncs()).toHaveLength(before + 1);

    // 重試（再按停止並打包）：這次成功
    recBarProps().onStop();
    await tick(0);
    expect(mocks.preparePayload.mock.calls.at(-1)![0]).toEqual([first, second]);
    expect(mocks.render).toHaveBeenCalledTimes(1);
    expect(sentOf('manualStoppedByPage')).toHaveLength(1);
  });

  it('SW 送來的 stopManual 打包失敗：回 { ok: false }，錄製條同樣顯示錯誤', async () => {
    await loadIsolated();
    await startWithBar();
    pushClick();
    mocks.preparePayload.mockImplementationOnce(() => {
      throw new Error('pipeline exploded');
    });
    expect(await send({ type: 'stopManual' })).toEqual({ ok: false, reason: 'error' });
    expect(recBarProps().packError).toBe(true);
  });

  it('被較新的擷取取代（packAndOpen 沒開抽屜）：stopManual 回 { ok: false }，事件不丟；不顯示打包失敗、維持錄製', async () => {
    await loadIsolated();
    await startWithBar();
    // 上一個案例留著的錄製會在 loadIsolated 換手時被舊實例收掉（也呼叫 recBarDestroy）：從這裡起算
    mocks.recBarDestroy.mockClear();
    const first = pushClick();
    // 停止打包讀設定的同時又來一次 Dashcam 擷取：停止那一次被取代
    const stopping = send({ type: 'stopManual' });
    const capturing = send({ type: 'capture' });
    expect(await stopping).toEqual({ ok: false, reason: 'superseded' });
    expect(await capturing).toEqual({ ok: true });
    // 取代不是失敗：錄製條還在、不顯示錯誤條、停止並打包可再按（第 1 輪退件第 4 點）
    expect(recBarProps()).toMatchObject({ packing: false, packError: false });
    expect(mocks.recBarDestroy).not.toHaveBeenCalled();
    expect(sentOf('manualStoppedByPage')).toEqual([]);
    // 還在錄：新事件照常每秒同步
    const before = recSyncs().length;
    const second = pushClick();
    await tick();
    expect(recSyncs()).toHaveLength(before + 1);

    // 錄製還在：再停一次成功，事件都在
    expect(await send({ type: 'stopManual' })).toEqual({ ok: true });
    expect(mocks.preparePayload.mock.calls.at(-1)![0]).toEqual([first, second]);
  });

  it('render 拋例外：錄製條不被卸載、顯示打包失敗，錄製照常；重試成功', async () => {
    await loadIsolated();
    await startWithBar();
    mocks.recBarDestroy.mockClear();
    const first = pushClick();
    mocks.renderPayload.mockImplementationOnce(() => {
      throw new Error('render exploded');
    });

    recBarProps().onStop();
    await tick(0);
    // 開抽屜前的計算全部做完才收起錄製條：render 出錯時錄製條還在、能顯示錯誤
    expect(mocks.recBarDestroy).not.toHaveBeenCalled();
    expect(recBarProps()).toMatchObject({ packing: false, packError: true });
    expect(mocks.render).not.toHaveBeenCalled();
    expect(sentOf('manualStoppedByPage')).toEqual([]);

    recBarProps().onStop();
    await tick(0);
    expect(mocks.preparePayload.mock.calls.at(-1)![0]).toEqual([first]);
    expect(mocks.recBarDestroy).toHaveBeenCalledTimes(1);
    expect(mocks.render).toHaveBeenCalledTimes(1);
    expect(sentOf('manualStoppedByPage')).toHaveLength(1);
  });

  it('SW 的停止與錄製條的按鈕同時來：共用同一次打包', async () => {
    await loadIsolated();
    await startWithBar();
    pushClick();
    recBarProps().onStop();
    expect(await send({ type: 'stopManual' })).toEqual({ ok: true });
    await tick(0);
    expect(mocks.preparePayload).toHaveBeenCalledTimes(1);
    expect(mocks.render).toHaveBeenCalledTimes(1);
  });

  it('打包中按 × 放棄：不開抽屜、送 manualDiscardedByPage、stopManual 回 { ok: false }', async () => {
    await loadIsolated();
    await startWithBar();
    pushClick();
    const stopping = send({ type: 'stopManual' });
    expect(recBarProps().packing).toBe(true);
    recBarProps().onDiscard();
    expect(await stopping).toEqual({ ok: false, reason: 'superseded' });
    expect(mocks.render).not.toHaveBeenCalled();
    expect(sentOf('manualDiscardedByPage')).toEqual([{ type: 'manualDiscardedByPage' }]);
    expect(mocks.recBarDestroy).toHaveBeenCalledTimes(1);
  });

  it('放棄：卸載錄製條、送 manualDiscardedByPage、不再同步', async () => {
    await loadIsolated();
    await startWithBar();
    recBarProps().onDiscard();
    expect(mocks.recBarDestroy).toHaveBeenCalledTimes(1);
    expect(sentOf('manualDiscardedByPage')).toHaveLength(1);
    const before = recSyncs().length;
    pushClick();
    await tick(3 * LIMITS.manualSyncMs);
    expect(recSyncs()).toHaveLength(before);
    expect(await send({ type: 'stopManual' })).toEqual({ ok: false, reason: 'notRecording' });
  });

  it('pagehide：卸載錄製條', async () => {
    await loadIsolated();
    await startWithBar();
    window.dispatchEvent(new Event('pagehide'));
    expect(mocks.recBarDestroy).toHaveBeenCalledTimes(1);
  });

  it('讀 ui 狀態之前就已放棄：不掛錄製條', async () => {
    await loadIsolated();
    // 同步連送兩則（中間不讓出微任務）：讀 ui 狀態還沒回來就已放棄
    listener({ type: 'startManual', startedAt: 500 }, { id: 'bugpack' }, () => {});
    listener({ type: 'discardManual' }, { id: 'bugpack' }, () => {});
    await tick(0);
    expect(mocks.recBarRender).not.toHaveBeenCalled();
  });
});

describe('T047：錄製條停止鈕帶實際快捷鍵（getShortcuts 回應 → stopShortcut）', () => {
  /** getShortcuts 的回應由測試手動放行；其他訊息照舊回 undefined */
  function holdShortcuts(): Array<(manualRec: string) => void> {
    const pending: Array<(manualRec: string) => void> = [];
    sendMessage.mockImplementation(async (message) => {
      if (message.type !== 'getShortcuts') return undefined;
      return new Promise((resolve) => {
        pending.push((manualRec) => resolve({ manualRec }));
      });
    });
    return pending;
  }

  it('開錄時重新查詢快捷鍵；錄製條已掛上後回應才到 → 以新快捷鍵重畫錄製條', async () => {
    await loadIsolated();
    const pending = holdShortcuts();
    await startWithBar();
    // 還沒回應：stopShortcut 未定
    expect(recBarProps()).toMatchObject({ stopShortcut: undefined });
    // showRecBar 開始時送了一次 getShortcuts
    expect(pending).toHaveLength(1);
    const before = mocks.recBarRender.mock.calls.length;
    pending[0]!('Ctrl+Shift+E');
    await tick(0);
    expect(mocks.recBarRender.mock.calls.length).toBeGreaterThan(before);
    expect(recBarProps()).toMatchObject({ stopShortcut: 'Ctrl+Shift+E' });
  });

  it('使用者改過快捷鍵：下一次開錄帶新值', async () => {
    await loadIsolated();
    sendMessage.mockImplementation(async (message) =>
      message.type === 'getShortcuts' ? { manualRec: 'Alt+1' } : undefined,
    );
    await startWithBar(500);
    expect(recBarProps()).toMatchObject({ stopShortcut: 'Alt+1' });
    await send({ type: 'discardManual' });

    sendMessage.mockImplementation(async (message) =>
      message.type === 'getShortcuts' ? { manualRec: 'Ctrl+Shift+E' } : undefined,
    );
    await startWithBar(600);
    expect(recBarProps()).toMatchObject({ stopShortcut: 'Ctrl+Shift+E' });
    await send({ type: 'discardManual' });

    // 使用者把快捷鍵清掉：回應 '' 也要更新（錄製條改顯示不含括號的 title）
    sendMessage.mockImplementation(async (message) =>
      message.type === 'getShortcuts' ? { manualRec: '' } : undefined,
    );
    await startWithBar(700);
    expect(recBarProps()).toMatchObject({ stopShortcut: '' });
  });
});

describe('T029：回應帶狀態（SW 據此分辨「頁面已不在」與「本頁仍在錄」）', () => {
  it("沒在錄時 stopManual 回 { ok: false, reason: 'notRecording' }（例如頁面重新載入過）", async () => {
    await loadIsolated();
    expect(await send({ type: 'stopManual' })).toEqual({ ok: false, reason: 'notRecording' });
    expect(mocks.render).not.toHaveBeenCalled();
  });

  it("被較新的擷取取代時 stopManual 回 reason: 'superseded'，錄製還在", async () => {
    await loadIsolated();
    await send({ type: 'startManual', startedAt: 500 });
    const stopping = send({ type: 'stopManual' });
    const capturing = send({ type: 'capture' });
    expect(await stopping).toEqual({ ok: false, reason: 'superseded' });
    expect(await capturing).toEqual({ ok: true });
    expect(await send({ type: 'ping' })).toMatchObject({ recording: true });
  });

  it("打包例外時 stopManual 回 reason: 'error'，錄製還在", async () => {
    await loadIsolated();
    await send({ type: 'startManual', startedAt: 500 });
    mocks.preparePayload.mockImplementationOnce(() => {
      throw new Error('pipeline exploded');
    });
    expect(await send({ type: 'stopManual' })).toEqual({ ok: false, reason: 'error' });
    expect(await send({ type: 'ping' })).toMatchObject({ recording: true });
  });

  it('ping 的 pong：錄製中 recording: true；沒在錄、停止後、放棄後、pagehide 後都是 recording: false', async () => {
    await loadIsolated();
    expect(await send({ type: 'ping' })).toMatchObject({ type: 'pong', recording: false });

    await send({ type: 'startManual', startedAt: 500 });
    expect(await send({ type: 'ping' })).toMatchObject({ type: 'pong', recording: true });
    expect(await send({ type: 'stopManual' })).toEqual({ ok: true });
    expect(await send({ type: 'ping' })).toMatchObject({ recording: false });

    await send({ type: 'startManual', startedAt: 600 });
    expect(await send({ type: 'ping' })).toMatchObject({ recording: true });
    await send({ type: 'discardManual' });
    expect(await send({ type: 'ping' })).toMatchObject({ recording: false });

    await send({ type: 'startManual', startedAt: 700 });
    window.dispatchEvent(new Event('pagehide'));
    expect(await send({ type: 'ping' })).toMatchObject({ recording: false });
  });
});

describe('T029：抽屜「在新分頁開啟」（openPreview）防連點與結果回報', () => {
  /** 抽屜最後一次渲染拿到的 onOpenInTab */
  const openInTab = (): Promise<boolean> =>
    (
      mocks.render.mock.calls.at(-1)![0] as { props: { onOpenInTab: () => Promise<boolean> } }
    ).props.onOpenInTab();
  const previews = () => sentOf('openPreview');
  /** 讓 openPreview 的回覆由測試決定；其他訊息照舊回 undefined */
  function replyOpenPreview(reply: () => Promise<unknown>): void {
    sendMessage.mockImplementation(async (message) =>
      message.type === 'openPreview' ? reply() : undefined,
    );
  }

  async function openDrawer(): Promise<void> {
    await loadIsolated();
    pushClick();
    expect(await send({ type: 'capture' })).toEqual({ ok: true });
  }

  it('SW 回 { ok: true }：回傳 true；訊息帶原始事件與 meta，不帶已打包的 Markdown', async () => {
    await openDrawer();
    replyOpenPreview(async () => ({ ok: true }));
    expect(await openInTab()).toBe(true);
    expect(previews()).toHaveLength(1);
    const message = previews()[0] as unknown as { events: unknown[]; meta: { mode: string } };
    expect(message.events).toHaveLength(1);
    expect(message.meta.mode).toBe('dashcam');
    expect(JSON.stringify(message)).not.toContain('markdown');
  });

  it('SW 還沒回覆時連點：只送一次，兩次拿到同一個結果', async () => {
    await openDrawer();
    let release!: (response: unknown) => void;
    replyOpenPreview(
      () =>
        new Promise((resolve) => {
          release = resolve;
        }),
    );
    const first = openInTab();
    const second = openInTab();
    await tick(0);
    expect(previews()).toHaveLength(1);
    release({ ok: true });
    expect(await first).toBe(true);
    expect(await second).toBe(true);
    expect(previews()).toHaveLength(1);
  });

  it('剛開成功後 1 秒內再按：不重送（不會存出第二份 fallback pack）；過了冷卻才再送', async () => {
    await openDrawer();
    replyOpenPreview(async () => ({ ok: true }));
    expect(await openInTab()).toBe(true);
    await tick(999);
    expect(await openInTab()).toBe(true);
    expect(previews()).toHaveLength(1);

    await tick(1);
    expect(await openInTab()).toBe(true);
    expect(previews()).toHaveLength(2);
  });

  it.each([
    ['SW 回 { ok: false }（例如配額不足）', async () => ({ ok: false })],
    ['SW 沒回應', async () => undefined],
    [
      '送訊息失敗',
      async () => {
        throw new Error('Extension context invalidated.');
      },
    ],
  ])('%s：回傳 false；失敗不進冷卻，馬上可以重試', async (_label, reply) => {
    await openDrawer();
    replyOpenPreview(reply);
    expect(await openInTab()).toBe(false);
    expect(previews()).toHaveLength(1);

    replyOpenPreview(async () => ({ ok: true }));
    expect(await openInTab()).toBe(true);
    expect(previews()).toHaveLength(2);
  });

  it('設定頁連結（openOptions）照舊送出、不等回覆', async () => {
    await openDrawer();
    const props = (
      mocks.render.mock.calls.at(-1)![0] as { props: { onOpenOptions: () => void } }
    ).props;
    expect(props.onOpenOptions()).toBeUndefined();
    expect(sentOf('openOptions')).toEqual([{ type: 'openOptions', section: 'redaction' }]);
  });
});
