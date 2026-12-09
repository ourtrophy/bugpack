// MAIN world 入口（→ main-world.js，IIFE 單檔）
// 限制：不得引用 chrome.*、不得 console.log、不留全域名稱（只在 window 上放一個 Symbol.for 標記）
// 首要原則：絕不改變網頁看到的行為；所有安裝步驟各自 try/catch，失敗只少記錄
import { createMainBridge } from '../../shared/bridge.ts';
import { LIMITS, type NavigationEvent } from '../../types/index.ts';
import { installConsolePatch, maskAsNative } from './consolePatch.ts';
import { installFetchPatch, installXhrPatch } from './networkPatch.ts';

// ── 第一件事：保存原生方法（document_start，網頁腳本之後可能覆寫） ──
// （import 的模組本體會先執行，但它們只在載入時抓參照，不碰網頁狀態）
const win = window;
const natives = {
  windowPostMessage: win.postMessage,
  // window 用自己的（瀏覽器裡就是 EventTarget.prototype 的同一個函式）；XHR 用 EventTarget.prototype 的
  addEventListener: win.addEventListener,
  removeEventListener: win.removeEventListener,
  eventTargetAddEventListener: EventTarget.prototype.addEventListener,
  portPostMessage: MessagePort.prototype.postMessage,
  setTimeout: win.setTimeout.bind(win),
  clearTimeout: win.clearTimeout.bind(win),
  dateNow: Date.now,
  defineProperty: Object.defineProperty,
  reflectApply: Reflect.apply,
  console: win.console,
  location: win.location,
  historyProto: typeof History === 'function' ? History.prototype : undefined,
  fetchTarget: win as { fetch?: typeof fetch },
  Xhr: typeof XMLHttpRequest === 'function' ? XMLHttpRequest : undefined,
};

/** 防重複安裝的標記（擴充功能更新、安裝時補注入會再跑一次這支腳本） */
const INSTALL_KEY = Symbol.for('bugpack.main');

function install(): void {
  // 先放標記，避免安裝到一半出錯時下一次又重複 patch
  natives.defineProperty(win, INSTALL_KEY, { value: true, enumerable: false, configurable: false, writable: false });

  const bridge = createMainBridge(natives, win);
  const startedAt = natives.dateNow().toString(36);
  let sequence = 0;
  const context = {
    now: () => natives.dateNow(),
    nextId: () => `m${startedAt}-${(sequence += 1).toString(36)}`,
  };

  try {
    installConsolePatch({
      ...context,
      console: natives.console,
      target: win,
      addEventListener: natives.addEventListener,
      emit: (event) => bridge.send(event),
    });
  } catch {
    // 少記 console，網頁不受影響
  }

  const networkOptions = {
    ...context,
    emit: bridge.send,
    setTimeout: natives.setTimeout as (handler: () => void, ms: number) => unknown,
    clearTimeout: natives.clearTimeout as (id: unknown) => void,
    baseUrl: () => natives.location.href,
    addEventListener: natives.eventTargetAddEventListener,
  };
  try {
    installFetchPatch(natives.fetchTarget, networkOptions);
  } catch {
    // 少記 fetch
  }
  try {
    installXhrPatch(natives.Xhr, networkOptions);
  } catch {
    // 少記 XHR
  }

  // SPA 導航：pushState／replaceState 之後網址有變就送 navigation 事件
  const historyProto = natives.historyProto;
  if (historyProto) {
    for (const name of ['pushState', 'replaceState'] as const) {
      try {
        const original = historyProto[name];
        if (typeof original !== 'function') continue;
        const wrapped = {
          [name](this: History, ...args: unknown[]): void {
            // 讀網址出錯也一定要呼叫原生函式
            let from: string | null = null;
            try {
              from = natives.location.href;
            } catch {
              from = null;
            }
            natives.reflectApply(original, this, args);
            try {
              const to = natives.location.href;
              if (from === null || to === from) return;
              const event: NavigationEvent = {
                id: context.nextId(),
                type: 'navigation',
                timestamp: context.now(),
                from: from.slice(0, LIMITS.urlChars),
                to: to.slice(0, LIMITS.urlChars),
              };
              bridge.send(event);
            } catch {
              // 放棄記錄
            }
          },
        }[name]!;
        historyProto[name] = maskAsNative(wrapped, original) as History[typeof name];
      } catch {
        // 少記導航
      }
    }
  }
}

// 已安裝：舊的 bridge 仍在聽 hello，只等新的 ISOLATED 重握手，不重複 patch
if ((win as unknown as Record<symbol, unknown>)[INSTALL_KEY] !== true) {
  try {
    install();
  } catch {
    // 安裝失敗只代表這頁不記錄
  }
}
