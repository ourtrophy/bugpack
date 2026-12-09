// Popup（S1）入口：把 chrome.* 與 storage 接成 PopupDeps，畫出 <Popup>
// 畫面與狀態判斷在 Popup.tsx／state.ts；這裡只放和瀏覽器打交道的部分
import { render } from 'preact';
import './popup.css';
import { PENDING_TTL_MS } from '../background/pendingPack.ts';
import { getRec, getSettings, listPending, updateSettings } from '../services/storage.ts';
import { t } from '../shared/i18n.ts';
import { loadShortcuts } from '../shared/shortcuts.ts';
import type { PingMessage, PongMessage, PopupCommandMessage } from '../types/messages.ts';
import { Popup, type PopupDeps, type PopupTab } from './Popup.tsx';

/** ping 等多久沒回應就當作沒注入（狀態 B）：分頁卡住時 Popup 也不會跟著卡 */
const PING_TIMEOUT_MS = 150;
/** 指令送出後最多等 SW 多久才關 Popup（正常幾毫秒就回；SW 剛被喚醒會慢一點） */
const COMMAND_ACK_TIMEOUT_MS = 500;
/** 設定頁（相對於擴充功能根目錄，與 manifest 的 options_ui.page 一致） */
const OPTIONS_PAGE = 'src/options/index.html';

/** 時間到就回 fallback；原本的 promise 失敗也回 fallback */
function withTimeout<T>(promise: Promise<T>, ms: number, fallback: T): Promise<T> {
  return new Promise((resolve) => {
    const timer = setTimeout(() => resolve(fallback), ms);
    promise.then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      () => {
        clearTimeout(timer);
        resolve(fallback);
      },
    );
  });
}

/**
 * 目前分頁：開 Popup 時已授予 activeTab，讀得到 url。
 * E2E 版把 Popup 當一般分頁開，用 ?tabId= 指定要看的分頁（只在 build:e2e 編入，正式版沒有這段）
 */
async function getTab(): Promise<PopupTab | undefined> {
  if (import.meta.env.MODE === 'e2e') {
    const raw = new URLSearchParams(location.search).get('tabId');
    const id = raw === null ? Number.NaN : Number(raw);
    if (Number.isInteger(id)) {
      const tab = await chrome.tabs.get(id);
      return { id, url: tab.url };
    }
  }
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  return tab?.id === undefined ? undefined : { id: tab.id, url: tab.url };
}

/** 關掉 Popup；以分頁開啟時（E2E）window.close() 不一定關得掉，改用 chrome.tabs.remove */
function closePopup(): void {
  try {
    void chrome.tabs
      .getCurrent()
      .then((tab) => (tab?.id !== undefined ? chrome.tabs.remove(tab.id) : window.close()))
      .catch(() => window.close());
  } catch {
    window.close();
  }
}

const deps: PopupDeps = {
  now: () => Date.now(),
  pendingTtlMs: PENDING_TTL_MS,
  getTab,
  getSettings,
  updateSettings,
  hasPermission: (pattern) => chrome.permissions.contains({ origins: [pattern] }),
  ping: async (tabId) => {
    const message: PingMessage = { type: 'ping', withBuffer: true };
    const response = await withTimeout<PongMessage | undefined>(
      chrome.tabs.sendMessage(tabId, message),
      PING_TIMEOUT_MS,
      undefined,
    );
    return response?.type === 'pong' ? response : undefined;
  },
  // 直接讀 storage.session（擴充功能頁面讀得到）：不必叫醒 SW，以分頁開啟（E2E）時也一樣能查
  getRec: async (tabId) => {
    const rec = await getRec(tabId);
    return rec ? { startedAt: rec.startedAt, eventCount: rec.events.length } : undefined;
  },
  listPending: () => listPending(),
  loadShortcuts,
  sendCommand: async (command, tabId) => {
    const message: PopupCommandMessage = { type: 'popupCommand', command, tabId };
    await withTimeout(chrome.runtime.sendMessage(message), COMMAND_ACK_TIMEOUT_MS, undefined);
  },
  openOptions: () => {
    void chrome.runtime.openOptionsPage().catch(() => {});
  },
  openOptionsForDomain: (domain) => {
    const url = `${chrome.runtime.getURL(OPTIONS_PAGE)}?domain=${encodeURIComponent(domain)}#domains`;
    void chrome.tabs.create({ url }).catch(() => {});
  },
  openExtensionDetails: () => {
    void chrome.tabs
      .create({ url: `chrome://extensions/?id=${chrome.runtime.id}` })
      .catch(() => {});
  },
  close: closePopup,
};

/** 頁面的 <html lang>：取語系鍵 popupHtmlLang；不用 chrome.i18n.getUILanguage()（D003 第 8 項） */
function popupHtmlLang(): string | null {
  const lang = t('popupHtmlLang');
  return lang && lang !== 'popupHtmlLang' ? lang : null;
}

const app = document.getElementById('app');
if (app) {
  const lang = popupHtmlLang();
  if (lang) document.documentElement.lang = lang;
  render(<Popup deps={deps} />, app);
}
