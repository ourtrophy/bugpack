// copyText／downloadMarkdown：writeText → execCommand 備援 → 'failed'，備援 textarea 一定移除
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  canCopyImage,
  copyImage,
  copyText,
  downloadMarkdown,
} from '../src/content/ui/clipboard.ts';
import { shotToPng } from '../src/content/ui/shotImage.ts';

// 轉檔本身由 shotImage.test.ts 與 E2E 驗證，這裡只看剪貼簿怎麼用它
vi.mock('../src/content/ui/shotImage.ts', () => ({ shotToPng: vi.fn() }));

const TEXT = '## Bug Report\nline 2 <img src=x onerror=alert(1)>';

/** 換掉 navigator.clipboard（happy-dom 的 navigator.clipboard 是 getter） */
function setClipboard(value: unknown): void {
  Object.defineProperty(navigator, 'clipboard', { configurable: true, get: () => value });
}

/** happy-dom 沒有 execCommand：每個測試自己裝 */
function setExecCommand(impl: (command: string) => boolean) {
  const fn = vi.fn(impl);
  Object.defineProperty(document, 'execCommand', { configurable: true, writable: true, value: fn });
  return fn;
}

function textareaCount(): number {
  return document.body.querySelectorAll('textarea').length;
}

beforeEach(() => {
  vi.useFakeTimers();
  document.body.replaceChildren();
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe('copyText', () => {
  it('writeText 成功時回傳 ok，不走 execCommand', async () => {
    const writeText = vi.fn(() => Promise.resolve());
    setClipboard({ writeText });
    const exec = setExecCommand(() => true);
    await expect(copyText(TEXT)).resolves.toBe('ok');
    expect(writeText).toHaveBeenCalledWith(TEXT);
    expect(exec).not.toHaveBeenCalled();
  });

  it('writeText reject 時改走 execCommand，成功回傳 ok，textarea 已移除', async () => {
    setClipboard({ writeText: vi.fn(() => Promise.reject(new Error('denied'))) });
    let seenValue: string | undefined;
    let seenInBody = false;
    const exec = setExecCommand((command) => {
      const ta = document.body.querySelector('textarea');
      seenInBody = !!ta;
      seenValue = ta?.value;
      return command === 'copy';
    });
    await expect(copyText(TEXT)).resolves.toBe('ok');
    expect(exec).toHaveBeenCalledWith('copy');
    // 複製當下 textarea 掛在 document.body、內容是全文
    expect(seenInBody).toBe(true);
    expect(seenValue).toBe(TEXT);
    expect(textareaCount()).toBe(0);
  });

  it('備援 textarea 不可見、不擋滑鼠（CSSOM 設定）', async () => {
    setClipboard({ writeText: vi.fn(() => Promise.reject(new Error('denied'))) });
    let style: CSSStyleDeclaration | undefined;
    setExecCommand(() => {
      style = document.body.querySelector('textarea')?.style;
      return true;
    });
    await copyText(TEXT);
    expect(style?.position).toBe('fixed');
    expect(style?.opacity).toBe('0');
    expect(style?.pointerEvents).toBe('none');
  });

  it('writeText reject 且 execCommand 回傳 false：回傳 failed，textarea 已移除', async () => {
    setClipboard({ writeText: vi.fn(() => Promise.reject(new Error('denied'))) });
    setExecCommand(() => false);
    await expect(copyText(TEXT)).resolves.toBe('failed');
    expect(textareaCount()).toBe(0);
  });

  it('execCommand 丟錯也回傳 failed，textarea 已移除', async () => {
    setClipboard({ writeText: vi.fn(() => Promise.reject(new Error('denied'))) });
    setExecCommand(() => {
      throw new Error('boom');
    });
    await expect(copyText(TEXT)).resolves.toBe('failed');
    expect(textareaCount()).toBe(0);
  });

  it('沒有 navigator.clipboard（非安全來源）時直接走 execCommand', async () => {
    setClipboard(undefined);
    const exec = setExecCommand(() => true);
    await expect(copyText(TEXT)).resolves.toBe('ok');
    expect(exec).toHaveBeenCalledWith('copy');
    expect(textareaCount()).toBe(0);
  });
});

describe('canCopyImage／copyImage', () => {
  const DATA_URL = 'data:image/jpeg;base64,c2VjcmV0';
  const PNG = new Blob(['png'], { type: 'image/png' });

  class FakeClipboardItem {
    readonly data: Record<string, Promise<Blob>>;
    constructor(data: Record<string, Promise<Blob>>) {
      this.data = data;
    }
  }

  /** 和真的 clipboard.write 一樣：等每個型別的 Promise，有一個失敗就 reject */
  function makeWrite() {
    return vi.fn(async (items: FakeClipboardItem[]) => {
      for (const item of items) await Promise.all(Object.values(item.data));
    });
  }

  beforeEach(() => {
    vi.stubGlobal('ClipboardItem', FakeClipboardItem);
    vi.mocked(shotToPng).mockReset().mockResolvedValue(PNG);
  });

  it('canCopyImage：clipboard.write 與 ClipboardItem 都有才為真', () => {
    setClipboard({ write: makeWrite() });
    expect(canCopyImage()).toBe(true);
    setClipboard({ writeText: vi.fn() });
    expect(canCopyImage()).toBe(false);
    setClipboard(undefined);
    expect(canCopyImage()).toBe(false);
    setClipboard({ write: makeWrite() });
    vi.stubGlobal('ClipboardItem', undefined);
    expect(canCopyImage()).toBe(false);
  });

  it('轉檔還沒完成、第一個 await 之前就已呼叫 write；轉完才回傳 ok', async () => {
    let finish: (blob: Blob) => void = () => {};
    vi.mocked(shotToPng).mockReturnValue(new Promise<Blob>((r) => (finish = r)));
    const write = makeWrite();
    setClipboard({ write });
    const result = copyImage(DATA_URL);
    // 這裡沒有任何 await：仍在呼叫端的同一個 tick
    expect(write).toHaveBeenCalledTimes(1);
    expect(shotToPng).toHaveBeenCalledWith(DATA_URL);
    finish(PNG);
    await expect(result).resolves.toBe('ok');
  });

  it('只放一個項目、只有 image/png 一種型別，內容是轉好的 PNG', async () => {
    const write = makeWrite();
    setClipboard({ write });
    await expect(copyImage(DATA_URL)).resolves.toBe('ok');
    const items = write.mock.calls[0]![0];
    expect(items).toHaveLength(1);
    expect(Object.keys(items[0]!.data)).toEqual(['image/png']);
    await expect(items[0]!.data['image/png']).resolves.toBe(PNG);
  });

  it('write 拒絕：回傳 failed，不退回 writeText／execCommand', async () => {
    const writeText = vi.fn(() => Promise.resolve());
    setClipboard({ write: vi.fn(() => Promise.reject(new Error('denied'))), writeText });
    const exec = setExecCommand(() => true);
    await expect(copyImage(DATA_URL)).resolves.toBe('failed');
    expect(writeText).not.toHaveBeenCalled();
    expect(exec).not.toHaveBeenCalled();
  });

  it('轉檔失敗：回傳 failed', async () => {
    vi.mocked(shotToPng).mockRejectedValue(new Error('decode failed'));
    setClipboard({ write: makeWrite() });
    await expect(copyImage(DATA_URL)).resolves.toBe('failed');
  });

  it('不支援圖片剪貼簿：回傳 failed，不轉檔', async () => {
    setClipboard(undefined);
    await expect(copyImage(DATA_URL)).resolves.toBe('failed');
    expect(shotToPng).not.toHaveBeenCalled();
  });
});

describe('downloadMarkdown', () => {
  it('用 Blob＋<a download> 下載，事後 revokeObjectURL、移除 <a>', () => {
    const create = vi.fn(() => 'blob:mock-url');
    const revoke = vi.fn();
    Object.defineProperty(URL, 'createObjectURL', {
      configurable: true,
      writable: true,
      value: create,
    });
    Object.defineProperty(URL, 'revokeObjectURL', {
      configurable: true,
      writable: true,
      value: revoke,
    });
    const clicked: { href: string; download: string }[] = [];
    vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(function (
      this: HTMLAnchorElement,
    ) {
      clicked.push({ href: this.href, download: this.download });
    });

    downloadMarkdown(TEXT, 'bugpack.md');

    expect(create).toHaveBeenCalledTimes(1);
    const blob = (create.mock.calls[0] as unknown as [Blob])[0];
    expect(blob).toBeInstanceOf(Blob);
    expect(blob.type).toContain('text/markdown');
    expect(clicked).toEqual([{ href: 'blob:mock-url', download: 'bugpack.md' }]);
    expect(document.querySelectorAll('a').length).toBe(0);
    expect(revoke).not.toHaveBeenCalled();
    vi.runAllTimers();
    expect(revoke).toHaveBeenCalledWith('blob:mock-url');
  });
});
