// 快捷鍵工具（T012 從 src/welcome/WelcomePage.tsx 抽出）：歡迎頁、設定頁、Popup 共用
// 實際按鍵一律以 chrome.commands.getAll() 為準（architecture 陷阱 18：預設組合可能被 Chrome 靜默略過）

/** 指令名稱（與 manifest.config.ts 的 commands 一致） */
export const CAPTURE_COMMAND = 'capture-dashcam';
export const MANUAL_REC_COMMAND = 'toggle-manual-rec';

/** 修改快捷鍵的頁面（只能用 chrome.tabs.create 開，<a href> 點了沒反應） */
export const SHORTCUTS_URL = 'chrome://extensions/shortcuts';

/** 複製成功的綠色回饋維持時間 */
export const COPIED_MS = 1500;

/** 指令名稱 → 實際按鍵；空字串代表沒指派。null：還在讀取或讀取失敗（不顯示按鍵也不顯示「未設定」） */
export type ShortcutMap = Record<string, string> | null;

/** 讀 chrome.commands.getAll()；失敗回傳 null */
export async function loadShortcuts(): Promise<ShortcutMap> {
  try {
    const commands = await chrome.commands.getAll();
    const map: Record<string, string> = {};
    for (const command of commands) {
      if (command.name) map[command.name] = command.shortcut ?? '';
    }
    return map;
  } catch {
    return null;
  }
}

/**
 * 把按鍵字串拆成鍵帽：'Ctrl+Shift+Y' → ['Ctrl', 'Shift', 'Y']。
 * 不含 '+'（例如 Mac 的 '⇧⌘Y'）整組當一顆；以 '+' 為按鍵本身時（'Ctrl++'）保留 '+'。
 */
export function splitShortcut(shortcut: string): string[] {
  if (!shortcut.includes('+') || shortcut === '+') return [shortcut];
  const keys: string[] = [];
  let rest = shortcut;
  while (rest.length > 0) {
    const index = rest.indexOf('+', 1);
    if (index < 0) {
      keys.push(rest);
      break;
    }
    keys.push(rest.slice(0, index));
    rest = rest.slice(index + 1);
  }
  return keys.filter((key) => key.length > 0);
}
