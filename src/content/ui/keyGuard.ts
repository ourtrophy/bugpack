// 鍵盤隔離：在 window capture 階段攔下「事件路徑含宿主（<bugpack-root>）」的鍵盤／焦點事件，
// 讓網頁自己的快捷鍵（GitHub 的 /、YouTube 的 k…）收不到抽屜裡的打字。
// 只 stopImmediatePropagation，不 preventDefault：輸入框打字、Tab、Enter 等預設行為照常。
//
// 注意：window capture 是事件路徑的第一站，停止傳遞後抽屜內部（Shadow DOM）的 keydown 監聽也收不到。
// 抽屜需要的按鍵（例如 Esc 關閉）請透過 options.onGuardedKey 轉交。

const GUARDED_EVENTS = ['keydown', 'keyup', 'keypress', 'focusin'] as const;

export interface KeyGuardOptions {
  /** 被攔下的 keydown 會先交給這裡（例如 Esc 關閉抽屜），再停止傳遞 */
  onGuardedKey?: (event: KeyboardEvent) => void;
}

/** 安裝鍵盤隔離；回傳解除函式 */
export function installKeyGuard(
  getHost: () => Element | null | undefined,
  options: KeyGuardOptions = {},
): () => void {
  const listener = (event: Event) => {
    const host = getHost();
    if (!host) return;
    if (!event.composedPath().includes(host)) return;
    if (event.type === 'keydown' && options.onGuardedKey) {
      try {
        options.onGuardedKey(event as KeyboardEvent);
      } catch {
        // 轉交的處理出錯也要照樣隔離
      }
    }
    event.stopImmediatePropagation();
  };
  for (const type of GUARDED_EVENTS) {
    window.addEventListener(type, listener, { capture: true });
  }
  return () => {
    for (const type of GUARDED_EVENTS) {
      window.removeEventListener(type, listener, { capture: true });
    }
  };
}
