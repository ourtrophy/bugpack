// domRecorder（happy-dom＋fake timers）：敏感欄位遮蔽、輸入合併、自己的 UI、忽略 scroll
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  EDITED_VALUE,
  INPUT_MERGE_MS,
  REDACTED_INPUT,
  startDomRecorder,
} from '../src/content/isolated/domRecorder.ts';
import type { DomRecorder } from '../src/content/isolated/domRecorder.ts';
import type { InputEvent, NavigationEvent, TimelineEvent } from '../src/types/index.ts';

let events: TimelineEvent[];
let recorder: DomRecorder | null;
let ownHost: HTMLElement;

function el<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  attrs: Record<string, string> = {},
  parent: Element = document.body,
): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) node.setAttribute(k, v);
  parent.appendChild(node);
  return node;
}

/** 模擬使用者輸入：改值後送 input 事件 */
function typeInto(field: HTMLInputElement | HTMLTextAreaElement, value: string): void {
  field.value = value;
  field.dispatchEvent(new Event('input', { bubbles: true, composed: true }));
}

/** 確實有產生 input 事件、每筆值都是 REDACTED，而且事件裡找不到明文（避免「沒事件」也算通過） */
function expectRedacted(secret: string): void {
  const inputs = events.filter((e): e is InputEvent => e.type === 'input');
  expect(inputs.length).toBeGreaterThan(0);
  expect(inputs.map((e) => e.value)).toEqual(inputs.map(() => REDACTED_INPUT));
  expect(JSON.stringify(events)).not.toContain(secret);
}

function start(): DomRecorder {
  recorder = startDomRecorder({
    onEvent: (e) => events.push(e),
    isOwnUi: (event) => event.composedPath().includes(ownHost),
  });
  return recorder;
}

beforeEach(() => {
  vi.useFakeTimers();
  events = [];
  recorder = null;
  ownHost = el('div', { id: 'bugpack-host' });
});

afterEach(() => {
  recorder?.stop();
  vi.useRealTimers();
  document.body.replaceChildren();
});

describe('敏感欄位', () => {
  it('type=password 輸入 hunter2 後事件中搜尋不到 hunter2', () => {
    start();
    const pwd = el('input', { type: 'password', name: 'login' });
    for (const partial of ['h', 'hu', 'hunter', 'hunter2']) typeInto(pwd, partial);
    pwd.dispatchEvent(new Event('change', { bubbles: true }));
    vi.advanceTimersByTime(INPUT_MERGE_MS + 10);
    recorder!.stop();

    expect(events.length).toBeGreaterThan(0);
    expect(JSON.stringify(events)).not.toContain('hunter');
    expect((events[0] as InputEvent).value).toBe(REDACTED_INPUT);
  });

  it('name 含敏感字（apiKey）也遮蔽', () => {
    start();
    const f = el('input', { type: 'text', name: 'apiKey' });
    typeInto(f, 'sk-live-abc');
    vi.advanceTimersByTime(INPUT_MERGE_MS);
    expect(JSON.stringify(events)).not.toContain('sk-live');
  });

  it('一般欄位記值，最多 50 字', () => {
    start();
    const f = el('input', { type: 'text', name: 'title' });
    typeInto(f, 'a'.repeat(80));
    vi.advanceTimersByTime(INPUT_MERGE_MS);
    expect(events).toHaveLength(1);
    expect((events[0] as InputEvent).value).toBe('a'.repeat(50));
  });

  it('contenteditable 只記 edited', () => {
    start();
    const div = el('div', { contenteditable: 'true', class: 'editor' });
    const p = el('p', {}, div);
    p.textContent = 'my diary text';
    p.dispatchEvent(new Event('input', { bubbles: true }));
    vi.advanceTimersByTime(INPUT_MERGE_MS);
    expect(events).toHaveLength(1);
    expect((events[0] as InputEvent).value).toBe(EDITED_VALUE);
    expect(JSON.stringify(events)).not.toContain('diary');
  });
});

describe('顯示密碼切換', () => {
  it('password 切成 text 後（name 不敏感）之後的輸入仍遮蔽', () => {
    start();
    const pwd = el('input', { type: 'password', name: 'login' });
    typeInto(pwd, 'abc');
    vi.advanceTimersByTime(INPUT_MERGE_MS);
    // 網頁的「顯示密碼」按鈕把 type 改成 text
    pwd.setAttribute('type', 'text');
    typeInto(pwd, 'hunter2');
    vi.advanceTimersByTime(INPUT_MERGE_MS);
    expect(events).toHaveLength(2);
    expect(JSON.stringify(events)).not.toContain('hunter2');
    expect(events.every((e) => (e as InputEvent).value === REDACTED_INPUT)).toBe(true);
  });

  it('先點進密碼欄、還沒打字就切成 text，之後的輸入仍遮蔽', () => {
    start();
    const pwd = el('input', { type: 'password', name: 'login2' });
    pwd.click();
    pwd.setAttribute('type', 'text');
    typeInto(pwd, 'hunter2');
    vi.advanceTimersByTime(INPUT_MERGE_MS);
    expectRedacted('hunter2');
  });
});

describe('顯示密碼切換：沒有點擊欄位的路徑（退件 2）', () => {
  const LEAK = 'hunter2';

  it('Tab 聚焦（focus，沒點擊）後切 text 再輸入，仍遮蔽', () => {
    start();
    const pwd = el('input', { type: 'password', name: 'login' });
    pwd.focus();
    el('button', { class: 'eye' }).click();
    pwd.setAttribute('type', 'text');
    typeInto(pwd, LEAK);
    vi.advanceTimersByTime(INPUT_MERGE_MS);
    expect(events.some((e) => e.type === 'input')).toBe(true);
    expectRedacted(LEAK);
  });

  it('autofocus：啟動前就已聚焦，啟動後切 text 再輸入，仍遮蔽', () => {
    const pwd = el('input', { type: 'password', name: 'login', autofocus: '' });
    pwd.focus();
    start();
    pwd.setAttribute('type', 'text');
    typeInto(pwd, LEAK);
    vi.advanceTimersByTime(INPUT_MERGE_MS);
    expectRedacted(LEAK);
  });

  it('沒有焦點、只改 type 屬性（同一個 task 內馬上輸入），仍遮蔽', () => {
    start();
    const pwd = el('input', { type: 'password', name: 'login' });
    pwd.setAttribute('type', 'text');
    typeInto(pwd, LEAK);
    vi.advanceTimersByTime(INPUT_MERGE_MS);
    expectRedacted(LEAK);
  });

  it('沒有焦點、改 type 後等 observer 回呼再輸入，仍遮蔽；用 input.type 屬性改也一樣', async () => {
    start();
    const pwd = el('input', { type: 'PASSWORD', name: 'login' });
    pwd.type = 'text';
    await Promise.resolve();
    typeInto(pwd, LEAK);
    vi.advanceTimersByTime(INPUT_MERGE_MS);
    expectRedacted(LEAK);
  });

  it('shadow root 內：Tab 聚焦後切 text（document observer 看不到），仍遮蔽', () => {
    start();
    const host = el('div', { class: 'widget' });
    const shadow = host.attachShadow({ mode: 'open' });
    const pwd = document.createElement('input');
    pwd.setAttribute('type', 'password');
    pwd.setAttribute('name', 'login');
    shadow.appendChild(pwd);
    pwd.focus();
    pwd.setAttribute('type', 'text');
    typeInto(pwd, LEAK);
    vi.advanceTimersByTime(INPUT_MERGE_MS);
    expect(events.some((e) => e.type === 'input')).toBe(true);
    expectRedacted(LEAK);
  });

  it('shadow root 內 autofocus：啟動前已聚焦，啟動後切 text，仍遮蔽', () => {
    const host = el('div', { class: 'widget' });
    const shadow = host.attachShadow({ mode: 'open' });
    const pwd = document.createElement('input');
    pwd.setAttribute('type', 'password');
    pwd.setAttribute('name', 'login');
    shadow.appendChild(pwd);
    pwd.focus();
    start();
    pwd.setAttribute('type', 'text');
    typeInto(pwd, LEAK);
    vi.advanceTimersByTime(INPUT_MERGE_MS);
    expectRedacted(LEAK);
  });

  it('shadow 內從沒聚焦過的密碼欄：先點 shadow 內的眼睛鈕切成 text，再聚焦輸入，仍遮蔽', () => {
    start();
    const host = el('div', { class: 'login-widget' });
    const shadow = host.attachShadow({ mode: 'open' });
    const pwd = document.createElement('input');
    pwd.setAttribute('type', 'password');
    pwd.setAttribute('name', 'login');
    const eye = document.createElement('button');
    // 網頁自己的「顯示密碼」處理器（bubble 階段，晚於錄製器的 capture）
    eye.addEventListener('click', () => pwd.setAttribute('type', 'text'));
    shadow.append(pwd, eye);
    eye.click();
    pwd.focus();
    typeInto(pwd, LEAK);
    vi.advanceTimersByTime(INPUT_MERGE_MS);
    expectRedacted(LEAK);
  });

  it('自家 UI 的 focusin 不處理（不把自家 shadow root 加進監看）', () => {
    const ownShadow = ownHost.attachShadow({ mode: 'open' });
    const ownInput = document.createElement('input');
    ownShadow.appendChild(ownInput);
    start();
    const observeSpy = vi.spyOn(MutationObserver.prototype, 'observe');
    try {
      ownInput.focus();
      expect(observeSpy).not.toHaveBeenCalled();
    } finally {
      observeSpy.mockRestore();
    }
  });

  it('stop() 前還沒送達的 type 變更也會被記住（下一個 recorder 仍遮蔽）', () => {
    const r = start();
    const pwd = el('input', { type: 'password', name: 'login' });
    pwd.setAttribute('type', 'text');
    // 同一個 task 內馬上停止：observer 回呼還沒跑
    r.stop();
    start();
    typeInto(pwd, LEAK);
    vi.advanceTimersByTime(INPUT_MERGE_MS);
    expectRedacted(LEAK);
  });

  it('從 text 切成其他非 password 的 type 不會誤判為敏感', () => {
    start();
    const f = el('input', { type: 'text', name: 'q' });
    f.setAttribute('type', 'search');
    typeInto(f, 'shoes');
    vi.advanceTimersByTime(INPUT_MERGE_MS);
    expect((events[0] as InputEvent).value).toBe('shoes');
  });

  it('stop() 後 focusin 監聽已移除、observer 已 disconnect', () => {
    const addSpy = vi.spyOn(window, 'addEventListener');
    const removeSpy = vi.spyOn(window, 'removeEventListener');
    const disconnectSpy = vi.spyOn(MutationObserver.prototype, 'disconnect');
    try {
      const r = start();
      const added = addSpy.mock.calls.find(([type]) => type === 'focusin');
      expect(added).toBeDefined();
      r.stop();
      const removed = removeSpy.mock.calls.find(([type]) => type === 'focusin');
      expect(removed).toBeDefined();
      expect(removed![1]).toBe(added![1]);
      expect(removed![2]).toEqual(added![2]);
      expect(disconnectSpy).toHaveBeenCalled();
    } finally {
      addSpy.mockRestore();
      removeSpy.mockRestore();
      disconnectSpy.mockRestore();
    }
  });
});

describe('flush()', () => {
  it('立即送出合併中的輸入，但不停止錄製', () => {
    const r = start();
    const f = el('input', { name: 'q' });
    typeInto(f, 'abc');
    expect(events).toHaveLength(0);
    r.flush();
    expect(events).toHaveLength(1);
    expect((events[0] as InputEvent).value).toBe('abc');
    // 計時器到期也不會重送
    vi.advanceTimersByTime(INPUT_MERGE_MS * 2);
    expect(events).toHaveLength(1);
    // 仍在錄製
    typeInto(f, 'abcd');
    el('button').click();
    expect(events.map((e) => e.type)).toEqual(['input', 'input', 'click']);
  });

  it('stop() 的 onEvent 回呼內再呼叫 stop／recordNavigation 不會重入', () => {
    const received: TimelineEvent[] = [];
    let r: DomRecorder | null = null;
    r = startDomRecorder({
      onEvent: (e) => {
        received.push(e);
        // stop() 送出最後一筆時錄製已算停止，回呼內記導航不應生效
        r!.recordNavigation('pushState', '/elsewhere');
        r!.stop();
      },
      isOwnUi: () => false,
    });
    recorder = r;
    typeInto(el('input', { name: 'a' }), 'x');
    r.stop();
    expect(received.map((e) => e.type)).toEqual(['input']);
  });
});

describe('輸入合併', () => {
  it('同一欄位 1 秒內輸入 5 次只產生 1 筆，值為最後一次', () => {
    start();
    const f = el('input', { type: 'text', name: 'q' });
    for (let i = 1; i <= 5; i++) {
      typeInto(f, 'abcde'.slice(0, i));
      vi.advanceTimersByTime(150);
    }
    vi.advanceTimersByTime(INPUT_MERGE_MS);
    expect(events).toHaveLength(1);
    expect((events[0] as InputEvent).value).toBe('abcde');
  });

  it('間隔超過 1 秒的兩次輸入產生 2 筆', () => {
    start();
    const f = el('input', { type: 'text', name: 'q' });
    typeInto(f, 'a');
    vi.advanceTimersByTime(INPUT_MERGE_MS + 100);
    typeInto(f, 'ab');
    vi.advanceTimersByTime(INPUT_MERGE_MS + 100);
    expect(events).toHaveLength(2);
  });

  it('不同欄位各自一筆', () => {
    start();
    typeInto(el('input', { name: 'a' }), 'x');
    typeInto(el('input', { name: 'b' }), 'y');
    vi.advanceTimersByTime(INPUT_MERGE_MS);
    expect(events).toHaveLength(2);
  });

  it('打字後立刻點擊：先送輸入再送點擊', () => {
    start();
    typeInto(el('input', { name: 'q' }), 'x');
    el('button', { class: 'go' }).click();
    expect(events.map((e) => e.type)).toEqual(['input', 'click']);
  });
});

describe('change 不重複記 Input（T020）', () => {
  const fireChange = (field: Element): void => {
    field.dispatchEvent(new Event('change', { bubbles: true }));
  };
  const inputs = (): InputEvent[] => events.filter((e): e is InputEvent => e.type === 'input');

  it('打字後等 1.2 秒再觸發 change → 1 筆 Input', () => {
    start();
    const f = el('input', { type: 'text', name: 'q' });
    typeInto(f, 'hello');
    vi.advanceTimersByTime(1_200);
    fireChange(f);
    vi.advanceTimersByTime(INPUT_MERGE_MS * 2);
    expect(inputs()).toHaveLength(1);
    expect(inputs()[0]!.value).toBe('hello');
  });

  it('打字後 flush() 再 change → 1 筆', () => {
    const r = start();
    const f = el('input', { type: 'text', name: 'q' });
    typeInto(f, 'abc');
    r.flush();
    fireChange(f);
    vi.advanceTimersByTime(INPUT_MERGE_MS * 2);
    r.flush();
    expect(inputs()).toHaveLength(1);
  });

  it('打字 A → 送出 → 再打字 B → 送出 → change → 2 筆', () => {
    const r = start();
    const f = el('input', { type: 'text', name: 'q' });
    typeInto(f, 'A');
    r.flush();
    typeInto(f, 'AB');
    vi.advanceTimersByTime(INPUT_MERGE_MS + 100);
    fireChange(f);
    vi.advanceTimersByTime(INPUT_MERGE_MS * 2);
    expect(inputs().map((e) => e.value)).toEqual(['A', 'AB']);
  });

  it('select 連續 change 兩次 → 2 筆', () => {
    start();
    const s = el('select', { name: 'color' });
    for (const v of ['red', 'blue']) {
      const o = document.createElement('option');
      o.value = v;
      o.textContent = v;
      s.appendChild(o);
    }
    s.value = 'red';
    fireChange(s);
    vi.advanceTimersByTime(INPUT_MERGE_MS + 100);
    s.value = 'blue';
    fireChange(s);
    vi.advanceTimersByTime(INPUT_MERGE_MS + 100);
    expect(inputs().map((e) => e.value)).toEqual(['red', 'blue']);
  });

  it('checkbox change → 每次都記', () => {
    start();
    const c = el('input', { type: 'checkbox', name: 'agree' });
    for (const checked of [true, false, true]) {
      c.checked = checked;
      fireChange(c);
      vi.advanceTimersByTime(INPUT_MERGE_MS + 100);
    }
    expect(inputs().map((e) => e.value)).toEqual(['checked', 'unchecked', 'checked']);
  });
});

describe('點擊與忽略', () => {
  it('一般點擊產生 click 事件（含 selector 與文字）', () => {
    start();
    const btn = el('button', { 'data-testid': 'save' });
    btn.textContent = 'Save';
    btn.click();
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({
      type: 'click',
      selector: '[data-testid="save"]',
      text: 'Save',
    });
  });

  it('isOwnUi 為真的點擊不產生事件', () => {
    start();
    const inner = el('button', {}, ownHost);
    inner.click();
    const ownInput = el('input', { name: 'note' }, ownHost);
    typeInto(ownInput, 'hello');
    vi.advanceTimersByTime(INPUT_MERGE_MS);
    expect(events).toHaveLength(0);
  });

  it('isOwnUi 對 shadow root 內的點擊（composedPath 含宿主）也成立', () => {
    start();
    const shadow = ownHost.attachShadow({ mode: 'open' });
    const btn = document.createElement('button');
    shadow.appendChild(btn);
    btn.click();
    expect(events).toHaveLength(0);
  });

  it('scroll、mousemove、resize、mouseover 不產生事件', () => {
    start();
    window.dispatchEvent(new Event('scroll'));
    document.dispatchEvent(new Event('scroll', { bubbles: true }));
    // 元素自己的捲動（window capture 階段也收得到）
    const list = el('div', { class: 'list' });
    list.dispatchEvent(new Event('scroll'));
    list.dispatchEvent(new WheelEvent('wheel', { bubbles: true }));
    document.body.dispatchEvent(new MouseEvent('mousemove', { bubbles: true }));
    document.body.dispatchEvent(new MouseEvent('mouseover', { bubbles: true }));
    window.dispatchEvent(new Event('resize'));
    vi.advanceTimersByTime(INPUT_MERGE_MS);
    expect(events).toHaveLength(0);
  });

  it('stop() 後不再產生事件，並送出合併中的輸入', () => {
    start();
    typeInto(el('input', { name: 'q' }), 'x');
    recorder!.stop();
    expect(events).toHaveLength(1);
    el('button').click();
    expect(events).toHaveLength(1);
  });
});

describe('導航', () => {
  it('recordNavigation 記 from／to，網址沒變不記', () => {
    const r = start();
    const from = location.href;
    r.recordNavigation('pushState', '/next');
    r.recordNavigation('replaceState', '/next');
    expect(events).toHaveLength(1);
    const nav = events[0] as NavigationEvent;
    expect(nav.from).toBe(from);
    expect(nav.to).toBe(new URL('/next', from).href);
  });

  it('hashchange 與 popstate 產生導航事件', () => {
    start();
    const base = location.href.split('#')[0];
    history.pushState(null, '', `${base}#step2`);
    window.dispatchEvent(new Event('hashchange'));
    history.pushState(null, '', `${base}#step3`);
    window.dispatchEvent(new Event('popstate'));
    expect(events.map((e) => (e as NavigationEvent).to)).toEqual([
      `${base}#step2`,
      `${base}#step3`,
    ]);
  });
});
