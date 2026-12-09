// 每分頁的序列化佇列與 ping（T010 從 manualRecording.ts 抽出，T011 的 pendingPack 共用，避免兩個模組互相 import）
// - 同一分頁的操作以 Promise 鏈序列化（連按兩次、同步、停止、跳轉轉存交錯時不互相蓋掉）
// - 鏈隨 SW 回收消失也無妨，狀態都在 storage
import type { PingMessage, PongMessage } from '../types/messages.ts';

const chains = new Map<number, Promise<unknown>>();

/** 排進該分頁的佇列，前一個做完才開始；前一個失敗不影響後面 */
export function enqueueForTab<T>(tabId: number, task: () => Promise<T>): Promise<T> {
  const run = (chains.get(tabId) ?? Promise.resolve()).then(task);
  const tail = run.catch(() => {});
  chains.set(tabId, tail);
  void tail.then(() => {
    // 後面沒有人排隊了就清掉，不讓 Map 一直長
    if (chains.get(tabId) === tail) chains.delete(tabId);
  });
  return run;
}

/** 分頁有沒有已注入、還活著的 ISOLATED；沒有回 undefined */
export async function pingTab(tabId: number): Promise<PongMessage | undefined> {
  const message: PingMessage = { type: 'ping' };
  try {
    const response = (await chrome.tabs.sendMessage(tabId, message)) as PongMessage | undefined;
    return response?.type === 'pong' ? response : undefined;
  } catch {
    return undefined;
  }
}
