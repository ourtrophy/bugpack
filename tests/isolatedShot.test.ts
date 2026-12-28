// ISOLATED 入口接上截圖（T079）：打包時拍照、移除與復原、開分頁帶圖、首次提示、Esc
// 抽屜、錄製條、mountRoot、拍照用戶端與打包都是真的；只有 SW 的回覆、儲存與圖片解碼是假的
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { DrawerProps } from '../src/content/ui/Drawer.tsx';
import { DEFAULT_SETTINGS, LIMITS, type UserSettings } from '../src/types/index.ts';
import type { OpenPreviewMessage, RequestShotResponse } from '../src/types/messages.ts';

const HANDOVER_KEY = Symbol.for('bugpack.isolated');
const scope = globalThis as unknown as Record<symbol, (() => void) | undefined>;
const START_PATH = '/shot-start';
const DATA_URL = 'data:image/jpeg;base64,AAAA';

const mocks = vi.hoisted(() => ({
  /** 最後一次畫抽屜的 props */
  drawer: undefined as unknown,
  settings: {} as Record<string, unknown>,
  uiState: {} as Record<string, unknown>,
  getSettings: vi.fn(),
  getUiState: vi.fn(),
  updateUiState: vi.fn(),
  decodeShot: vi.fn(),
  /** 設為 true 時，下一次打包丟例外 */
  packFails: false,
}));

vi.mock('../src/shared/bridge.ts', () => ({
  createIsolatedBridge: () => ({ dispose: vi.fn() }),
}));
vi.mock('../src/content/ui/shotImage.ts', () => ({ decodeShot: mocks.decodeShot }));
vi.mock('../src/content/ui/Drawer.tsx', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/content/ui/Drawer.tsx')>();
  return {
    ...actual,
    Drawer: (props: DrawerProps) => {
      mocks.drawer = props;
      return actual.Drawer(props);
    },
  };
});
vi.mock('../src/core/pipeline.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/core/pipeline.ts')>();
  return {
    ...actual,
    preparePayload: (...args: Parameters<typeof actual.preparePayload>) => {
      if (mocks.packFails) {
        mocks.packFails = false;
        throw new Error('pipeline exploded');
      }
      return actual.preparePayload(...args);
    },
  };
});
vi.mock('../src/services/storage.ts', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../src/services/storage.ts')>()),
  getSettings: () => mocks.getSettings(),
  updateSettings: async () => mocks.settings,
  getUiState: mocks.getUiState,
  updateUiState: mocks.updateUiState,
}));

type RuntimeListener = (
  message: unknown,
  sender: { id: string },
  sendResponse: (response?: unknown) => void,
) => boolean | undefined;

let listener: RuntimeListener;
let sent: { type: string }[];
/** SW 對 requestShot 與 openPreview 的回覆 */
let onRequestShot: () => Promise<RequestShotResponse>;
let onOpenPreview: () => Promise<{ ok: boolean }>;

async function loadIsolated(): Promise<void> {
  vi.stubGlobal('chrome', {
    runtime: {
      id: 'bugpack',
      sendMessage: async (message: { type: string }) => {
        sent.push(message);
        if (message.type === 'requestShot') return onRequestShot();
        if (message.type === 'openPreview') return onOpenPreview();
        return undefined;
      },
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

const tick = (ms = 100) => vi.advanceTimersByTimeAsync(ms);
const sentOf = (type: string) => sent.filter((message) => message.type === type);
const previews = () => sentOf('openPreview') as OpenPreviewMessage[];

function send(message: unknown): Promise<unknown> {
  return new Promise((resolve) => {
    listener(message, { id: 'bugpack' }, resolve);
  });
}

/** 送訊息並推進時間（等畫面更新的 rAF、拍照逾時都要時間） */
async function sendAndWait(message: unknown, ms = 100): Promise<unknown> {
  const response = send(message);
  await tick(ms);
  return response;
}

const capture = () => sendAndWait({ type: 'capture' });

const host = (tag = 'bugpack-root') => document.querySelector<HTMLElement>(tag);
function q<T extends HTMLElement = HTMLElement>(testId: string, tag?: string): T | null {
  return host(tag)?.shadowRoot?.querySelector<T>(`[data-testid="${testId}"]`) ?? null;
}
const props = () => mocks.drawer as DrawerProps;
const shotStatus = () => q('bp-shot')?.dataset.status;
const hasShotLine = () => props().markdown?.includes('**Screenshot**');

async function click(testId: string, tag?: string): Promise<void> {
  const element = q(testId, tag);
  if (!element) throw new Error(`找不到 ${testId}`);
  element.click();
  await tick(20);
}

async function pressEscape(repeat = false): Promise<void> {
  const target = host()?.shadowRoot?.activeElement;
  if (!target) throw new Error('焦點不在抽屜內');
  target.dispatchEvent(
    new KeyboardEvent('keydown', { key: 'Escape', repeat, bubbles: true, composed: true }),
  );
  await tick(20);
}

/** 第一次拍照卡住，由測試決定何時回覆；之後的拍照照常成功 */
function holdFirstShot(): () => void {
  let release!: () => void;
  onRequestShot = () => {
    onRequestShot = async () => ({ status: 'ok', dataUrl: DATA_URL });
    return new Promise((resolve) => {
      release = () => resolve({ status: 'ok', dataUrl: DATA_URL });
    });
  };
  return () => release();
}

async function startManual(): Promise<void> {
  await sendAndWait({ type: 'startManual', startedAt: Date.now() });
  expect(host('bugpack-recbar')).not.toBeNull();
}

beforeEach(() => {
  vi.useFakeTimers();
  history.replaceState(null, '', START_PATH);
  sent = [];
  onRequestShot = async () => ({ status: 'ok', dataUrl: DATA_URL });
  onOpenPreview = async () => ({ ok: true });
  mocks.drawer = undefined;
  mocks.packFails = false;
  mocks.settings = { ...DEFAULT_SETTINGS } satisfies UserSettings;
  mocks.uiState = {
    recBarCorner: 'br',
    recTipShownCount: 2,
    recTipDismissed: true,
    shotTipShownCount: 2,
    shotTipDismissed: false,
  };
  mocks.getSettings.mockReset().mockImplementation(async () => mocks.settings);
  mocks.getUiState.mockReset().mockImplementation(async () => ({ ...mocks.uiState }));
  mocks.updateUiState.mockReset().mockImplementation(async (patch: Record<string, unknown>) => {
    Object.assign(mocks.uiState, patch);
  });
  mocks.decodeShot
    .mockReset()
    .mockImplementation(async () => ({ width: 800, height: 600, close: vi.fn() }));
  vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockImplementation(
    () => ({ fillRect: vi.fn(), strokeRect: vi.fn(), drawImage: vi.fn() }) as unknown as never,
  );
});

afterEach(() => {
  scope[HANDOVER_KEY]?.();
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe('打包時拍照', () => {
  it('拍到：有縮圖、Markdown 有截圖說明；圖不進 Markdown', async () => {
    await loadIsolated();
    expect(await capture()).toEqual({ ok: true });
    expect(shotStatus()).toBe('ok');
    expect(hasShotLine()).toBe(true);
    expect(props().markdown).not.toContain('data:image');
  });

  it.each<[string, () => Promise<RequestShotResponse>]>([
    ['SW 回 failed', async () => ({ status: 'failed' })],
    ['訊息被拒', () => Promise.reject(new Error('no receiver'))],
    ['SW 永不回覆', () => new Promise(() => {})],
  ])('%s：抽屜照常開、顯示沒拍到、Markdown 沒有截圖說明', async (_name, reply) => {
    onRequestShot = reply;
    await loadIsolated();
    expect(await sendAndWait({ type: 'capture' }, LIMITS.shotTimeoutMs + 50)).toEqual({ ok: true });
    expect(shotStatus()).toBe('failed');
    expect(hasShotLine()).toBe(false);
    expect(host()?.hasAttribute('data-bp-shot-hidden')).toBe(false);
  });

  it('設定關閉：不拍、沒有截圖列、Markdown 沒有截圖說明', async () => {
    mocks.settings.attachScreenshot = false;
    await loadIsolated();
    await capture();
    expect(sentOf('requestShot')).toHaveLength(0);
    expect(q('bp-copy')).not.toBeNull();
    expect(q('bp-shot')).toBeNull();
    expect(hasShotLine()).toBe(false);
  });

  it('T080：讀設定失敗：不知道有沒有關閉，不拍、沒有截圖列；抽屜與文字照常', async () => {
    mocks.getSettings.mockImplementation(() => Promise.reject(new Error('storage broken')));
    await loadIsolated();
    expect(await capture()).toEqual({ ok: true });
    expect(sentOf('requestShot')).toHaveLength(0);
    expect(q('bp-shot')).toBeNull();
    expect(q('bp-copy')).not.toBeNull();
    expect(props().markdown).toContain('## Bug Repro Timeline');
    expect(hasShotLine()).toBe(false);
    expect(props().payload?.promptPreset).toBe(DEFAULT_SETTINGS.defaultPromptPreset);
  });

  it('拍照期間換了網址：不用這張圖', async () => {
    const release = holdFirstShot();
    await loadIsolated();
    const response = sendAndWait({ type: 'capture' });
    await tick(50);
    expect(sentOf('requestShot')).toHaveLength(1);
    history.replaceState(null, '', '/moved');
    release();
    expect(await response).toEqual({ ok: true });
    expect(shotStatus()).toBe('failed');
    expect(hasShotLine()).toBe(false);
  });

  it('沿用同一張圖再擷取：packKey 與圖的 id 都是新的，不沿用移除狀態', async () => {
    await loadIsolated();
    await capture();
    const first = props();
    await click('bp-shot-remove');
    expect(shotStatus()).toBe('removed');
    expect(props().packKey).toBe(first.packKey);

    await capture();
    expect(sentOf('requestShot')).toHaveLength(1);
    expect(shotStatus()).toBe('ok');
    expect(props().packKey).not.toBe(first.packKey);
    expect(props().shot?.id).not.toBe(first.shot?.id);
  });

  it('改備註不換 packKey，也保留截圖說明', async () => {
    await loadIsolated();
    await capture();
    const { packKey } = props();
    props().onNoteChange('some note');
    await tick(20);
    expect(props().markdown).toContain('some note');
    expect(props().packKey).toBe(packKey);
    expect(hasShotLine()).toBe(true);
  });
});

describe('等待拍照期間情況改變', () => {
  it('放棄錄製：不開抽屜', async () => {
    const release = holdFirstShot();
    await loadIsolated();
    await startManual();
    const response = send({ type: 'stopManual' });
    await tick(50);
    expect(sentOf('requestShot')).toHaveLength(1);
    await send({ type: 'discardManual' });
    release();
    await tick();
    expect(await response).toEqual({ ok: false, reason: 'superseded' });
    expect(host()).toBeNull();
  });

  it('收攤：立即結束，不開抽屜', async () => {
    holdFirstShot();
    await loadIsolated();
    const response = send({ type: 'capture' });
    await tick(50);
    expect(sentOf('requestShot')).toHaveLength(1);
    scope[HANDOVER_KEY]?.();
    // 不推進時間：靠 dispose 取消，不是等到逾時
    await response;
    expect(host()).toBeNull();
  });

  it('較新的擷取取代：只開一次抽屜', async () => {
    const release = holdFirstShot();
    await loadIsolated();
    await startManual();
    const stopped = send({ type: 'stopManual' });
    await tick(50);
    const captured = send({ type: 'capture' });
    await tick(20);
    release();
    await tick();
    expect(await stopped).toEqual({ ok: false, reason: 'superseded' });
    expect(await captured).toEqual({ ok: true });
    expect(props().payload?.mode).toBe('dashcam');
    expect(document.querySelectorAll('bugpack-root')).toHaveLength(1);
  });

  it('打包例外：錄製條恢復可見並顯示錯誤，不通知 SW；重試成功', async () => {
    const release = holdFirstShot();
    await loadIsolated();
    await startManual();
    mocks.packFails = true;
    await click('bp-recbar-stop', 'bugpack-recbar');
    await tick(50);
    const bar = host('bugpack-recbar');
    expect(bar?.hasAttribute('data-bp-shot-hidden')).toBe(true);

    release();
    await tick();
    expect(host('bugpack-recbar')).toBe(bar);
    expect(bar?.hasAttribute('data-bp-shot-hidden')).toBe(false);
    expect(q('bp-recbar-error', 'bugpack-recbar')).not.toBeNull();
    expect(host()).toBeNull();
    expect(sentOf('manualStoppedByPage')).toHaveLength(0);

    await click('bp-recbar-stop', 'bugpack-recbar');
    await tick();
    expect(shotStatus()).toBe('ok');
    expect(host('bugpack-recbar')).toBeNull();
    expect(sentOf('manualStoppedByPage')).toHaveLength(1);
  });
});

describe('T080：抽屜開著再擷取，等待期間的操作', () => {
  /** 開好抽屜後再擷取，停在等待拍照 */
  async function recapture() {
    await loadIsolated();
    await capture();
    // 焦點在抽屜內，Esc 才會關它
    q('bp-shot-thumb')?.focus();
    await tick(LIMITS.shotReuseMs);
    const release = holdFirstShot();
    const response = send({ type: 'capture' });
    await tick(50);
    expect(sentOf('requestShot')).toHaveLength(2);
    return { release, response };
  }

  it('按 Esc 關掉抽屜：等待中的擷取作廢，抽屜不再跳回來；之後可以照常擷取', async () => {
    const { release, response } = await recapture();
    await pressEscape();
    expect(host()).toBeNull();
    release();
    await tick();
    expect(await response).toEqual({ ok: true });
    expect(host()).toBeNull();

    await capture();
    expect(shotStatus()).toBe('ok');
  });

  it('關掉後馬上又擷取：只採用新的那一次', async () => {
    const { release, response } = await recapture();
    await pressEscape();
    const again = send({ type: 'capture' });
    await tick(20);
    release();
    await tick();
    await Promise.all([response, again]);
    expect(host()).not.toBeNull();
    expect(document.querySelectorAll('bugpack-root')).toHaveLength(1);
  });

  it('抽屜開著時停止錄製、等待期間按 Esc：停止不作廢，照樣開出錄製結果', async () => {
    await loadIsolated();
    await capture();
    q('bp-shot-thumb')?.focus();
    await startManual();
    await tick(LIMITS.shotReuseMs);
    const release = holdFirstShot();
    const stopped = send({ type: 'stopManual' });
    await tick(50);
    await pressEscape();
    release();
    await tick();
    expect(await stopped).toEqual({ ok: true });
    expect(props().payload?.mode).toBe('manual');
    expect(host()).not.toBeNull();
  });

  it('按「在設定關閉」：首次提示不再出現，也不多計一次', async () => {
    mocks.uiState.shotTipShownCount = 0;
    const { release, response } = await recapture();
    expect(q('bp-shot-tip')).not.toBeNull();
    await click('bp-shot-settings');
    release();
    await tick();
    await response;
    expect(shotStatus()).toBe('ok');
    expect(q('bp-shot-tip')).toBeNull();
    expect(mocks.updateUiState.mock.calls).toEqual([
      [{ shotTipShownCount: 1 }],
      [{ shotTipDismissed: true }],
    ]);
  });
});

it('T080：讀設定期間換了網址：不送 requestShot，抽屜照常開', async () => {
  await loadIsolated();
  let finish!: () => void;
  mocks.getSettings.mockImplementationOnce(
    () => new Promise((resolve) => (finish = () => resolve(mocks.settings))),
  );
  const response = send({ type: 'capture' });
  await tick(20);
  history.replaceState(null, '', '/moved');
  finish();
  await tick();
  expect(await response).toEqual({ ok: true });
  expect(sentOf('requestShot')).toHaveLength(0);
  expect(shotStatus()).toBe('failed');
});

describe('移除、復原與解碼失敗', () => {
  it('T080：移除後改備註或 Prompt，Markdown 仍沒有截圖說明', async () => {
    await loadIsolated();
    await capture();
    await click('bp-shot-remove');
    props().onNoteChange('some note');
    await tick(20);
    expect(props().markdown).toContain('some note');
    expect(hasShotLine()).toBe(false);
    const before = props().markdown;
    props().onPresetChange('backend');
    await tick(20);
    expect(props().markdown).not.toBe(before);
    expect(hasShotLine()).toBe(false);
  });

  it.each<[string, () => Promise<void>, boolean]>([
    ['移除', () => click('bp-shot-remove'), false],
    [
      '移除再復原',
      async () => {
        await click('bp-shot-remove');
        await click('bp-shot-restore');
      },
      true,
    ],
    [
      '解碼失敗',
      async () => {
        props().onShotDecodeError?.(props().shot?.id ?? '');
        await tick(20);
      },
      false,
    ],
  ])('T080：剛開過分頁就%s，1 秒內再開會重送、內容是現在的狀態', async (_name, change, image) => {
    await loadIsolated();
    await capture();
    await props().onOpenInTab?.();
    expect(previews()).toHaveLength(1);
    await change();
    await props().onOpenInTab?.();
    expect(previews()).toHaveLength(2);
    expect(previews()[1]?.shot !== undefined).toBe(image);
  });

  it('T080：開分頁的請求還沒回來就移除：舊請求失敗不影響新請求的防連點', async () => {
    let failOld!: () => void;
    onOpenPreview = () => new Promise((resolve) => (failOld = () => resolve({ ok: false })));
    await loadIsolated();
    await capture();
    const old = props().onOpenInTab?.();
    await click('bp-shot-remove');
    onOpenPreview = async () => ({ ok: true });
    expect(await props().onOpenInTab?.()).toBe(true);
    failOld();
    expect(await old).toBe(false);
    expect(await props().onOpenInTab?.()).toBe(true);
    expect(previews()).toHaveLength(2);
  });

  it('移除後 Markdown 沒有截圖說明、開分頁不帶圖；復原後都回來', async () => {
    await loadIsolated();
    await capture();
    await click('bp-shot-remove');
    expect(hasShotLine()).toBe(false);
    await props().onOpenInTab?.();
    expect(previews().at(-1)).not.toHaveProperty('shot');

    await click('bp-shot-restore');
    expect(shotStatus()).toBe('ok');
    expect(hasShotLine()).toBe(true);
    await props().onOpenInTab?.({ step: 'image' });
    expect(previews().at(-1)?.shot).toEqual({ dataUrl: DATA_URL, kind: 'capture' });
  });

  it('圖解不開：Markdown 沒有截圖說明、token 重算，按鈕走無圖流程', async () => {
    let finishDecode!: (bitmap: null) => void;
    mocks.decodeShot.mockImplementation(() => new Promise((resolve) => (finishDecode = resolve)));
    await loadIsolated();
    // 有事件才能在沒有圖時複製
    document.body.click();
    await capture();
    expect(shotStatus()).toBe('ok');
    expect(hasShotLine()).toBe(true);
    const tokens = props().payload?.estimatedTokens ?? 0;
    finishDecode(null);
    await tick(20);
    expect(shotStatus()).toBe('failed');
    expect(hasShotLine()).toBe(false);
    expect(props().payload?.estimatedTokens).toBeLessThan(tokens);

    vi.stubGlobal('navigator', { clipboard: { writeText: async () => {} } });
    await click('bp-copy');
    expect(q('bp-copy')?.textContent).toBe('drawerCopied');
    await tick(2100);
    expect(q('bp-copy')?.textContent).toBe('drawerCopy');
  });

  it('舊圖的解碼失敗不影響新圖', async () => {
    await loadIsolated();
    await capture();
    const oldId = props().shot?.id ?? '';
    await capture();
    props().onShotDecodeError?.(oldId);
    await tick(20);
    expect(shotStatus()).toBe('ok');
    expect(hasShotLine()).toBe(true);
  });
});

describe('在新分頁開啟', () => {
  it('開文字版後 1 秒內再開圖片版：各送一次，圖片版帶 copyStep', async () => {
    await loadIsolated();
    await capture();
    expect(await props().onOpenInTab?.()).toBe(true);
    expect(await props().onOpenInTab?.({ step: 'image' })).toBe(true);
    expect(previews()).toHaveLength(2);
    expect(previews()[0]?.meta).not.toHaveProperty('copyStep');
    expect(previews()[0]?.shot).toEqual({ dataUrl: DATA_URL, kind: 'capture' });
    expect(previews()[1]?.meta.copyStep).toBe('image');
  });

  it('同一步連點只送一次；過了 1 秒可再開', async () => {
    let reply!: (response: { ok: boolean }) => void;
    onOpenPreview = () => new Promise((resolve) => (reply = resolve));
    await loadIsolated();
    await capture();
    const first = props().onOpenInTab?.();
    const second = props().onOpenInTab?.();
    expect(previews()).toHaveLength(1);
    reply({ ok: true });
    expect(await Promise.all([first, second])).toEqual([true, true]);
    await tick(900);
    expect(await props().onOpenInTab?.()).toBe(true);
    expect(previews()).toHaveLength(1);
    await tick(200);
    void props().onOpenInTab?.();
    expect(previews()).toHaveLength(2);
  });

  it('失敗後可以馬上重試', async () => {
    onOpenPreview = async () => ({ ok: false });
    await loadIsolated();
    await capture();
    expect(await props().onOpenInTab?.()).toBe(false);
    onOpenPreview = async () => ({ ok: true });
    expect(await props().onOpenInTab?.()).toBe(true);
    expect(previews()).toHaveLength(2);
  });

  it('換新打包後不受前一份冷卻與進行中的請求影響', async () => {
    await loadIsolated();
    await capture();
    await props().onOpenInTab?.();
    onOpenPreview = () => new Promise(() => {});
    void props().onOpenInTab?.({ step: 'image' });
    await capture();
    onOpenPreview = async () => ({ ok: true });
    expect(await props().onOpenInTab?.()).toBe(true);
    expect(await props().onOpenInTab?.({ step: 'image' })).toBe(true);
    expect(previews()).toHaveLength(4);
  });
});

describe('Esc 與焦點', () => {
  it('檢視層開著：Esc 只關檢視層，長按的重複 keydown 不關抽屜，再按一次才關', async () => {
    await loadIsolated();
    await capture();
    await click('bp-shot-thumb');
    expect(q('bp-shot-viewer')).not.toBeNull();
    await pressEscape();
    expect(q('bp-shot-viewer')).toBeNull();
    expect(host()).not.toBeNull();
    await pressEscape(true);
    await pressEscape(true);
    expect(host()).not.toBeNull();
    await pressEscape();
    expect(host()).toBeNull();
  });

  it('有焦點的按鈕因重新擷取而消失：焦點留在抽屜，Esc 仍可關閉', async () => {
    await loadIsolated();
    await capture();
    q('bp-shot-thumb')?.focus();
    await tick(LIMITS.shotReuseMs);
    onRequestShot = async () => ({ status: 'failed' });
    await capture();
    expect(shotStatus()).toBe('failed');
    await pressEscape();
    expect(host()).toBeNull();
  });
});

describe('shotUi', () => {
  it('藏起自己的 UI 後才回 ok；還原後恢復', async () => {
    await loadIsolated();
    await capture();
    const reply = vi.fn();
    void send({ type: 'shotUi', hidden: true, token: 'a' }).then(reply);
    await tick(0);
    expect(host()?.hasAttribute('data-bp-shot-hidden')).toBe(true);
    expect(reply).not.toHaveBeenCalled();
    await tick(50);
    expect(reply).toHaveBeenCalledWith({ ok: true });
    expect(await send({ type: 'shotUi', hidden: false, token: 'a' })).toEqual({ ok: true });
    expect(host()?.hasAttribute('data-bp-shot-hidden')).toBe(false);
  });
});

describe('首次提示', () => {
  it('沒看滿 2 次：顯示並 +1；抽屜開著再擷取不重複計次', async () => {
    mocks.uiState.shotTipShownCount = 1;
    await loadIsolated();
    await capture();
    expect(q('bp-shot-tip')).not.toBeNull();
    await capture();
    expect(q('bp-shot-tip')).not.toBeNull();
    expect(mocks.updateUiState.mock.calls).toEqual([[{ shotTipShownCount: 2 }]]);

    await click('bp-close');
    await capture();
    expect(shotStatus()).toBe('ok');
    expect(q('bp-shot-tip')).toBeNull();
  });

  it.each([
    ['已關閉', { shotTipShownCount: 0, shotTipDismissed: true }],
    ['看滿 2 次', { shotTipShownCount: 2, shotTipDismissed: false }],
  ])('%s：不顯示、不計次', async (_name, ui) => {
    Object.assign(mocks.uiState, ui);
    await loadIsolated();
    await capture();
    expect(shotStatus()).toBe('ok');
    expect(q('bp-shot-tip')).toBeNull();
    expect(mocks.updateUiState).not.toHaveBeenCalled();
  });

  it('沒拍到：不計次', async () => {
    mocks.uiState.shotTipShownCount = 0;
    onRequestShot = async () => ({ status: 'failed' });
    await loadIsolated();
    await capture();
    expect(mocks.updateUiState).not.toHaveBeenCalled();
  });

  it('讀不到 ui 狀態：抽屜與圖照常', async () => {
    mocks.getUiState.mockImplementation(() => Promise.reject(new Error('storage broken')));
    await loadIsolated();
    await capture();
    expect(shotStatus()).toBe('ok');
    expect(q('bp-shot-tip')).toBeNull();
  });

  it('按連結：開設定頁的輸出區塊、記為已關閉，焦點留在抽屜', async () => {
    mocks.uiState.shotTipShownCount = 0;
    await loadIsolated();
    await capture();
    q('bp-shot-settings')?.focus();
    await click('bp-shot-settings');
    expect(sentOf('openOptions')).toEqual([{ type: 'openOptions', section: 'output' }]);
    expect(mocks.uiState.shotTipDismissed).toBe(true);
    expect(q('bp-shot-tip')).toBeNull();
    await pressEscape();
    expect(host()).toBeNull();
  });
});
