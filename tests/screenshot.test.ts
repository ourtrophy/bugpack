// 拍照服務（T084，architecture 第 21.1～21.3 節）：假 chrome.tabs；真實像素由 tests/e2e/shot-service.spec.ts 驗證
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { handleShotMessage, takeTabShot } from '../src/background/screenshot.ts';
import { enqueueForTab } from '../src/background/tabSerial.ts';
import { LIMITS } from '../src/types/index.ts';
import type { RuntimeMessage } from '../src/types/messages.ts';

const TAB = 7;
const WINDOW = 1;
const PREFIX = 'data:image/jpeg;base64,';
const SMALL = `${PREFIX}${btoa('small')}`;
const HUGE = PREFIX + 'A'.repeat(LIMITS.shotMaxChars);
const FAILED = { status: 'failed' };
const REQUEST: RuntimeMessage = { type: 'requestShot' };
const SENDER = { id: 'bugpack', frameId: 0, tab: { id: TAB } };

type Activated = (info: { tabId: number; windowId: number }) => void;

function installFakeChrome() {
  const listeners = new Set<Activated>();
  const tab: Record<string, unknown> = {
    active: true,
    windowId: WINDOW,
    url: 'http://localhost:3000/a',
  };
  const tabs = {
    get: vi.fn<(tabId: number) => Promise<unknown>>(async () => ({ ...tab })),
    captureVisibleTab: vi.fn<(windowId: number, options: unknown) => Promise<string>>(
      async () => SMALL,
    ),
    onActivated: {
      addListener: (cb: Activated) => void listeners.add(cb),
      removeListener: (cb: Activated) => void listeners.delete(cb),
    },
  };
  vi.stubGlobal('chrome', { runtime: { id: 'bugpack' }, tabs });
  return {
    tab,
    tabs,
    listeners,
    activate: (windowId: number) => listeners.forEach((cb) => cb({ tabId: 99, windowId })),
    /** 拍照進行中發生的事；拍照本身照樣成功 */
    duringCapture: (action: () => void, dataUrl = SMALL) =>
      tabs.captureVisibleTab.mockImplementation(async () => {
        action();
        return dataUrl;
      }),
  };
}

/** 換掉重編用的瀏覽器 API；outputBytes 是重編後的 JPEG 大小 */
function stubImaging(width: number, height: number, outputBytes: number) {
  const close = vi.fn();
  const sizes: [number, number][] = [];
  const convertToBlob = vi.fn(
    async ({ type }: { type: string; quality: number }) =>
      new Blob([new Uint8Array(outputBytes)], { type }),
  );
  vi.stubGlobal(
    'createImageBitmap',
    vi.fn(async () => ({ width, height, close })),
  );
  vi.stubGlobal(
    'OffscreenCanvas',
    class {
      constructor(w: number, h: number) {
        sizes.push([w, h]);
      }
      getContext() {
        return { drawImage: () => {} };
      }
      convertToBlob = convertToBlob;
    },
  );
  return { close, sizes, convertToBlob };
}

let fake: ReturnType<typeof installFakeChrome>;

beforeEach(() => {
  fake = installFakeChrome();
});

afterEach(() => {
  // 每一條路徑結束後都不可留下監聽
  expect(fake.listeners.size).toBe(0);
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe('takeTabShot', () => {
  it('成功：拍該分頁所在視窗，JPEG 品質 90，原圖直接回傳', async () => {
    await expect(takeTabShot(TAB)).resolves.toEqual({ status: 'ok', dataUrl: SMALL });
    expect(fake.tabs.captureVisibleTab).toHaveBeenCalledTimes(1);
    expect(fake.tabs.captureVisibleTab).toHaveBeenCalledWith(WINDOW, {
      format: 'jpeg',
      quality: 90,
    });
    expect(fake.tabs.get.mock.calls).toEqual([[TAB], [TAB]]);
  });

  it('被拒絕（沒有權限、超過每秒次數）→ failed，不重試', async () => {
    fake.tabs.captureVisibleTab.mockRejectedValue(
      new Error("Either the '<all_urls>' or 'activeTab' permission is required."),
    );
    await expect(takeTabShot(TAB)).resolves.toEqual(FAILED);
    expect(fake.tabs.captureVisibleTab).toHaveBeenCalledTimes(1);
  });

  it('分頁已關閉（tabs.get 拒絕）→ failed', async () => {
    fake.tabs.get.mockRejectedValue(new Error('No tab with id: 7.'));
    await expect(takeTabShot(TAB)).resolves.toEqual(FAILED);
  });

  it('拍前不在前景 → failed，不拍', async () => {
    fake.tab.active = false;
    await expect(takeTabShot(TAB)).resolves.toEqual(FAILED);
    expect(fake.tabs.captureVisibleTab).not.toHaveBeenCalled();
  });

  it.each([
    ['換了分頁', { active: false }],
    ['移到別的視窗', { windowId: 2 }],
    ['換到別的來源', { url: 'http://app.test:3000/a' }],
    ['同主機換了埠', { url: 'http://localhost:4000/a' }],
  ])('拍完發現%s → failed', async (_name, change) => {
    fake.duringCapture(() => Object.assign(fake.tab, change));
    await expect(takeTabShot(TAB)).resolves.toEqual(FAILED);
    expect(fake.tabs.captureVisibleTab).toHaveBeenCalledTimes(1);
  });

  it('期間只換了路徑（SPA）→ 仍為 ok', async () => {
    fake.duringCapture(() => Object.assign(fake.tab, { url: 'http://localhost:3000/b?x=1' }));
    await expect(takeTabShot(TAB)).resolves.toEqual({ status: 'ok', dataUrl: SMALL });
  });

  it('不透明來源（file:）換到另一個檔案 → failed', async () => {
    fake.tab.url = 'file:///C:/a.html';
    fake.duringCapture(() => Object.assign(fake.tab, { url: 'file:///C:/b.html' }));
    await expect(takeTabShot(TAB)).resolves.toEqual(FAILED);
  });

  describe.each([
    ['undefined', undefined],
    ['空字串', ''],
    ['無法解析', 'not a url'],
  ])('tab.url 為%s', (_name, url) => {
    it('拍前 → failed，不拍', async () => {
      fake.tab.url = url;
      await expect(takeTabShot(TAB)).resolves.toEqual(FAILED);
      expect(fake.tabs.captureVisibleTab).not.toHaveBeenCalled();
    });

    it('拍後 → failed', async () => {
      fake.duringCapture(() => Object.assign(fake.tab, { url }));
      await expect(takeTabShot(TAB)).resolves.toEqual(FAILED);
    });
  });

  it('期間同視窗切走又切回來（前後都在前景）→ failed', async () => {
    fake.duringCapture(() => fake.activate(WINDOW));
    await expect(takeTabShot(TAB)).resolves.toEqual(FAILED);
  });

  it('期間別的視窗切換分頁 → 仍為 ok', async () => {
    fake.duringCapture(() => fake.activate(WINDOW + 1));
    await expect(takeTabShot(TAB)).resolves.toEqual({ status: 'ok', dataUrl: SMALL });
  });
});

describe('takeTabShot：過大重編', () => {
  it('剛好等於上限：不重編', async () => {
    const { convertToBlob } = stubImaging(3840, 2160, 5);
    const exact = HUGE.slice(0, LIMITS.shotMaxChars);
    fake.tabs.captureVisibleTab.mockResolvedValue(exact);
    const result = await takeTabShot(TAB);
    // 不用 toEqual：失敗時會印出整張圖
    expect(result.status === 'ok' && result.dataUrl === exact).toBe(true);
    expect(convertToBlob).not.toHaveBeenCalled();
  });

  it('超過上限：縮到長邊 2560、品質 80 重編一次後成功', async () => {
    const { close, sizes, convertToBlob } = stubImaging(3840, 2160, 5);
    fake.tabs.captureVisibleTab.mockResolvedValue(HUGE);
    await expect(takeTabShot(TAB)).resolves.toEqual({
      status: 'ok',
      dataUrl: `${PREFIX}${btoa('\0'.repeat(5))}`,
    });
    expect(sizes).toEqual([[2560, 1440]]);
    expect(convertToBlob.mock.calls).toEqual([[{ type: 'image/jpeg', quality: 0.8 }]]);
    expect(close).toHaveBeenCalledTimes(1);
  });

  it('重編後仍過大 → failed，只重編一次', async () => {
    const { convertToBlob } = stubImaging(3840, 2160, LIMITS.shotMaxChars);
    fake.tabs.captureVisibleTab.mockResolvedValue(HUGE);
    expect((await takeTabShot(TAB)).status).toBe('failed');
    expect(convertToBlob).toHaveBeenCalledTimes(1);
  });

  it('解不開、編碼失敗 → failed，bitmap 仍會釋放', async () => {
    const { close, convertToBlob } = stubImaging(3840, 2160, 5);
    fake.tabs.captureVisibleTab.mockResolvedValue(HUGE);
    convertToBlob.mockRejectedValue(new Error('encode'));
    await expect(takeTabShot(TAB)).resolves.toEqual(FAILED);
    expect(close).toHaveBeenCalledTimes(1);
    vi.mocked(createImageBitmap).mockRejectedValue(new Error('bad image'));
    await expect(takeTabShot(TAB)).resolves.toEqual(FAILED);
  });
});

describe('takeTabShot：逾時', () => {
  it('captureVisibleTab 永不回覆：剛好 shotTimeoutMs 回 failed，監聽已移除', async () => {
    vi.useFakeTimers();
    fake.tabs.captureVisibleTab.mockReturnValue(new Promise(() => {}));
    const done = vi.fn();
    void takeTabShot(TAB).then(done);
    await vi.advanceTimersByTimeAsync(LIMITS.shotTimeoutMs - 1);
    expect(done).not.toHaveBeenCalled();
    expect(fake.listeners.size).toBe(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(done).toHaveBeenCalledWith(FAILED);
    expect(fake.listeners.size).toBe(0);
  });

  it('遲到的圖直接丟：不再重編', async () => {
    vi.useFakeTimers();
    const { convertToBlob } = stubImaging(3840, 2160, 5);
    let finish: (dataUrl: string) => void = () => {};
    fake.tabs.captureVisibleTab.mockReturnValue(new Promise((resolve) => (finish = resolve)));
    const done = vi.fn();
    void takeTabShot(TAB).then(done);
    await vi.advanceTimersByTimeAsync(LIMITS.shotTimeoutMs);
    finish(HUGE);
    await vi.advanceTimersByTimeAsync(LIMITS.shotTimeoutMs);
    expect(done.mock.calls).toEqual([[FAILED]]);
    expect(createImageBitmap).not.toHaveBeenCalled();
    expect(convertToBlob).not.toHaveBeenCalled();
  });

  it('成功後不留計時器', async () => {
    vi.useFakeTimers();
    await takeTabShot(TAB);
    expect(vi.getTimerCount()).toBe(0);
  });
});

describe('handleShotMessage', () => {
  const send = (sender: unknown, message: RuntimeMessage = REQUEST) => {
    const sendResponse = vi.fn();
    const kept = handleShotMessage(message, sender as chrome.runtime.MessageSender, sendResponse);
    return { kept, sendResponse };
  };

  it('自己的 content script（最上層頁框）：保持通道並回覆結果', async () => {
    const { kept, sendResponse } = send(SENDER);
    expect(kept).toBe(true);
    await vi.waitFor(() => expect(sendResponse).toHaveBeenCalledTimes(1));
    expect(sendResponse).toHaveBeenCalledWith({ status: 'ok', dataUrl: SMALL });
    expect(fake.tabs.get).toHaveBeenCalledWith(TAB);
  });

  it.each([
    ['sender.id 不同', { ...SENDER, id: 'someone-else' }],
    ['沒有 sender.tab', { id: 'bugpack', frameId: 0 }],
    ['子頁框', { ...SENDER, frameId: 3 }],
    ['沒有 frameId', { id: 'bugpack', tab: { id: TAB } }],
  ])('%s：不拍、不回覆', async (_name, sender) => {
    const { kept, sendResponse } = send(sender);
    expect(kept).toBeUndefined();
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(fake.tabs.get).not.toHaveBeenCalled();
    expect(fake.tabs.captureVisibleTab).not.toHaveBeenCalled();
    expect(sendResponse).not.toHaveBeenCalled();
  });

  it('別種訊息不處理', () => {
    expect(send(SENDER, { type: 'getShortcuts' }).kept).toBeUndefined();
    expect(fake.tabs.get).not.toHaveBeenCalled();
  });

  it(
    '同分頁的佇列工作正在等這張圖（stop 的情境）：仍會回覆，不死結',
    { timeout: 1_500 },
    async () => {
      const order: string[] = [];
      await enqueueForTab(TAB, async () => {
        order.push('stop 開始');
        await new Promise<void>((resolve) => {
          handleShotMessage(REQUEST, SENDER as unknown as chrome.runtime.MessageSender, () => {
            order.push('拿到圖');
            resolve();
          });
        });
        order.push('stop 結束');
      });
      expect(order).toEqual(['stop 開始', '拿到圖', 'stop 結束']);
    },
  );
});
