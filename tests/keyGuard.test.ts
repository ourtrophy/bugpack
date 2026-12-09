// keyGuard：事件路徑含宿主時在 window capture 停止傳遞（不 preventDefault），宿主外不受影響
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { installKeyGuard } from '../src/content/ui/keyGuard.ts';

let host: HTMLElement;
let inner: HTMLInputElement;
let outside: HTMLInputElement;
let uninstall: (() => void) | undefined;
const cleanups: Array<() => void> = [];

/** 模擬網頁自己的快捷鍵：在 keyGuard 之後註冊的 window capture 監聽 */
function addPageListener(type: string) {
  const spy = vi.fn();
  window.addEventListener(type, spy, { capture: true });
  cleanups.push(() => window.removeEventListener(type, spy, { capture: true }));
  return spy;
}

function keydown(target: EventTarget, key = 'k'): KeyboardEvent {
  const event = new KeyboardEvent('keydown', {
    key,
    bubbles: true,
    composed: true,
    cancelable: true,
  });
  target.dispatchEvent(event);
  return event;
}

beforeEach(() => {
  document.body.replaceChildren();
  host = document.createElement('bugpack-root');
  const shadow = host.attachShadow({ mode: 'open' });
  inner = document.createElement('input');
  shadow.appendChild(inner);
  outside = document.createElement('input');
  document.documentElement.appendChild(host);
  document.body.appendChild(outside);
});

afterEach(() => {
  uninstall?.();
  uninstall = undefined;
  while (cleanups.length) cleanups.pop()?.();
  host.remove();
});

describe('installKeyGuard', () => {
  it('宿主內的 keydown：之後註冊的 window capture 監聽收不到，且沒有 preventDefault', () => {
    uninstall = installKeyGuard(() => host);
    const page = addPageListener('keydown');
    const event = keydown(inner);
    expect(page).not.toHaveBeenCalled();
    expect(event.defaultPrevented).toBe(false);
  });

  it('宿主外的 keydown 不受影響', () => {
    uninstall = installKeyGuard(() => host);
    const page = addPageListener('keydown');
    keydown(outside);
    expect(page).toHaveBeenCalledTimes(1);
  });

  it('keyup、keypress、focusin 也一併攔下', () => {
    uninstall = installKeyGuard(() => host);
    const spies = ['keyup', 'keypress', 'focusin'].map((type) => {
      const spy = addPageListener(type);
      const EventCtor = type === 'focusin' ? FocusEvent : KeyboardEvent;
      inner.dispatchEvent(new EventCtor(type, { bubbles: true, composed: true }));
      return spy;
    });
    for (const spy of spies) expect(spy).not.toHaveBeenCalled();
  });

  it('被攔下的 keydown 先交給 onGuardedKey（例如 Esc 關閉）', () => {
    const onGuardedKey = vi.fn();
    uninstall = installKeyGuard(() => host, { onGuardedKey });
    keydown(inner, 'Escape');
    keydown(outside, 'Escape');
    expect(onGuardedKey).toHaveBeenCalledTimes(1);
    expect(onGuardedKey.mock.calls[0]?.[0]).toMatchObject({ key: 'Escape' });
  });

  it('getHost 回傳 null 時不攔', () => {
    uninstall = installKeyGuard(() => null);
    const page = addPageListener('keydown');
    keydown(inner);
    expect(page).toHaveBeenCalledTimes(1);
  });

  it('解除後不再攔', () => {
    installKeyGuard(() => host)();
    const page = addPageListener('keydown');
    keydown(inner);
    expect(page).toHaveBeenCalledTimes(1);
  });
});
