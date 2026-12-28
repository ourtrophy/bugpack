// commands 與 badge（假 chrome.tabs／chrome.action，fake timers）
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  clearManualRecording,
  ERROR_FLASH_MS,
  flashError,
  setManualRecording,
  setRecording,
} from '../src/background/badge.ts';
import {
  captureTab,
  getShortcuts,
  handlePopupCommand,
  handlePopupMessage,
  registerCommands,
} from '../src/background/commands.ts';
import type { PopupCommandMessage, PopupCommandName } from '../src/types/messages.ts';

// T010：手動錄製本身在 tests/manualRecording.test.ts 測；這裡只看指令有沒有接到對的函式
const manual = vi.hoisted(() => ({
  toggleManual: vi.fn<(tabId: number) => Promise<void>>(async () => {}),
  // T012：Popup「放棄這次錄製」
  discardManual: vi.fn<(tabId: number) => Promise<void>>(async () => {}),
  // T028：快捷鍵先看分頁是否正在錄製
  isManualRecording: vi.fn<(tabId: number) => Promise<boolean>>(async () => false),
}));
vi.mock('../src/background/manualRecording.ts', () => manual);

// T028：reloadAndRecord 先等動態註冊對帳（whenIdle）
const registry = vi.hoisted(() => ({
  whenIdle: vi.fn<() => Promise<void>>(async () => {}),
}));
vi.mock('../src/background/scriptRegistry.ts', () => registry);

// T011：跳轉打包的取回在 tests/pendingPack.test.ts 測；這裡只看圖示的優先順序
const pending = vi.hoisted(() => ({
  hasUnretrievedNavigation: vi.fn<(tabId: number) => Promise<boolean>>(async () => false),
  openPending: vi.fn<(tabId: number) => Promise<boolean>>(async () => true),
  // T080：取回進行中連按的行為在 tests/pendingPack.test.ts 測
  isOpeningPending: () => false,
  // T012：Popup「丟掉這次打包」
  getNavigationPending: vi.fn<(tabId: number) => Promise<{ packId: string } | undefined>>(
    async () => undefined,
  ),
  discardPending: vi.fn<(packId: string) => Promise<void>>(async () => {}),
}));
vi.mock('../src/background/pendingPack.ts', () => pending);

type Listener = (...args: unknown[]) => void;

function installFakeChrome() {
  const badgeText = new Map<number, string>();
  const badgeColor = new Map<number, string>();
  const commandListeners: Listener[] = [];
  const clickListeners: Listener[] = [];
  const action = {
    setBadgeText: vi.fn(async ({ tabId, text }: { tabId: number; text: string }) => {
      badgeText.set(tabId, text);
    }),
    getBadgeText: vi.fn(async ({ tabId }: { tabId: number }) => badgeText.get(tabId) ?? ''),
    setBadgeBackgroundColor: vi.fn(async ({ tabId, color }: { tabId: number; color: string }) => {
      badgeColor.set(tabId, color);
    }),
    setBadgeTextColor: vi.fn(async () => {}),
    onClicked: { addListener: (listener: Listener) => clickListeners.push(listener) },
  };
  const tabs = {
    sendMessage: vi.fn(async (): Promise<unknown> => ({ ok: true })),
    reload: vi.fn<(tabId: number) => Promise<void>>(async () => {}),
  };
  const commands = {
    onCommand: { addListener: (listener: Listener) => commandListeners.push(listener) },
    getAll: vi.fn(
      async (): Promise<Array<{ name?: string; shortcut?: string }>> => [
        { name: '_execute_action', shortcut: '' },
        { name: 'capture-dashcam', shortcut: 'Ctrl+Shift+Y' },
        { name: 'toggle-manual-rec', shortcut: 'Ctrl+Shift+E' },
      ],
    ),
  };
  const runtime = {
    id: 'bugpack',
    getURL: (path: string) => `chrome-extension://bugpack/${path}`,
  };
  vi.stubGlobal('chrome', { action, tabs, commands, runtime });
  return { badgeText, badgeColor, action, tabs, commands, commandListeners, clickListeners };
}

let fake: ReturnType<typeof installFakeChrome>;

beforeEach(() => {
  manual.toggleManual.mockClear();
  pending.hasUnretrievedNavigation.mockReset();
  pending.hasUnretrievedNavigation.mockResolvedValue(false);
  pending.openPending.mockReset();
  pending.openPending.mockResolvedValue(true);
  manual.discardManual.mockClear();
  manual.isManualRecording.mockReset();
  manual.isManualRecording.mockResolvedValue(false);
  registry.whenIdle.mockReset();
  registry.whenIdle.mockResolvedValue(undefined);
  pending.getNavigationPending.mockReset();
  pending.getNavigationPending.mockResolvedValue(undefined);
  pending.discardPending.mockClear();
  vi.useFakeTimers();
  fake = installFakeChrome();
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe('badge', () => {
  it('setRecording：該分頁顯示綠底「•」', async () => {
    await setRecording(5);
    expect(fake.badgeText.get(5)).toBe('•');
    expect(fake.badgeColor.get(5)).toBe('#16a34a');
  });

  it('flashError：顯示「!」，3 秒後清除', async () => {
    await flashError(5);
    expect(fake.badgeText.get(5)).toBe('!');
    await vi.advanceTimersByTimeAsync(ERROR_FLASH_MS - 1);
    expect(fake.badgeText.get(5)).toBe('!');
    await vi.advanceTimersByTimeAsync(1);
    expect(fake.badgeText.get(5)).toBe('');
  });

  it('flashError：3 秒內徽章已變成綠點（例如重新整理）就不清掉', async () => {
    await flashError(5);
    await setRecording(5);
    await vi.advanceTimersByTimeAsync(ERROR_FLASH_MS);
    expect(fake.badgeText.get(5)).toBe('•');
  });

  it('分頁已關閉（chrome.action 丟錯）時不產生未處理的 rejection', async () => {
    fake.action.setBadgeText.mockRejectedValue(new Error('No tab with id: 5'));
    await expect(flashError(5)).resolves.toBeUndefined();
    await vi.advanceTimersByTimeAsync(ERROR_FLASH_MS);
  });
});

describe('captureTab', () => {
  it('送 {type:"capture"} 給分頁；有回應 ok 就不動徽章', async () => {
    await captureTab(9);
    expect(fake.tabs.sendMessage).toHaveBeenCalledWith(9, { type: 'capture' });
    expect(fake.badgeText.has(9)).toBe(false);
  });

  it('沒有接收者（sendMessage reject）→ 徽章「!」', async () => {
    fake.tabs.sendMessage.mockRejectedValueOnce(
      new Error('Could not establish connection. Receiving end does not exist.'),
    );
    await captureTab(9);
    expect(fake.badgeText.get(9)).toBe('!');
  });

  it('接收端回報失敗或沒有回應 → 徽章「!」', async () => {
    fake.tabs.sendMessage.mockResolvedValueOnce({ ok: false });
    await captureTab(9);
    expect(fake.badgeText.get(9)).toBe('!');

    fake.tabs.sendMessage.mockResolvedValueOnce(undefined);
    await captureTab(10);
    expect(fake.badgeText.get(10)).toBe('!');
  });
});

describe('registerCommands', () => {
  // T012 改：圖示改開 Popup，不再有「圖示點擊 → captureTab」（原期望 [3, 4]，4 來自 onClicked）
  it('capture-dashcam 呼叫 captureTab；toggle-manual-rec 不走 captureTab', async () => {
    registerCommands();
    const [onCommand] = fake.commandListeners;

    onCommand?.('capture-dashcam', { id: 3 });
    onCommand?.('toggle-manual-rec', { id: 6 });
    onCommand?.('capture-dashcam', undefined);
    await vi.advanceTimersByTimeAsync(0);

    expect(fake.tabs.sendMessage.mock.calls.map((call) => (call as unknown[])[0])).toEqual([3]);
  });

  it('不再註冊 action.onClicked（T012：manifest 有 default_popup，點圖示不會觸發）', () => {
    registerCommands();
    expect(fake.commandListeners).toHaveLength(1);
    expect(fake.clickListeners).toHaveLength(0);
  });
});

describe('手動錄製指令與圖示（T010）', () => {
  it('toggle-manual-rec → toggleManual(tab.id)；沒有分頁時不呼叫', async () => {
    registerCommands();
    const [onCommand] = fake.commandListeners;
    onCommand?.('toggle-manual-rec', { id: 6 });
    onCommand?.('toggle-manual-rec', undefined);
    onCommand?.('capture-dashcam', { id: 3 });
    await vi.advanceTimersByTimeAsync(0);
    expect(manual.toggleManual.mock.calls).toEqual([[6]]);
  });

  // T012 刪：原本這裡的 2 個「圖示：…」案例（onClicked → stopManualIfRecording／captureTab）
  // 與下一個 describe「圖示優先順序與徽章一致」的 3 個案例，測的是 T010／T011 的圖示暫時行為；
  // 圖示改開 Popup 後那條路徑已移除，改由下面的 handlePopupCommand 與快捷鍵優先順序案例接手
});

describe('手動錄製快捷鍵遇到待取回的跳轉打包（T012，D003 第 11 項）', () => {
  it('有未取回的 navigation pending → 開打包（openPending），不開始錄製', async () => {
    pending.hasUnretrievedNavigation.mockResolvedValue(true);
    registerCommands();
    const [onCommand] = fake.commandListeners;
    onCommand?.('toggle-manual-rec', { id: 6 });
    await vi.advanceTimersByTimeAsync(0);
    expect(pending.hasUnretrievedNavigation.mock.calls).toEqual([[6]]);
    expect(pending.openPending.mock.calls).toEqual([[6]]);
    // 不建立 rec:（開始錄製只有 toggleManual 一條路）
    expect(manual.toggleManual).not.toHaveBeenCalled();
  });

  it('只有 fallback pending（hasUnretrievedNavigation 為假）→ 照常開始錄製，不開打包', async () => {
    pending.hasUnretrievedNavigation.mockResolvedValue(false);
    registerCommands();
    const [onCommand] = fake.commandListeners;
    onCommand?.('toggle-manual-rec', { id: 6 });
    await vi.advanceTimersByTimeAsync(0);
    expect(manual.toggleManual.mock.calls).toEqual([[6]]);
    expect(pending.openPending).not.toHaveBeenCalled();
  });

  it('有未取回打包但開不成（剛好過期）→ 照常走 toggleManual', async () => {
    pending.hasUnretrievedNavigation.mockResolvedValue(true);
    pending.openPending.mockResolvedValue(false);
    registerCommands();
    const [onCommand] = fake.commandListeners;
    onCommand?.('toggle-manual-rec', { id: 6 });
    await vi.advanceTimersByTimeAsync(0);
    expect(manual.toggleManual.mock.calls).toEqual([[6]]);
  });

  it('T028：分頁正在錄製（有 rec:）又有未取回打包 → 只停止錄製，不開打包', async () => {
    manual.isManualRecording.mockResolvedValue(true);
    pending.hasUnretrievedNavigation.mockResolvedValue(true);
    registerCommands();
    const [onCommand] = fake.commandListeners;
    onCommand?.('toggle-manual-rec', { id: 6 });
    await vi.advanceTimersByTimeAsync(0);
    expect(manual.isManualRecording.mock.calls).toEqual([[6]]);
    expect(manual.toggleManual.mock.calls).toEqual([[6]]);
    expect(pending.openPending).not.toHaveBeenCalled();
  });

  it('擷取快捷鍵不受待取回打包影響', async () => {
    pending.hasUnretrievedNavigation.mockResolvedValue(true);
    registerCommands();
    const [onCommand] = fake.commandListeners;
    onCommand?.('capture-dashcam', { id: 3 });
    await vi.advanceTimersByTimeAsync(0);
    expect(fake.tabs.sendMessage).toHaveBeenCalledWith(3, { type: 'capture' });
    expect(pending.openPending).not.toHaveBeenCalled();
  });
});

describe('handlePopupCommand（T012）', () => {
  /** 每個指令各自呼叫了誰（只列有被呼叫的） */
  const calls = () => ({
    capture: fake.tabs.sendMessage.mock.calls,
    toggleManual: manual.toggleManual.mock.calls,
    discardManual: manual.discardManual.mock.calls,
    openPending: pending.openPending.mock.calls,
    getNavigationPending: pending.getNavigationPending.mock.calls,
    discardPending: pending.discardPending.mock.calls,
    reload: fake.tabs.reload.mock.calls,
  });
  const none = {
    capture: [],
    toggleManual: [],
    discardManual: [],
    openPending: [],
    getNavigationPending: [],
    discardPending: [],
    reload: [],
  };

  it('capture → captureTab（送 capture 給分頁）', async () => {
    await handlePopupCommand({ command: 'capture', tabId: 4 });
    expect(calls()).toEqual({ ...none, capture: [[4, { type: 'capture' }]] });
  });

  it('toggleManual → toggleManual；Popup 的按鈕不看待取回打包（那是狀態 G 的事）', async () => {
    pending.hasUnretrievedNavigation.mockResolvedValue(true);
    await handlePopupCommand({ command: 'toggleManual', tabId: 4 });
    expect(calls()).toEqual({ ...none, toggleManual: [[4]] });
  });

  it('discardManual → discardManual', async () => {
    await handlePopupCommand({ command: 'discardManual', tabId: 4 });
    expect(calls()).toEqual({ ...none, discardManual: [[4]] });
  });

  it('openPending → openPending', async () => {
    await handlePopupCommand({ command: 'openPending', tabId: 4 });
    expect(calls()).toEqual({ ...none, openPending: [[4]] });
  });

  it('discardPending → 找該分頁的 navigation pack 再 discardPending(packId)；沒有就不做事', async () => {
    await handlePopupCommand({ command: 'discardPending', tabId: 4 });
    expect(calls()).toEqual({ ...none, getNavigationPending: [[4]] });

    pending.getNavigationPending.mockResolvedValue({ packId: 'p1' });
    await handlePopupCommand({ command: 'discardPending', tabId: 4 });
    expect(pending.discardPending.mock.calls).toEqual([['p1']]);
  });

  it('T028：reloadAndRecord 在 whenIdle resolve 之前不呼叫 tabs.reload', async () => {
    let release: () => void = () => {};
    registry.whenIdle.mockReturnValue(
      new Promise<void>((resolve) => {
        release = resolve;
      }),
    );
    const done = handlePopupCommand({ command: 'reloadAndRecord', tabId: 4 });
    await vi.advanceTimersByTimeAsync(0);
    expect(registry.whenIdle).toHaveBeenCalledTimes(1);
    expect(fake.tabs.reload).not.toHaveBeenCalled();
    release();
    await done;
    expect(fake.tabs.reload.mock.calls).toEqual([[4]]);
  });

  it('reloadAndRecord → tabs.reload(tabId)', async () => {
    await handlePopupCommand({ command: 'reloadAndRecord', tabId: 4 });
    expect(calls()).toEqual({ ...none, reload: [[4]] });
  });

  it('不認得的指令、原型鏈上的名稱、不合法的分頁 id：都不做事也不丟錯', async () => {
    await handlePopupCommand({ command: 'nope' as PopupCommandName, tabId: 4 });
    await handlePopupCommand({ command: 'toString' as PopupCommandName, tabId: 4 });
    await handlePopupCommand({ command: 'capture', tabId: '4' as unknown as number });
    await handlePopupCommand({ command: 'capture', tabId: 1.5 });
    expect(calls()).toEqual(none);
  });
});

describe('handlePopupMessage（T012）：只收擴充功能頁面', () => {
  const message: PopupCommandMessage = { type: 'popupCommand', command: 'toggleManual', tabId: 4 };

  it('Popup（沒有 sender.tab）：先回 { ok: true }，再執行', async () => {
    const sendResponse = vi.fn();
    expect(handlePopupMessage(message, { id: 'bugpack' }, sendResponse)).toBe(true);
    expect(sendResponse).toHaveBeenCalledWith({ ok: true });
    await vi.advanceTimersByTimeAsync(0);
    expect(manual.toggleManual.mock.calls).toEqual([[4]]);
  });

  it('以分頁開啟的擴充功能頁（E2E 的 ?tabId=）：sender.url 在擴充功能底下 → 照常處理', async () => {
    const sender = {
      id: 'bugpack',
      tab: { id: 9 },
      url: 'chrome-extension://bugpack/src/popup/index.html?tabId=4',
    } as chrome.runtime.MessageSender;
    expect(handlePopupMessage(message, sender, vi.fn())).toBe(true);
    await vi.advanceTimersByTimeAsync(0);
    expect(manual.toggleManual.mock.calls).toEqual([[4]]);
  });

  it('content script（sender.url 是網頁）或別的擴充功能：不回應、不執行', async () => {
    const sendResponse = vi.fn();
    const fromPage = {
      id: 'bugpack',
      tab: { id: 9 },
      url: 'http://app.test/page',
    } as chrome.runtime.MessageSender;
    expect(handlePopupMessage(message, fromPage, sendResponse)).toBe(false);
    expect(handlePopupMessage(message, { id: 'other-extension' }, sendResponse)).toBe(false);
    await vi.advanceTimersByTimeAsync(0);
    expect(sendResponse).not.toHaveBeenCalled();
    expect(manual.toggleManual).not.toHaveBeenCalled();
  });

  it('動作失敗（分頁已關）不產生未處理的 rejection', async () => {
    manual.toggleManual.mockRejectedValueOnce(new Error('No tab with id: 4'));
    expect(handlePopupMessage(message, { id: 'bugpack' }, vi.fn())).toBe(true);
    await vi.advanceTimersByTimeAsync(0);
  });
});

describe('badge：手動錄製（T010）', () => {
  it('setManualRecording：紅底「REC」', async () => {
    await setManualRecording(5);
    expect(fake.badgeText.get(5)).toBe('REC');
    expect(fake.badgeColor.get(5)).toBe('#dc2626');
  });

  it('clearManualRecording：Dashcam 分頁回綠點、其他清空', async () => {
    await setManualRecording(5);
    await clearManualRecording(5, true);
    expect(fake.badgeText.get(5)).toBe('•');
    expect(fake.badgeColor.get(5)).toBe('#16a34a');

    await setManualRecording(6);
    await clearManualRecording(6, false);
    expect(fake.badgeText.get(6)).toBe('');
  });

  it('clearManualRecording：徽章正在閃「!」就不動它', async () => {
    await setManualRecording(5);
    await flashError(5);
    await clearManualRecording(5, true);
    expect(fake.badgeText.get(5)).toBe('!');
  });
});

describe('getShortcuts（T026）', () => {
  it('回傳 toggle-manual-rec 的實際按鍵', async () => {
    await expect(getShortcuts()).resolves.toEqual({ type: 'shortcuts', manualRec: 'Ctrl+Shift+E' });
  });

  it('未指派（shortcut 空字串或沒有 shortcut 欄位）→ 空字串', async () => {
    fake.commands.getAll.mockResolvedValueOnce([
      { name: 'capture-dashcam', shortcut: '' },
      { name: 'toggle-manual-rec', shortcut: '' },
    ]);
    await expect(getShortcuts()).resolves.toEqual({ type: 'shortcuts', manualRec: '' });
    fake.commands.getAll.mockResolvedValueOnce([{ name: 'toggle-manual-rec' }]);
    await expect(getShortcuts()).resolves.toEqual({ type: 'shortcuts', manualRec: '' });
  });

  it('查詢失敗 → manualRec 為 undefined（未知），不丟錯', async () => {
    fake.commands.getAll.mockRejectedValueOnce(new Error('boom'));
    await expect(getShortcuts()).resolves.toEqual({ type: 'shortcuts' });
  });
});
