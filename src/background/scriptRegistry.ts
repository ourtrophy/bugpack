// Dashcam 內容腳本的動態註冊（architecture 第 6 節）
// - reconcile()：依「已啟用且 permissions.contains 為真」的網域對帳；清單空就取消註冊
// - 序列化鎖：模組內 Promise 鏈，同時只有一個工作在跑（SW 被回收鏈會消失，重啟後從頭對帳，所以安全）
// - 安裝時補注入（R9）：對已開著、符合網域的分頁 executeScript 兩支腳本，再送 lateInjection
import { getSettings } from '../services/storage.ts';
import type { DashcamDomain } from '../types/index.ts';
import type { LateInjectionMessage } from '../types/messages.ts';

interface ScriptSpec {
  id: string;
  file: string;
  world: 'MAIN' | 'ISOLATED';
}

/** MAIN 在前：補注入時先裝攔截器，再讓 ISOLATED 握手 */
export const DASHCAM_SCRIPTS: readonly ScriptSpec[] = [
  { id: 'bugpack-main', file: 'main-world.js', world: 'MAIN' },
  { id: 'bugpack-isolated', file: 'isolated-world.js', world: 'ISOLATED' },
];

const SCRIPT_IDS = DASHCAM_SCRIPTS.map((script) => script.id);

/** Dashcam 網域清單：讀使用者設定（沒存過或格式壞掉時 getSettings 回預設值；storage 讀取失敗會往外拋，由呼叫端處理） */
export async function getDashcamDomains(): Promise<DashcamDomain[]> {
  return (await getSettings()).dashcamDomains;
}

// ── 序列化鎖 ──

let chain: Promise<void> = Promise.resolve();

/** 把工作排到鏈尾；前一個工作失敗不影響後面的 */
function enqueue(task: () => Promise<void>): Promise<void> {
  const run = chain.then(task);
  chain = run.catch(() => {});
  return run;
}

/** 目前排隊的工作全部結束時 resolve（E2E 用來等安裝流程跑完） */
export function whenIdle(): Promise<void> {
  return chain;
}

// ── 對帳 ──

/** 已啟用且確實有權限的 match pattern */
async function desiredMatches(): Promise<string[]> {
  const domains = await getDashcamDomains();
  const matches: string[] = [];
  for (const domain of domains) {
    if (!domain.enabled) continue;
    let granted = false;
    try {
      granted = await chrome.permissions.contains({ origins: [domain.pattern] });
    } catch {
      // pattern 不合法：當作沒有權限
      granted = false;
    }
    if (granted) matches.push(domain.pattern);
  }
  return matches;
}

function toRegistration(
  script: ScriptSpec,
  matches: string[],
): chrome.scripting.RegisteredContentScript {
  return {
    id: script.id,
    js: [script.file],
    matches,
    world: script.world,
    runAt: 'document_start',
    allFrames: false,
    persistAcrossSessions: true,
  };
}

function isDuplicateIdError(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error);
  return /duplicate script id/i.test(message);
}

async function recoverFromDuplicate(
  toRegister: chrome.scripting.RegisteredContentScript[],
): Promise<void> {
  const ids = toRegister.map((s) => s.id);
  const registered = await chrome.scripting.getRegisteredContentScripts({ ids });
  const existing = new Set(registered.map((s) => s.id));
  const nowUpdate = toRegister.filter((s) => existing.has(s.id));
  const stillMissing = toRegister.filter((s) => !existing.has(s.id));

  if (nowUpdate.length === 0) {
    // 查詢結果與 Duplicate 錯誤矛盾（查不到卻說重複）：退回整批 update，失敗就交給下一次 reconcile
    await chrome.scripting.updateContentScripts(toRegister);
    return;
  }
  await chrome.scripting.updateContentScripts(nowUpdate);
  if (stillMissing.length > 0) await chrome.scripting.registerContentScripts(stillMissing);
}

async function doReconcile(): Promise<void> {
  const matches = await desiredMatches();
  const registered = await chrome.scripting.getRegisteredContentScripts({ ids: SCRIPT_IDS });
  const registeredIds = new Set(registered.map((script) => script.id));

  if (matches.length === 0) {
    // 清單空：只取消註冊，不可用空陣列呼叫 register／update
    const ids = SCRIPT_IDS.filter((id) => registeredIds.has(id));
    if (ids.length > 0) await chrome.scripting.unregisterContentScripts({ ids });
    return;
  }

  const toUpdate = DASHCAM_SCRIPTS.filter((s) => registeredIds.has(s.id)).map((s) =>
    toRegistration(s, matches),
  );
  const toRegister = DASHCAM_SCRIPTS.filter((s) => !registeredIds.has(s.id)).map((s) =>
    toRegistration(s, matches),
  );

  if (toUpdate.length > 0) await chrome.scripting.updateContentScripts(toUpdate);
  if (toRegister.length > 0) {
    try {
      await chrome.scripting.registerContentScripts(toRegister);
    } catch (error) {
      // 查詢之後才被註冊（例如上一輪 SW 做到一半被回收）：重新查詢，已存在的走 update、仍不存在的走 register
      // 不可整批丟給 update：只有一支 Duplicate 時，另一支會拋 Nonexistent
      if (!isDuplicateIdError(error)) throw error;
      await recoverFromDuplicate(toRegister);
    }
  }
}

/** 對帳動態註冊；同時多次呼叫會排隊依序執行 */
export function reconcile(): Promise<void> {
  return enqueue(doReconcile);
}

// ── 安裝時補注入（R9） ──

/** 找出符合網域、可以注入的分頁 id（逐一 pattern 查，單一 pattern 出錯不影響其他） */
async function findOpenTabIds(matches: string[]): Promise<number[]> {
  const ids = new Set<number>();
  for (const pattern of matches) {
    try {
      const tabs = await chrome.tabs.query({ url: pattern });
      for (const tab of tabs) {
        // 被捨棄的分頁重新載入時會由動態註冊注入，不用補
        if (tab.id !== undefined && !tab.discarded) ids.add(tab.id);
      }
    } catch {
      // 這個 pattern 查不了就跳過
    }
  }
  return [...ids];
}

async function doReinject(): Promise<void> {
  const matches = await desiredMatches();
  if (matches.length === 0) return;
  const message: LateInjectionMessage = { type: 'lateInjection' };
  for (const tabId of await findOpenTabIds(matches)) {
    try {
      for (const script of DASHCAM_SCRIPTS) {
        await chrome.scripting.executeScript({
          target: { tabId },
          files: [script.file],
          world: script.world,
          injectImmediately: true,
        });
      }
      await chrome.tabs.sendMessage(tabId, message);
    } catch {
      // 分頁已關閉、正在跳轉或是錯誤頁：略過這個分頁
    }
  }
}

/** 對已開著、符合網域的分頁補注入兩支腳本，並通知 ISOLATED 這是晚注入；與 reconcile 共用同一把鎖 */
export function reinjectOpenTabs(): Promise<void> {
  return enqueue(doReinject);
}
