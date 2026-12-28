// 拍照用戶端：隱藏與還原的時機、逾時、共用與沿用；rAF 由測試手動觸發，時間用假計時器
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  dispose,
  handleShotUi,
  takeShot,
  waitForPaint,
} from '../src/content/isolated/shotClient.ts';
import { mountRoot, RECBAR_TAG, type MountedRoot } from '../src/content/ui/mountRoot.ts';
import { LIMITS } from '../src/types/index.ts';
import type { RequestShotResponse } from '../src/types/messages.ts';

const FAILED: RequestShotResponse = { status: 'failed' };
const okShot = (name: string): RequestShotResponse => ({
  status: 'ok',
  dataUrl: `data:image/jpeg;base64,${name}`,
});

const sendMessage = vi.fn<(message: unknown) => Promise<unknown>>();
let frames = new Map<number, FrameRequestCallback>();
let nextFrameId = 1;
let roots: MountedRoot[] = [];

function mount(tag?: string): MountedRoot {
  const root = mountRoot(tag);
  roots.push(root);
  return root;
}

const isHidden = ({ host }: MountedRoot): boolean => host.hasAttribute('data-bp-shot-hidden');

/** 讓已完成的 Promise 往下走，不推進時間 */
const flush = (): Promise<unknown> => vi.advanceTimersByTimeAsync(0);

/** 觸發一個畫面的 rAF */
async function frame(): Promise<void> {
  const callbacks = [...frames.values()];
  frames.clear();
  for (const callback of callbacks) callback(performance.now());
  await flush();
}

async function paint(): Promise<void> {
  await frame();
  await frame();
}

/** 記錄 Promise 目前的結果；還沒完成時是 undefined */
function track<T>(promise: Promise<T>): { value: T | undefined } {
  const result: { value: T | undefined } = { value: undefined };
  void promise.then((value) => {
    result.value = value;
  });
  return result;
}

function deferred<T>(): { promise: Promise<T>; resolve(value: T): void } {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

beforeEach(() => {
  vi.useFakeTimers({
    toFake: ['setTimeout', 'clearTimeout', 'performance', 'Date'],
  });
  frames = new Map();
  nextFrameId = 1;
  roots = [];
  vi.stubGlobal('requestAnimationFrame', (callback: FrameRequestCallback) => {
    frames.set(nextFrameId, callback);
    nextFrameId += 1;
    return nextFrameId - 1;
  });
  vi.stubGlobal('cancelAnimationFrame', (id: number) => frames.delete(id));
  sendMessage.mockReset().mockResolvedValue(okShot('default'));
  vi.stubGlobal('chrome', { runtime: { sendMessage } });
});

afterEach(() => {
  dispose();
  for (const root of roots) root.destroy();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

describe('waitForPaint', () => {
  it('第 2 個 rAF 才完成，並清掉計時器', async () => {
    const result = track(waitForPaint());
    await frame();
    expect(result.value).toBeUndefined();
    await frame();
    expect(result.value).toBe(true);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('只等到 1 個 rAF：150ms 回 false，不留 rAF', async () => {
    const result = track(waitForPaint());
    await frame();
    await vi.advanceTimersByTimeAsync(149);
    expect(result.value).toBeUndefined();
    await vi.advanceTimersByTimeAsync(1);
    expect(result.value).toBe(false);
    expect(frames.size).toBe(0);
  });
});

describe('takeShot', () => {
  it('隱藏 → 2 個 rAF → 請 SW 拍 → 拿到圖才還原', async () => {
    const root = mount();
    const reply = deferred<unknown>();
    sendMessage.mockReturnValue(reply.promise);
    const result = track(takeShot());
    expect(isHidden(root)).toBe(true);
    await frame();
    expect(sendMessage).not.toHaveBeenCalled();
    await frame();
    expect(sendMessage.mock.calls).toEqual([[{ type: 'requestShot' }]]);
    expect(isHidden(root)).toBe(true);
    reply.resolve(okShot('a'));
    await flush();
    expect(result.value).toEqual(okShot('a'));
    expect(isHidden(root)).toBe(false);
  });

  it('沒有自己的 UI：不等 rAF 直接拍', async () => {
    const result = track(takeShot());
    await flush();
    expect(result.value).toEqual(okShot('default'));
    expect(frames.size).toBe(0);
  });

  it('等不到畫面更新：不拍，並還原', async () => {
    const root = mount();
    const result = track(takeShot());
    await vi.advanceTimersByTimeAsync(150);
    expect(result.value).toEqual(FAILED);
    expect(sendMessage).not.toHaveBeenCalled();
    expect(isHidden(root)).toBe(false);
  });

  it('等待期間才掛載的宿主：一掛載就隱藏，並重新等畫面更新後才拍', async () => {
    mount();
    void takeShot();
    await frame();
    const late = mount(RECBAR_TAG);
    expect(isHidden(late)).toBe(true);
    await frame();
    expect(sendMessage).not.toHaveBeenCalled();
    await frame();
    expect(sendMessage).not.toHaveBeenCalled();
    await frame();
    expect(sendMessage).toHaveBeenCalledTimes(1);
    expect(isHidden(late)).toBe(false);
  });

  const failures: [string, () => Promise<unknown>][] = [
    ['SW 回沒拍到', () => Promise.resolve(FAILED)],
    ['SW 沒有回覆內容', () => Promise.resolve(undefined)],
    ['SW 回空的圖', () => Promise.resolve({ status: 'ok', dataUrl: '' })],
    ['訊息被拒絕', () => Promise.reject(new Error('no receiver'))],
    [
      'context 失效（同步丟錯）',
      () => {
        throw new Error('Extension context invalidated.');
      },
    ],
  ];
  it.each(failures)('%s：當作沒拍到並還原，之後可再拍', async (_name, send) => {
    const root = mount();
    sendMessage.mockImplementationOnce(send);
    const result = track(takeShot());
    await paint();
    expect(result.value).toEqual(FAILED);
    expect(isHidden(root)).toBe(false);
    expect(vi.getTimerCount()).toBe(0);

    const retry = track(takeShot());
    await paint();
    expect(retry.value).toEqual(okShot('default'));
  });

  it('context 失效後 chrome.runtime 不存在：當作沒拍到並還原', async () => {
    const root = mount();
    vi.stubGlobal('chrome', {});
    const result = track(takeShot());
    await paint();
    expect(result.value).toEqual(FAILED);
    expect(isHidden(root)).toBe(false);
  });

  it('從藏 UI 起算 700ms 逾時（含等畫面更新的時間），並還原', async () => {
    const root = mount();
    sendMessage.mockReturnValue(new Promise(() => {}));
    const result = track(takeShot());
    await vi.advanceTimersByTimeAsync(140);
    await paint();
    expect(sendMessage).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(LIMITS.shotTimeoutMs - 140 - 1);
    expect(result.value).toBeUndefined();
    expect(isHidden(root)).toBe(true);
    await vi.advanceTimersByTimeAsync(1);
    expect(result.value).toEqual(FAILED);
    expect(isHidden(root)).toBe(false);
  });

  it('主執行緒卡住、回覆比逾時計時器先處理：超過 700ms 仍丟掉', async () => {
    const root = mount();
    const reply = deferred<unknown>();
    sendMessage.mockReturnValue(reply.promise);
    const start = performance.now();
    const result = track(takeShot());
    await paint();
    vi.spyOn(performance, 'now').mockReturnValue(start + LIMITS.shotTimeoutMs + 1);
    reply.resolve(okShot('late'));
    await flush();
    vi.mocked(performance.now).mockRestore();
    expect(result.value).toEqual(FAILED);
    expect(isHidden(root)).toBe(false);
  });

  it('遲到的結果不影響下一次拍照', async () => {
    const root = mount();
    const late = deferred<unknown>();
    const next = deferred<unknown>();
    sendMessage.mockReturnValueOnce(late.promise).mockReturnValueOnce(next.promise);
    const first = track(takeShot());
    await paint();
    await vi.advanceTimersByTimeAsync(LIMITS.shotTimeoutMs);
    expect(first.value).toEqual(FAILED);

    const second = track(takeShot());
    await paint();
    late.resolve(okShot('late'));
    await flush();
    expect(second.value).toBeUndefined();
    expect(isHidden(root)).toBe(true);
    next.resolve(okShot('next'));
    await flush();
    expect(second.value).toEqual(okShot('next'));
    expect(isHidden(root)).toBe(false);
  });

  it('進行中的拍照共用', async () => {
    const root = mount();
    const results = [track(takeShot()), track(takeShot())];
    await paint();
    results.push(track(takeShot()));
    await flush();
    expect(results.map(({ value }) => value)).toEqual(Array(3).fill(okShot('default')));
    expect(sendMessage).toHaveBeenCalledTimes(1);
    expect(isHidden(root)).toBe(false);
  });

  it('500ms 內沿用成功的圖且不再隱藏，之後重拍；到期後不留計時器', async () => {
    const root = mount();
    sendMessage.mockResolvedValueOnce(okShot('a')).mockResolvedValueOnce(okShot('b'));
    void takeShot();
    await paint();
    await vi.advanceTimersByTimeAsync(LIMITS.shotReuseMs - 1);
    const reused = track(takeShot());
    expect(isHidden(root)).toBe(false);
    await flush();
    expect(reused.value).toEqual(okShot('a'));
    expect(vi.getTimerCount()).toBe(1);

    await vi.advanceTimersByTimeAsync(1);
    expect(vi.getTimerCount()).toBe(0);
    const again = track(takeShot());
    await paint();
    expect(again.value).toEqual(okShot('b'));
    expect(sendMessage).toHaveBeenCalledTimes(2);
  });

  it('到期後暫存真的清空：時鐘倒退也拿不到舊圖', async () => {
    const shotAt = performance.now();
    void takeShot();
    await flush();
    await vi.advanceTimersByTimeAsync(LIMITS.shotReuseMs);
    // 只有時間比對、沒有清掉暫存時，這裡會沿用舊圖
    vi.spyOn(performance, 'now').mockReturnValue(shotAt);
    void takeShot();
    await flush();
    vi.mocked(performance.now).mockRestore();
    expect(sendMessage).toHaveBeenCalledTimes(2);
  });
});

describe('takeShot：網址與沿用期限', () => {
  afterEach(() => history.replaceState(null, '', '#'));

  it('換了網址：不沿用舊圖並清掉暫存，回到原網址也要重拍', async () => {
    history.replaceState(null, '', '#a');
    sendMessage.mockResolvedValueOnce(okShot('a')).mockResolvedValueOnce(FAILED);
    void takeShot();
    await flush();
    history.replaceState(null, '', '#b');
    const moved = track(takeShot());
    await flush();
    expect(moved.value).toEqual(FAILED);
    expect(vi.getTimerCount()).toBe(0);
    history.replaceState(null, '', '#a');
    const back = track(takeShot());
    await flush();
    expect(back.value).toEqual(okShot('default'));
    expect(sendMessage).toHaveBeenCalledTimes(3);
  });

  it('等待畫面時換了網址：圖算新網址的，在新網址可沿用', async () => {
    mount();
    history.replaceState(null, '', '#a');
    void takeShot();
    await frame();
    history.replaceState(null, '', '#b');
    await frame();
    const reused = track(takeShot());
    await flush();
    expect(reused.value).toEqual(okShot('default'));
    expect(sendMessage).toHaveBeenCalledTimes(1);
  });

  it('進行中的拍照是別的網址：當作沒拍到，不同時拍兩張，也不影響原本那張', async () => {
    const root = mount();
    history.replaceState(null, '', '#a');
    const reply = deferred<unknown>();
    sendMessage.mockReturnValueOnce(reply.promise);
    const first = track(takeShot());
    await paint();
    history.replaceState(null, '', '#b');
    const second = track(takeShot());
    await flush();
    expect(second.value).toEqual(FAILED);
    expect(isHidden(root)).toBe(true);
    reply.resolve(okShot('a'));
    await flush();
    expect(first.value).toEqual(okShot('a'));
    expect(sendMessage).toHaveBeenCalledTimes(1);
    expect(isHidden(root)).toBe(false);
  });

  it('500ms 從送出 requestShot 起算，不從藏 UI 或收到回覆起算', async () => {
    mount();
    const reply = deferred<unknown>();
    sendMessage.mockReturnValueOnce(reply.promise);
    void takeShot();
    await vi.advanceTimersByTimeAsync(100);
    await paint(); // 第 100ms 送出
    await vi.advanceTimersByTimeAsync(300);
    reply.resolve(okShot('a'));
    await flush();
    await vi.advanceTimersByTimeAsync(LIMITS.shotReuseMs - 300 - 1);
    const reused = track(takeShot());
    await flush();
    expect(reused.value).toEqual(okShot('a'));
    await vi.advanceTimersByTimeAsync(1);
    expect(vi.getTimerCount()).toBe(0);
    void takeShot();
    await paint();
    expect(sendMessage).toHaveBeenCalledTimes(2);
  });

  it('送出後超過 500ms 才收到：照常回傳，但不留暫存', async () => {
    const reply = deferred<unknown>();
    sendMessage.mockReturnValueOnce(reply.promise);
    const result = track(takeShot());
    await vi.advanceTimersByTimeAsync(LIMITS.shotReuseMs);
    reply.resolve(okShot('slow'));
    await flush();
    expect(result.value).toEqual(okShot('slow'));
    expect(vi.getTimerCount()).toBe(0);
    void takeShot();
    await flush();
    expect(sendMessage).toHaveBeenCalledTimes(2);
  });
});

describe('取消等待與卡頓', () => {
  it('waitForPaint 取消：立即回 false，不留計時器與 rAF', async () => {
    const controller = new AbortController();
    const result = track(waitForPaint(controller.signal));
    await frame();
    controller.abort();
    expect(vi.getTimerCount()).toBe(0);
    expect(frames.size).toBe(0);
    await flush();
    expect(result.value).toBe(false);
  });

  it('等待畫面時 dispose：立即結束，不留計時器與 rAF，也不拍', async () => {
    const root = mount();
    const shot = track(takeShot());
    const reply = track(handleShotUi({ hidden: true, token: 't' }));
    await frame();
    dispose();
    expect(vi.getTimerCount()).toBe(0);
    expect(frames.size).toBe(0);
    expect(isHidden(root)).toBe(false);
    await flush();
    expect(shot.value).toEqual(FAILED);
    expect(reply.value).toEqual({ ok: false });
    expect(sendMessage).not.toHaveBeenCalled();
  });

  it('等待畫面時就收到還原：立即回 ok: false，不留計時器與 rAF', async () => {
    mount();
    const reply = track(handleShotUi({ hidden: true, token: 't' }));
    await frame();
    await handleShotUi({ hidden: false, token: 't' });
    await flush();
    expect(reply.value).toEqual({ ok: false });
    expect(vi.getTimerCount()).toBe(0);
    expect(frames.size).toBe(0);
  });

  it('等待畫面時整段逾時（一直有新宿主）：取消等待，不拍', async () => {
    mount();
    const result = track(takeShot());
    for (let elapsed = 0; elapsed < 600; elapsed += 100) {
      await vi.advanceTimersByTimeAsync(100);
      mount(RECBAR_TAG);
      await paint();
    }
    await vi.advanceTimersByTimeAsync(LIMITS.shotTimeoutMs - 600);
    expect(result.value).toEqual(FAILED);
    expect(vi.getTimerCount()).toBe(0);
    expect(frames.size).toBe(0);
    expect(sendMessage).not.toHaveBeenCalled();
  });

  it('主執行緒卡住、畫面更新時已超過 700ms：不送 requestShot，並還原', async () => {
    const root = mount();
    const start = performance.now();
    const result = track(takeShot());
    await frame();
    vi.spyOn(performance, 'now').mockReturnValue(start + LIMITS.shotTimeoutMs + 1);
    await frame();
    vi.mocked(performance.now).mockRestore();
    expect(result.value).toEqual(FAILED);
    expect(sendMessage).not.toHaveBeenCalled();
    expect(isHidden(root)).toBe(false);
  });
});

describe('handleShotUi', () => {
  it('第 2 個 rAF 之前不回覆；還原後重新看得見', async () => {
    const root = mount();
    const reply = track(handleShotUi({ hidden: true, token: 't' }));
    expect(isHidden(root)).toBe(true);
    await frame();
    expect(reply.value).toBeUndefined();
    await frame();
    expect(reply.value).toEqual({ ok: true });
    expect(isHidden(root)).toBe(true);
    expect(await handleShotUi({ hidden: false, token: 't' })).toEqual({ ok: true });
    expect(isHidden(root)).toBe(false);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('rAF 不觸發：150ms 回 ok: false 且已還原', async () => {
    const root = mount();
    const reply = track(handleShotUi({ hidden: true, token: 't' }));
    await vi.advanceTimersByTimeAsync(149);
    expect(reply.value).toBeUndefined();
    await vi.advanceTimersByTimeAsync(1);
    expect(reply.value).toEqual({ ok: false });
    expect(isHidden(root)).toBe(false);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('同 token 重送：一起等畫面更新，只需一次還原', async () => {
    const root = mount();
    const replies = [
      track(handleShotUi({ hidden: true, token: 't' })),
      track(handleShotUi({ hidden: true, token: 't' })),
    ];
    await paint();
    expect(replies.map(({ value }) => value)).toEqual([{ ok: true }, { ok: true }]);
    await handleShotUi({ hidden: false, token: 't' });
    expect(isHidden(root)).toBe(false);
  });

  it('依 token 還原：不影響別的 token 與進行中的 takeShot', async () => {
    const root = mount();
    sendMessage.mockReturnValue(new Promise(() => {}));
    void takeShot();
    void handleShotUi({ hidden: true, token: 'a' });
    void handleShotUi({ hidden: true, token: 'b' });
    await paint();
    await handleShotUi({ hidden: false, token: 'unknown' });
    await handleShotUi({ hidden: false, token: 'a' });
    await vi.advanceTimersByTimeAsync(LIMITS.shotTimeoutMs);
    expect(isHidden(root)).toBe(true);
    await handleShotUi({ hidden: false, token: 'b' });
    expect(isHidden(root)).toBe(false);
  });

  it('沒收到還原：1.5 秒自動還原', async () => {
    const root = mount();
    void handleShotUi({ hidden: true, token: 't' });
    await paint();
    await vi.advanceTimersByTimeAsync(1499);
    expect(isHidden(root)).toBe(true);
    await vi.advanceTimersByTimeAsync(1);
    expect(isHidden(root)).toBe(false);
  });

  it('等待期間就被還原：不可回報已藏好', async () => {
    const root = mount();
    const reply = track(handleShotUi({ hidden: true, token: 't' }));
    await frame();
    await handleShotUi({ hidden: false, token: 't' });
    await frame();
    expect(reply.value).toEqual({ ok: false });
    expect(isHidden(root)).toBe(false);
  });
});

describe('dispose', () => {
  it('進行中的拍照與 SW 的隱藏都立即還原，不留計時器', async () => {
    const root = mount();
    const reply = deferred<unknown>();
    sendMessage.mockReturnValueOnce(reply.promise);
    const shot = track(takeShot());
    void handleShotUi({ hidden: true, token: 't' });
    await paint();
    dispose();
    expect(isHidden(root)).toBe(false);
    expect(vi.getTimerCount()).toBe(0);
    reply.resolve(okShot('late'));
    await flush();
    expect(shot.value).toEqual(FAILED);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('清掉可沿用的圖', async () => {
    void takeShot();
    await flush();
    dispose();
    expect(vi.getTimerCount()).toBe(0);
    void takeShot();
    await flush();
    expect(sendMessage).toHaveBeenCalledTimes(2);
  });
});
