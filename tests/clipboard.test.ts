// copyText／downloadMarkdown：writeText → execCommand 備援 → 'failed'，備援 textarea 一定移除
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { copyText, downloadMarkdown } from '../src/content/ui/clipboard.ts';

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
