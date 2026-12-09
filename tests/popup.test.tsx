// Popup 元件（T012）：各狀態的按鈕與送出的指令、快捷鍵 kbd、讀取／儲存失敗、D 的就地確認、E 原地轉狀態
import { render } from 'preact';
import { act } from 'preact/test-utils';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { installI18nShim } from '../src/dev/i18nShim.ts';
import { loadSnapshot, Popup, type PopupDeps } from '../src/popup/Popup.tsx';
import type { PendingLike } from '../src/popup/state.ts';
import type { ShortcutMap } from '../src/shared/shortcuts.ts';
import { DEFAULT_SETTINGS, type UserSettings } from '../src/types/index.ts';

const TAB = 7;
const NOW = 1_800_000_000_000;
const SHORTCUTS: ShortcutMap = {
  'capture-dashcam': 'Ctrl+Shift+Y',
  'toggle-manual-rec': 'Ctrl+Shift+E',
};

let container: HTMLElement;
let restoreI18n: () => void;

const settingsWith = (patch: Partial<UserSettings> = {}): UserSettings => ({
  ...structuredClone(DEFAULT_SETTINGS),
  ...patch,
});

/** 預設：localhost 分頁、Dashcam 記錄中（狀態 A） */
function makeDeps(patch: Partial<PopupDeps> = {}) {
  const deps = {
    now: vi.fn(() => Date.now()),
    pendingTtlMs: 30 * 60_000,
    getTab: vi.fn(async () => ({ id: TAB, url: 'http://localhost:3000/cart' })),
    getSettings: vi.fn(async () => settingsWith()),
    updateSettings: vi.fn(async (next: Partial<UserSettings>) => settingsWith(next)),
    hasPermission: vi.fn(async () => true),
    ping: vi.fn<PopupDeps['ping']>(async () => ({ dashcam: true, bufferedSec: 42 })),
    getRec: vi.fn<PopupDeps['getRec']>(async () => undefined),
    listPending: vi.fn(async (): Promise<PendingLike[]> => []),
    loadShortcuts: vi.fn(async (): Promise<ShortcutMap> => SHORTCUTS),
    sendCommand: vi.fn<PopupDeps['sendCommand']>(async () => {}),
    openOptions: vi.fn<() => void>(),
    openOptionsForDomain: vi.fn<(domain: string) => void>(),
    openExtensionDetails: vi.fn<() => void>(),
    close: vi.fn<() => void>(),
  } satisfies PopupDeps;
  // 覆寫的項目在各測試裡也都給 vi.fn（要斷言呼叫時），型別沿用預設那份的 mock 型別
  return { ...deps, ...(patch as Partial<typeof deps>) };
}

/** 讓排隊中的 promise 與重繪跑完 */
async function flush(): Promise<void> {
  await act(async () => {
    await vi.advanceTimersByTimeAsync(0);
  });
}

async function mount(deps: PopupDeps): Promise<void> {
  await act(async () => {
    render(<Popup deps={deps} />, container);
  });
  await flush();
}

const byId = <T extends HTMLElement = HTMLElement>(testId: string): T | null =>
  container.querySelector<T>(`[data-testid="${testId}"]`);
const all = (testId: string): HTMLElement[] => [
  ...container.querySelectorAll<HTMLElement>(`[data-testid="${testId}"]`),
];
const stateOf = (): string | undefined => byId('popup-root')?.dataset.state;
const textOf = (testId: string): string => byId(testId)?.textContent ?? '';

async function click(testId: string): Promise<void> {
  const element = byId(testId);
  if (!element) throw new Error(`找不到 ${testId}`);
  await act(async () => {
    element.click();
  });
  await flush();
}

const disabledLocalhost = (): UserSettings =>
  settingsWith({
    dashcamDomains: DEFAULT_SETTINGS.dashcamDomains.map((domain) => ({
      ...domain,
      enabled: domain.pattern === '*://localhost/*' ? false : domain.enabled,
    })),
  });

const navPack = (): PendingLike => ({
  packId: 'p1',
  tabId: TAB,
  kind: 'navigation',
  createdAt: NOW - 5_000,
  meta: { startedAt: NOW - 70_000, endedAt: NOW - 5_000 },
});

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(NOW);
  restoreI18n = installI18nShim('en');
  container = document.createElement('div');
  document.body.appendChild(container);
  document.body.classList.remove('bp-ready');
});

afterEach(() => {
  act(() => {
    render(null, container);
  });
  container.remove();
  restoreI18n();
  vi.useRealTimers();
});

describe('載入', () => {
  it('查詢還沒回來：只有頂部列（BugPack＋設定），沒有狀態也沒有按鈕', async () => {
    const deps = makeDeps({ getSettings: () => new Promise<UserSettings>(() => {}) });
    await mount(deps);
    expect(stateOf()).toBe('loading');
    expect(container.querySelector('h1')?.textContent).toBe('BugPack');
    expect(textOf('popup-settings')).toBe('Settings');
    expect(byId('popup-status-title')).toBeNull();
    expect(byId('popup-primary')).toBeNull();
    expect(document.body.classList.contains('bp-ready')).toBe(false);
  });

  it('狀態畫出來後 body 加上 bp-ready（拿掉載入中預留的高度）', async () => {
    await mount(makeDeps());
    expect(stateOf()).toBe('A');
    expect(document.body.classList.contains('bp-ready')).toBe(true);
  });

  it('各項查詢是並行發出的（不是一個等一個）', async () => {
    const deps = makeDeps({ getSettings: () => new Promise<UserSettings>(() => {}) });
    await mount(deps);
    expect(deps.ping).toHaveBeenCalledWith(TAB);
    expect(deps.getRec).toHaveBeenCalledWith(TAB);
    expect(deps.listPending).toHaveBeenCalledTimes(1);
    expect(deps.loadShortcuts).toHaveBeenCalledTimes(1);
  });

  it('只檢查「符合這個分頁且啟用」的網域的權限', async () => {
    const deps = makeDeps();
    await mount(deps);
    expect(deps.hasPermission.mock.calls).toEqual([['*://localhost/*']]);
  });
});

describe('讀取失敗不白屏（T012 派工前補充第 2 點）', () => {
  it('getSettings 失敗 → 顯示一行錯誤，頂部列與「設定」仍在，沒有動作按鈕', async () => {
    await mount(makeDeps({ getSettings: vi.fn(async () => Promise.reject(new Error('boom'))) }));
    expect(stateOf()).toBe('error');
    expect(byId('popup-error')?.getAttribute('role')).toBe('alert');
    expect(textOf('popup-error')).toBe(
      "Couldn't read BugPack's status. Close this popup and open it again.",
    );
    expect(textOf('popup-settings')).toBe('Settings');
    expect(byId('popup-primary')).toBeNull();
    expect(document.body.classList.contains('bp-ready')).toBe(true);
  });

  it('找不到分頁、或 getTab 丟錯 → 同一行錯誤', async () => {
    await mount(makeDeps({ getTab: vi.fn(async () => undefined) }));
    expect(stateOf()).toBe('error');
    act(() => {
      render(null, container);
    });
    await mount(makeDeps({ getTab: vi.fn(async () => Promise.reject(new Error('nope'))) }));
    expect(stateOf()).toBe('error');
  });

  it('錯誤訊息有繁中', async () => {
    restoreI18n();
    restoreI18n = installI18nShim('zh_TW');
    await mount(makeDeps({ getSettings: vi.fn(async () => Promise.reject(new Error('boom'))) }));
    expect(textOf('popup-error')).toBe('讀不到 BugPack 目前的狀態，請關掉這個視窗再開一次。');
  });

  it('次要查詢失敗（ping、rec、pending、快捷鍵、權限）各自當作「沒有」，照樣顯示狀態', async () => {
    const fail = async () => Promise.reject(new Error('x'));
    await mount(
      makeDeps({
        ping: vi.fn(fail),
        getRec: vi.fn(fail),
        listPending: vi.fn(fail),
        loadShortcuts: vi.fn(fail),
      }),
    );
    // 白名單網域、ping 沒回 → B；快捷鍵讀不到 → 不畫 kbd
    expect(stateOf()).toBe('B');
    expect(all('popup-kbd')).toHaveLength(0);

    act(() => {
      render(null, container);
    });
    await mount(makeDeps({ hasPermission: vi.fn(fail) }));
    expect(stateOf()).toBe('C');
  });
});

describe('狀態 A', () => {
  it('標題、host · 已保留秒數、主按鈕擷取、次要開始手動錄製，各帶實際快捷鍵', async () => {
    await mount(makeDeps());
    expect(textOf('popup-status-title')).toBe('Dashcam recording');
    expect(textOf('popup-host')).toBe('localhost:3000');
    expect(byId('popup-host')?.getAttribute('title')).toBe('localhost:3000');
    expect(textOf('popup-buffered')).toBe('42s buffered');
    // T028 #7：已保留未滿 60 秒（42 秒）時主按鈕改用 popupCaptureBuffered
    expect(byId('popup-primary')?.textContent).toBe('Capture buffered activityCtrl+Shift+Y');
    expect(byId('popup-secondary')?.textContent).toBe('Start manual recordingCtrl+Shift+E');
    expect(all('popup-primary')).toHaveLength(1);
  });

  it('滿 60 秒顯示「Last 60s」；59 秒還是顯示秒數', async () => {
    await mount(makeDeps({ ping: vi.fn(async () => ({ dashcam: true, bufferedSec: 60 })) }));
    expect(textOf('popup-buffered')).toBe('Last 60s');
    act(() => {
      render(null, container);
    });
    await mount(makeDeps({ ping: vi.fn(async () => ({ dashcam: true, bufferedSec: 59 })) }));
    expect(textOf('popup-buffered')).toBe('59s buffered');
  });

  it('開著的時候秒數每秒往上加，到 60 停住', async () => {
    await mount(makeDeps({ ping: vi.fn(async () => ({ dashcam: true, bufferedSec: 57 })) }));
    await act(async () => {
      await vi.advanceTimersByTimeAsync(2_000);
    });
    expect(textOf('popup-buffered')).toBe('59s buffered');
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1_000);
    });
    expect(textOf('popup-buffered')).toBe('Last 60s');
    await act(async () => {
      await vi.advanceTimersByTimeAsync(30_000);
    });
    expect(textOf('popup-buffered')).toBe('Last 60s');
  });

  it('主按鈕 → 先送 capture 指令，送完才關閉', async () => {
    let ack: () => void = () => {};
    const deps = makeDeps({
      sendCommand: vi.fn(() => new Promise<void>((resolve) => (ack = resolve))),
    });
    await mount(deps);
    await click('popup-primary');
    expect(deps.sendCommand.mock.calls).toEqual([['capture', TAB]]);
    expect(deps.close).not.toHaveBeenCalled();
    // 等待期間按鈕停用：連點不會重送
    expect(byId<HTMLButtonElement>('popup-primary')?.disabled).toBe(true);
    await click('popup-secondary');
    expect(deps.sendCommand).toHaveBeenCalledTimes(1);

    ack();
    await flush();
    expect(deps.close).toHaveBeenCalledTimes(1);
  });

  it('次要按鈕 → toggleManual；指令送不出去（SW 沒回）也照樣關閉', async () => {
    const deps = makeDeps({ sendCommand: vi.fn(async () => Promise.reject(new Error('x'))) });
    await mount(deps);
    await click('popup-secondary');
    expect(deps.sendCommand.mock.calls).toEqual([['toggleManual', TAB]]);
    expect(deps.close).toHaveBeenCalledTimes(1);
  });

  it('繁中字串', async () => {
    restoreI18n();
    restoreI18n = installI18nShim('zh_TW');
    await mount(makeDeps());
    expect(textOf('popup-status-title')).toBe('Dashcam 記錄中');
    expect(textOf('popup-buffered')).toBe('已保留 42 秒');
    expect(textOf('popup-settings')).toBe('設定');
    // T028 #7：42 秒未滿 60 秒 → popupCaptureBuffered
    expect(byId('popup-primary')?.textContent).toBe('擷取目前已保留的內容Ctrl+Shift+Y');
  });
});

describe('快捷鍵 kbd：顯示 chrome.commands.getAll() 的實際按鍵，沒綁就不顯示', () => {
  it('兩個都沒綁（空字串）→ 完全沒有 kbd 元素，文字置中', async () => {
    await mount(
      makeDeps({
        loadShortcuts: vi.fn(async () => ({ 'capture-dashcam': '', 'toggle-manual-rec': '' })),
      }),
    );
    expect(all('popup-kbd')).toHaveLength(0);
    // T028 #7：預設 42 秒未滿 60 秒 → popupCaptureBuffered
    expect(byId('popup-primary')?.textContent).toBe('Capture buffered activity');
    expect(byId('popup-primary')?.className).toContain('justify-center');
    expect(byId('popup-primary')?.className).not.toContain('justify-between');
  });

  it('只綁一個 → 只有那顆按鈕有 kbd；使用者改過的按鍵照實顯示', async () => {
    await mount(
      makeDeps({
        loadShortcuts: vi.fn(async () => ({
          'capture-dashcam': '',
          'toggle-manual-rec': 'Alt+Shift+R',
        })),
      }),
    );
    expect(all('popup-kbd').map((kbd) => kbd.textContent)).toEqual(['Alt+Shift+R']);
    expect(byId('popup-secondary')?.className).toContain('justify-between');
  });

  it('讀不到（null）→ 不顯示', async () => {
    await mount(makeDeps({ loadShortcuts: vi.fn(async () => null) }));
    expect(all('popup-kbd')).toHaveLength(0);
  });

  it('整串按鍵放在同一顆 kbd（不拆成多顆鍵帽）', async () => {
    await mount(makeDeps());
    expect(all('popup-kbd').map((kbd) => kbd.textContent)).toEqual([
      'Ctrl+Shift+Y',
      'Ctrl+Shift+E',
    ]);
  });
});

describe('狀態 B', () => {
  it('主按鈕「重新整理並開始記錄」沒有快捷鍵、置中；次要帶手動錄製的按鍵', async () => {
    const deps = makeDeps({ ping: vi.fn(async () => undefined) });
    await mount(deps);
    expect(stateOf()).toBe('B');
    expect(textOf('popup-status-title')).toBe('Not recording this tab yet');
    expect(byId('popup-primary')?.textContent).toBe('Reload and start recording');
    expect(byId('popup-secondary')?.textContent).toBe('Use manual recordingCtrl+Shift+E');

    await click('popup-primary');
    expect(deps.sendCommand.mock.calls).toEqual([['reloadAndRecord', TAB]]);
    expect(deps.close).toHaveBeenCalledTimes(1);
  });
});

describe('狀態 C', () => {
  const cDeps = (url = 'https://staging.example.com:8443/a') =>
    makeDeps({
      getTab: vi.fn(async () => ({ id: TAB, url })),
      ping: vi.fn(async () => undefined),
    });

  it('主按鈕開始手動錄製；不查不相干網域的權限', async () => {
    const deps = cDeps();
    await mount(deps);
    expect(stateOf()).toBe('C');
    expect(textOf('popup-status-title')).toBe('Dashcam is off on this site');
    expect(byId('popup-primary')?.textContent).toBe('Start manual recordingCtrl+Shift+E');
    expect(byId('popup-secondary')).toBeNull();
    expect(deps.hasPermission).not.toHaveBeenCalled();

    await click('popup-primary');
    expect(deps.sendCommand.mock.calls).toEqual([['toggleManual', TAB]]);
  });

  it('連結「Enable Dashcam on <host>」：host 單獨一個可截斷的元素；點了開設定頁預填並關閉', async () => {
    const deps = cDeps();
    await mount(deps);
    expect(textOf('popup-footer-link')).toBe('Enable Dashcam on staging.example.com');
    expect(textOf('popup-link-host')).toBe('staging.example.com');
    expect(byId('popup-link-host')?.getAttribute('title')).toBe('staging.example.com');

    await click('popup-footer-link');
    expect(deps.openOptionsForDomain.mock.calls).toEqual([['staging.example.com']]);
    expect(deps.close).toHaveBeenCalledTimes(1);
    expect(deps.sendCommand).not.toHaveBeenCalled();
  });

  it('http 網站：帶給設定頁的網域含 http://', async () => {
    const deps = cDeps('http://app.test:8080/shop');
    await mount(deps);
    await click('popup-footer-link');
    expect(deps.openOptionsForDomain.mock.calls).toEqual([['http://app.test']]);
  });
});

describe('狀態 D', () => {
  const dDeps = (patch: Partial<PopupDeps> = {}) =>
    makeDeps({
      getTab: vi.fn(async () => ({ id: TAB, url: 'http://app.test/shop' })),
      ping: vi.fn(async () => ({ dashcam: false })),
      getRec: vi.fn<PopupDeps['getRec']>(async () => ({
        startedAt: NOW - 83_000,
        eventCount: 37,
      })),
      ...patch,
    });

  it('錄製中 mm:ss · N 個事件、host；主按鈕停止並打包', async () => {
    const deps = dDeps();
    await mount(deps);
    expect(stateOf()).toBe('D');
    expect(textOf('popup-status-title')).toBe('Recording01:23·37 events');
    expect(textOf('popup-host')).toBe('app.test');
    expect(byId('popup-primary')?.textContent).toBe('Stop & packCtrl+Shift+E');
    // 每秒跳的計時不放 aria-live（螢幕報讀器不會每秒插播）
    expect(container.querySelector('[aria-live]')).toBeNull();

    await click('popup-primary');
    expect(deps.sendCommand.mock.calls).toEqual([['toggleManual', TAB]]);
    expect(deps.close).toHaveBeenCalledTimes(1);
  });

  it('1 個事件用單數字串', async () => {
    await mount(dDeps({ getRec: vi.fn(async () => ({ startedAt: NOW - 1_000, eventCount: 1 })) }));
    expect(textOf('popup-event-count')).toBe('1 event');
  });

  it('每秒更新計時與事件數', async () => {
    let count = 37;
    const deps = dDeps({
      getRec: vi.fn(async () => ({ startedAt: NOW - 83_000, eventCount: count })),
    });
    await mount(deps);
    count = 40;
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1_000);
    });
    expect(textOf('popup-clock')).toBe('01:24');
    expect(textOf('popup-event-count')).toBe('40 events');
  });

  it('錄製在別處結束（rec 不見了）→ 重新判斷狀態', async () => {
    let recording = true;
    const deps = dDeps({
      getRec: vi.fn(async () =>
        recording ? { startedAt: NOW - 83_000, eventCount: 37 } : undefined,
      ),
    });
    await mount(deps);
    expect(stateOf()).toBe('D');
    recording = false;
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1_000);
    });
    await flush();
    expect(stateOf()).toBe('C');
  });

  it('「放棄這次錄製」不會立刻放棄：就地展開確認列，焦點在「繼續錄」', async () => {
    const deps = dDeps();
    await mount(deps);
    expect(byId('popup-discard-confirm')).toBeNull();
    await click('popup-footer-link');

    expect(deps.sendCommand).not.toHaveBeenCalled();
    expect(byId('popup-discard-confirm-row')?.textContent).toContain(
      'Discard this recording? Recorded events will be lost.',
    );
    expect(textOf('popup-discard-confirm')).toBe('Discard');
    expect(textOf('popup-discard-cancel')).toBe('Keep recording');
    expect(document.activeElement).toBe(byId('popup-discard-cancel'));
    // 上方的狀態與主按鈕還在
    expect(byId('popup-primary')?.textContent).toContain('Stop & pack');
  });

  it('確認列按「繼續錄」→ 收起、焦點回到連結，沒有送任何指令', async () => {
    const deps = dDeps();
    await mount(deps);
    await click('popup-footer-link');
    await click('popup-discard-cancel');
    expect(byId('popup-discard-confirm-row')).toBeNull();
    expect(document.activeElement).toBe(byId('popup-footer-link'));
    expect(deps.sendCommand).not.toHaveBeenCalled();
    expect(deps.close).not.toHaveBeenCalled();
  });

  it('確認列按 Esc → 收起（事件不再往外傳），沒有送指令', async () => {
    const deps = dDeps();
    await mount(deps);
    await click('popup-footer-link');
    const event = new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true });
    const outer = vi.fn();
    container.addEventListener('keydown', outer);
    await act(async () => {
      byId('popup-discard-cancel')?.dispatchEvent(event);
    });
    await flush();
    expect(byId('popup-discard-confirm-row')).toBeNull();
    expect(event.defaultPrevented).toBe(true);
    expect(outer).not.toHaveBeenCalled();
    expect(deps.sendCommand).not.toHaveBeenCalled();
  });

  it('確認列按「確定放棄」→ 送 discardManual 後關閉', async () => {
    const deps = dDeps();
    await mount(deps);
    await click('popup-footer-link');
    await click('popup-discard-confirm');
    expect(deps.sendCommand.mock.calls).toEqual([['discardManual', TAB]]);
    expect(deps.close).toHaveBeenCalledTimes(1);
  });
});

describe('狀態 E', () => {
  it('說明與主按鈕；「重新啟用」寫入設定後不關閉，原地轉成 B', async () => {
    let stored = disabledLocalhost();
    const deps = makeDeps({
      ping: vi.fn(async () => undefined),
      getSettings: vi.fn(async () => stored),
      updateSettings: vi.fn(async (patch: Partial<UserSettings>) => {
        stored = { ...stored, ...patch };
        return stored;
      }),
    });
    await mount(deps);
    expect(stateOf()).toBe('E');
    expect(textOf('popup-status-title')).toBe('Dashcam is disabled here');
    expect(byId('popup-primary')?.textContent).toBe('Start manual recordingCtrl+Shift+E');
    expect(textOf('popup-footer-link')).toBe('Re-enable Dashcam');

    await click('popup-footer-link');
    expect(deps.updateSettings).toHaveBeenCalledTimes(1);
    const patch = deps.updateSettings.mock.calls[0]?.[0];
    expect(patch?.dashcamDomains).toEqual(DEFAULT_SETTINGS.dashcamDomains);
    expect(Object.keys(patch ?? {})).toEqual(['dashcamDomains']);
    expect(stateOf()).toBe('B');
    expect(byId('popup-primary')?.textContent).toBe('Reload and start recording');
    expect(deps.close).not.toHaveBeenCalled();
    expect(deps.sendCommand).not.toHaveBeenCalled();
  });

  it('updateSettings 失敗 → 留在 E 並顯示錯誤，可以再按一次', async () => {
    const deps = makeDeps({
      ping: vi.fn(async () => undefined),
      getSettings: vi.fn(async () => disabledLocalhost()),
      updateSettings: vi.fn(async () => Promise.reject(new Error('quota'))),
    });
    await mount(deps);
    expect(byId('popup-reenable-error')).toBeNull();
    await click('popup-footer-link');

    expect(stateOf()).toBe('E');
    expect(byId('popup-reenable-error')?.getAttribute('role')).toBe('alert');
    expect(textOf('popup-reenable-error')).toBe("Couldn't save the setting. Try again.");
    expect(byId<HTMLButtonElement>('popup-footer-link')?.disabled).toBe(false);
    expect(deps.close).not.toHaveBeenCalled();

    await click('popup-footer-link');
    expect(deps.updateSettings).toHaveBeenCalledTimes(2);
  });

  it('儲存失敗的訊息有繁中', async () => {
    restoreI18n();
    restoreI18n = installI18nShim('zh_TW');
    const deps = makeDeps({
      ping: vi.fn(async () => undefined),
      getSettings: vi.fn(async () => disabledLocalhost()),
      updateSettings: vi.fn(async () => Promise.reject(new Error('quota'))),
    });
    await mount(deps);
    await click('popup-footer-link');
    expect(textOf('popup-reenable-error')).toBe('設定存不進去，請再試一次。');
  });
});

describe('狀態 F', () => {
  it('chrome://：只有說明，沒有主按鈕、次要按鈕與底部列', async () => {
    await mount(
      makeDeps({
        getTab: vi.fn(async () => ({ id: TAB, url: 'chrome://extensions/' })),
        ping: vi.fn(async () => undefined),
      }),
    );
    expect(stateOf()).toBe('F');
    expect(textOf('popup-status-title')).toBe("Can't record on this page");
    expect(container.textContent).toContain(
      'Chrome blocks extensions from reading chrome:// pages, the Chrome Web Store, and the built-in PDF viewer.',
    );
    expect(container.querySelector('code')?.textContent).toBe('chrome://');
    expect(byId('popup-primary')).toBeNull();
    expect(byId('popup-secondary')).toBeNull();
    expect(container.querySelector('footer')).toBeNull();
    expect(byId('popup-file-help')).toBeNull();
  });

  it('file://：另附「允許存取檔案網址」說明；連結開擴充功能詳情頁並關閉', async () => {
    const deps = makeDeps({
      getTab: vi.fn(async () => ({ id: TAB, url: 'file:///C:/work/index.html' })),
      ping: vi.fn(async () => undefined),
    });
    await mount(deps);
    expect(stateOf()).toBe('F');
    expect(container.textContent).toContain(
      'Chrome blocks extensions from reading local files (file://) by default.',
    );
    expect(textOf('popup-file-help')).toBe(
      'To record local files, open chrome://extensions and turn on “Allow access to file URLs”.',
    );
    expect(byId('popup-primary')).toBeNull();

    await click('popup-extensions-link');
    expect(deps.openExtensionDetails).toHaveBeenCalledTimes(1);
    expect(deps.close).toHaveBeenCalledTimes(1);
  });

  it('file:// 的說明有繁中', async () => {
    restoreI18n();
    restoreI18n = installI18nShim('zh_TW');
    await mount(
      makeDeps({
        getTab: vi.fn(async () => ({ id: TAB, url: 'file:///C:/work/index.html' })),
        ping: vi.fn(async () => undefined),
      }),
    );
    expect(textOf('popup-file-help')).toBe(
      '要記錄本機檔案，請到 chrome://extensions 開啟「允許存取檔案網址」。',
    );
  });
});

describe('狀態 G', () => {
  const gDeps = (pending: PendingLike[] = [navPack()]) =>
    makeDeps({ listPending: vi.fn(async () => pending) });

  // T028 #8：主按鈕改為顯示手動錄製快捷鍵（D003 第 11 項：沒在錄時按快捷鍵就是開這份打包）
  it('說明帶打包的時間長度；主按鈕顯示手動錄製快捷鍵', async () => {
    await mount(gDeps());
    expect(stateOf()).toBe('G');
    expect(textOf('popup-status-title')).toBe('Recording ended automatically');
    expect(textOf('popup-duration')).toBe('1m 05s');
    expect(container.textContent).toContain(
      'Page navigated or reloaded. Packed the 1m 05s before navigation.',
    );
    expect(byId('popup-primary')?.textContent).toBe('Open packCtrl+Shift+E');
    expect(all('popup-kbd').map((kbd) => kbd.textContent)).toEqual(['Ctrl+Shift+E']);
    expect(byId('popup-primary')?.className).toContain('justify-between');
    // 跳轉打包還沒取回：不顯示「重新開啟」
    expect(byId('popup-reopen-pack')).toBeNull();
  });

  it('不到一分鐘只顯示秒', async () => {
    await mount(gDeps([{ ...navPack(), meta: { startedAt: NOW - 20_000, endedAt: NOW - 5_000 } }]));
    expect(textOf('popup-duration')).toBe('15s');
  });

  it('繁中的時間長度', async () => {
    restoreI18n();
    restoreI18n = installI18nShim('zh_TW');
    await mount(gDeps());
    expect(textOf('popup-duration')).toBe('1 分 05 秒');
  });

  it('主按鈕 → openPending；「丟掉這次打包」→ discardPending', async () => {
    const deps = gDeps();
    await mount(deps);
    await click('popup-primary');
    expect(deps.sendCommand.mock.calls).toEqual([['openPending', TAB]]);
    expect(deps.close).toHaveBeenCalledTimes(1);

    act(() => {
      render(null, container);
    });
    const again = gDeps();
    await mount(again);
    await click('popup-footer-link');
    expect(again.sendCommand.mock.calls).toEqual([['discardPending', TAB]]);
    expect(again.close).toHaveBeenCalledTimes(1);
  });

  it('只有 fallback pending → 不是 G', async () => {
    await mount(gDeps([{ ...navPack(), kind: 'fallback' }]));
    expect(stateOf()).toBe('A');
  });
});

describe('T028：主按鈕文案、重新啟用讀最新設定、D 同步開始時間', () => {
  it('狀態 A 已保留 30 秒 → popupCaptureBuffered；60 秒 → popupCapture', async () => {
    await mount(makeDeps({ ping: vi.fn(async () => ({ dashcam: true, bufferedSec: 30 })) }));
    expect(byId('popup-primary')?.textContent).toBe('Capture buffered activityCtrl+Shift+Y');
    expect(byId<HTMLButtonElement>('popup-primary')?.disabled).toBe(false);
    act(() => {
      render(null, container);
    });
    await mount(makeDeps({ ping: vi.fn(async () => ({ dashcam: true, bufferedSec: 60 })) }));
    expect(byId('popup-primary')?.textContent).toBe('Capture last 60sCtrl+Shift+Y');
  });

  it('狀態 A 0 秒時主按鈕仍可按；開著累積到 60 秒時文案切回 popupCapture', async () => {
    await mount(makeDeps({ ping: vi.fn(async () => ({ dashcam: true, bufferedSec: 58 })) }));
    expect(byId('popup-primary')?.textContent).toBe('Capture buffered activityCtrl+Shift+Y');
    await act(async () => {
      await vi.advanceTimersByTimeAsync(2_000);
    });
    expect(byId('popup-primary')?.textContent).toBe('Capture last 60sCtrl+Shift+Y');
    act(() => {
      render(null, container);
    });
    await mount(makeDeps({ ping: vi.fn(async () => ({ dashcam: true, bufferedSec: 0 })) }));
    expect(byId<HTMLButtonElement>('popup-primary')?.disabled).toBe(false);
  });

  it('重新啟用：用按下當時最新 getSettings() 的結果，只啟用第一筆符合的停用網域', async () => {
    const custom = { pattern: 'http://localhost/*', enabled: false, builtin: false };
    const added = { pattern: 'https://new.example.com/*', enabled: true, builtin: false };
    const opened = disabledLocalhost();
    // Popup 開著時設定頁又加了兩筆：第二次讀到的才是要寫回的基礎
    const latest: UserSettings = {
      ...opened,
      dashcamDomains: [...opened.dashcamDomains, custom, added],
    };
    const getSettings = vi
      .fn<() => Promise<UserSettings>>()
      .mockResolvedValueOnce(opened)
      .mockResolvedValue(latest);
    const deps = makeDeps({ ping: vi.fn(async () => undefined), getSettings });
    await mount(deps);
    expect(stateOf()).toBe('E');
    await click('popup-footer-link');
    expect(getSettings).toHaveBeenCalledTimes(3); // 開啟、按下時、重新判斷
    const patch = deps.updateSettings.mock.calls[0]?.[0];
    expect(patch?.dashcamDomains).toEqual([
      ...DEFAULT_SETTINGS.dashcamDomains,
      custom, // 第二筆符合但停用：維持停用
      added, // 開 Popup 之後才加的：保留
    ]);
  });

  it('狀態 D 輪詢收到新的 startedAt（錄製在別處重新開始）→ 計時重算', async () => {
    let startedAt = NOW - 83_000;
    const deps = makeDeps({
      getTab: vi.fn(async () => ({ id: TAB, url: 'http://app.test/shop' })),
      ping: vi.fn(async () => ({ dashcam: false })),
      getRec: vi.fn(async () => ({ startedAt, eventCount: 3 })),
    });
    await mount(deps);
    expect(textOf('popup-clock')).toBe('01:23');
    startedAt = NOW + 500;
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1_000);
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1_000);
    });
    expect(textOf('popup-clock')).toBe('00:01');
  });
});

describe('T028：重新開啟上一次的打包結果', () => {
  const retrieved = (): PendingLike => ({ ...navPack(), retrieved: true });

  it('狀態 A 有已取回的打包 → 出現連結，按下送 openPending 後關閉', async () => {
    const deps = makeDeps({ listPending: vi.fn(async () => [retrieved()]) });
    await mount(deps);
    expect(stateOf()).toBe('A');
    expect(textOf('popup-reopen-pack')).toBe('Reopen last packed result');
    expect(container.querySelectorAll('button.bg-blue-600')).toHaveLength(1);
    await click('popup-reopen-pack');
    expect(deps.sendCommand.mock.calls).toEqual([['openPending', TAB]]);
    expect(deps.close).toHaveBeenCalledTimes(1);
  });

  it('狀態 B、C、E 也出現；繁中字串', async () => {
    const cases: Array<[string, Partial<PopupDeps>]> = [
      ['B', { ping: vi.fn(async () => undefined) }],
      [
        'C',
        {
          getTab: vi.fn(async () => ({ id: TAB, url: 'https://staging.example.com/a' })),
          ping: vi.fn(async () => undefined),
        },
      ],
      [
        'E',
        { ping: vi.fn(async () => undefined), getSettings: vi.fn(async () => disabledLocalhost()) },
      ],
    ];
    for (const [expected, patch] of cases) {
      await mount(makeDeps({ listPending: vi.fn(async () => [retrieved()]), ...patch }));
      expect(stateOf()).toBe(expected);
      expect(byId('popup-reopen-pack')).not.toBeNull();
      act(() => {
        render(null, container);
      });
    }
    restoreI18n();
    restoreI18n = installI18nShim('zh_TW');
    await mount(makeDeps({ listPending: vi.fn(async () => [retrieved()]) }));
    expect(textOf('popup-reopen-pack')).toBe('重新開啟上一次的打包結果');
  });

  it('沒有已取回的打包、別分頁的、過期的 → 不出現', async () => {
    const cases: PendingLike[][] = [
      [],
      [{ ...retrieved(), tabId: TAB + 1 }],
      [{ ...retrieved(), createdAt: NOW - 30 * 60_000 }],
      [{ ...retrieved(), kind: 'fallback' }],
    ];
    for (const pending of cases) {
      await mount(makeDeps({ listPending: vi.fn(async () => pending) }));
      expect(stateOf()).toBe('A');
      expect(byId('popup-reopen-pack')).toBeNull();
      act(() => {
        render(null, container);
      });
    }
  });

  it('狀態 D（錄製中）與 G（有更新、還沒取回的打包）不出現', async () => {
    await mount(
      makeDeps({
        listPending: vi.fn(async () => [retrieved()]),
        getRec: vi.fn(async () => ({ startedAt: NOW - 1_000, eventCount: 0 })),
      }),
    );
    expect(stateOf()).toBe('D');
    expect(byId('popup-reopen-pack')).toBeNull();
    act(() => {
      render(null, container);
    });
    const newer: PendingLike = { ...navPack(), packId: 'p2', createdAt: NOW - 1_000 };
    await mount(makeDeps({ listPending: vi.fn(async () => [retrieved(), newer]) }));
    expect(stateOf()).toBe('G');
    expect(byId('popup-reopen-pack')).toBeNull();
  });

  it('狀態 F（file、restricted）即使有可重新開啟的打包也不出現（T036）', async () => {
    // [網址, 是否為 file 分支]：用 popup-file-help 確認真的走到兩個不同分支
    const cases: Array<[string, boolean]> = [
      ['file:///C:/work/index.html', true],
      ['chrome://extensions/', false],
    ];
    for (const [url, isFile] of cases) {
      await mount(
        makeDeps({
          listPending: vi.fn(async () => [retrieved()]),
          getTab: vi.fn(async () => ({ id: TAB, url })),
          ping: vi.fn(async () => undefined),
        }),
      );
      expect(stateOf()).toBe('F');
      expect(byId('popup-file-help') !== null).toBe(isFile);
      expect(byId('popup-reopen-pack')).toBeNull();
      act(() => {
        render(null, container);
      });
    }
  });
});

describe('頂部列', () => {
  it('「設定」→ 開設定頁並關閉', async () => {
    const deps = makeDeps();
    await mount(deps);
    await click('popup-settings');
    expect(deps.openOptions).toHaveBeenCalledTimes(1);
    expect(deps.close).toHaveBeenCalledTimes(1);
  });
});

describe('每個畫面最多一顆實心主按鈕', () => {
  it.each([
    ['A', {}],
    ['B', { ping: vi.fn(async () => undefined) }],
    ['G', { listPending: vi.fn(async () => [navPack()]) }],
  ] as Array<[string, Partial<PopupDeps>]>)('狀態 %s', async (expected, patch) => {
    await mount(makeDeps(patch));
    expect(stateOf()).toBe(expected);
    expect(container.querySelectorAll('button.bg-blue-600')).toHaveLength(1);
  });
});

describe('loadSnapshot', () => {
  it('回傳分頁、設定、狀態、快捷鍵與查詢完成時間', async () => {
    const snapshot = await loadSnapshot(makeDeps());
    expect(snapshot.tab).toEqual({ id: TAB, url: 'http://localhost:3000/cart' });
    expect(snapshot.state).toEqual({ kind: 'A', host: 'localhost:3000', bufferedSec: 42 });
    expect(snapshot.shortcuts).toEqual(SHORTCUTS);
    expect(snapshot.loadedAt).toBe(NOW);
  });

  it('設定讀取失敗 → reject（由畫面顯示錯誤）', async () => {
    await expect(
      loadSnapshot(makeDeps({ getSettings: async () => Promise.reject(new Error('boom')) })),
    ).rejects.toThrow('boom');
  });
});
