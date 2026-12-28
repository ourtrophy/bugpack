// E2E 共用 fixtures：headless Chromium（channel 'chromium'）以 launchPersistentContext 載入 dist-e2e/
// - --host-resolver-rules 把 *.test 指回本機，讓 app.test 當「非白名單網站」
// - 瀏覽器級快捷鍵按不到，改經 SW 的 self.__bugpackTest 呼叫同一個處理函式
import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import {
  chromium,
  expect,
  test as base,
  type BrowserContext,
  type Page,
  type Worker,
} from '@playwright/test';
import { startTestServer, type TestServer } from './server.ts';

export const extensionPath = resolve(import.meta.dirname, '../../dist-e2e');

/** SW 在 build:e2e 暴露的測試鉤子（src/background/index.ts） */
interface BugpackTestHook {
  capture(tabId: number): Promise<void>;
  getBadge(tabId: number): Promise<string>;
  reinjectOpenTabs(): Promise<void>;
  whenIdle(): Promise<void>;
}

type HookScope = { __bugpackTest: BugpackTestHook };

export function createUserDataDir(): string {
  return mkdtempSync(join(tmpdir(), 'bugpack-e2e-'));
}

export function removeUserDataDir(dir: string): void {
  try {
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  } catch {
    // Windows 上瀏覽器剛關閉時檔案可能還被鎖住；暫存資料夾清不掉不算測試失敗
  }
}

/**
 * 把 Chromium 語言代碼換成 POSIX 語系名：'zh-TW' → zh_TW、'en' → en_US；
 * 其他值套「- 換成 _」的通則（例如 'pt-BR' → pt_BR），只有地區的單一語言碼不另補地區
 */
export function toPosixLocale(lang: string): string {
  if (lang === 'en') return 'en_US';
  return lang.replace(/-/g, '_');
}

/**
 * 以擴充功能啟動瀏覽器。介面語言預設固定 en（既有 E2E 都以英文字串斷言）；
 * i18n.spec.ts 等另以 'zh-TW' 啟動做繁中測試。
 *
 * 介面語系的來源依平台不同：
 * - Windows／macOS：Chromium 吃 `--lang`，env 沿用 Playwright 預設（process.env），行為與 T072 前完全相同。
 * - Linux：Chromium 不看 `--lang`，改讀 LANGUAGE／LC_ALL／LANG 環境變數（`@@ui_locale` 的來源），
 *   所以額外傳 env。Playwright 的 `env` 一傳就整組取代 process.env，必須先展開 process.env 再覆寫。
 *   lang = 'en' 也照設，確保系統語系為中文的 Linux 上預設 en 的 E2E 仍拿到英文。
 *
 * extPath 預設載入 dist-e2e/；要拍得到圖的測試改傳 makeAllUrlsExtension() 的副本路徑。
 */
export function launchWithExtension(
  userDataDir: string,
  lang: string = 'en',
  extPath: string = extensionPath,
): Promise<BrowserContext> {
  const posix = toPosixLocale(lang);
  return chromium.launchPersistentContext(userDataDir, {
    channel: 'chromium',
    headless: true,
    args: [
      `--disable-extensions-except=${extPath}`,
      `--load-extension=${extPath}`,
      '--host-resolver-rules=MAP *.test 127.0.0.1',
      `--lang=${lang}`,
    ],
    // 只有 Linux 才傳 env；其他平台維持 undefined（= Playwright 預設 process.env）
    ...(process.platform === 'linux'
      ? {
          env: {
            ...process.env,
            LANGUAGE: posix,
            LANG: `${posix}.UTF-8`,
            LC_ALL: `${posix}.UTF-8`,
          },
        }
      : {}),
  });
}

/** 測試專用的擴充功能副本：path 傳給 launchWithExtension，用完（瀏覽器關閉後）呼叫 remove() */
export interface ExtensionCopy {
  path: string;
  remove(): void;
}

/**
 * 把 dist-e2e/ 複製到系統暫存資料夾，副本的 host_permissions 加上 <all_urls>。
 * captureVisibleTab 只認 activeTab 或 <all_urls>，一般 E2E 拍不到圖；需要有圖的測試用這份副本。
 * 只改副本，不動 dist-e2e/ 本身，也不出貨。
 */
export function makeAllUrlsExtension(): ExtensionCopy {
  const path = mkdtempSync(join(tmpdir(), 'bugpack-e2e-allurls-'));
  cpSync(extensionPath, path, { recursive: true });
  const manifestPath = join(path, 'manifest.json');
  const manifest = JSON.parse(readFileSync(manifestPath, 'utf8')) as {
    host_permissions: string[];
  };
  manifest.host_permissions.push('<all_urls>');
  writeFileSync(manifestPath, JSON.stringify(manifest, null, 2));
  return { path, remove: () => removeUserDataDir(path) };
}

export async function getServiceWorker(context: BrowserContext): Promise<Worker> {
  return context.serviceWorkers()[0] ?? (await context.waitForEvent('serviceworker'));
}

/** 等安裝流程跑完：兩支腳本已動態註冊，且 SW 排隊中的工作（含安裝時補注入）都結束 */
export async function waitForInstall(sw: Worker): Promise<void> {
  await expect
    .poll(() =>
      sw.evaluate(async () => (await chrome.scripting.getRegisteredContentScripts()).length),
    )
    .toBe(2);
  await sw.evaluate(() => (self as unknown as HookScope).__bugpackTest.whenIdle());
}

/** 以網址找分頁 id（e2e 版對 localhost 與 *.test 都有 host 權限，讀得到 tab.url） */
export async function tabIdOf(sw: Worker, page: Page): Promise<number> {
  const id = await sw.evaluate(async (url) => {
    const tabs = await chrome.tabs.query({});
    return tabs.find((tab) => tab.url === url)?.id;
  }, page.url());
  if (id === undefined) throw new Error(`找不到分頁：${page.url()}`);
  return id;
}

/** 等同按 Ctrl+Shift+Y 或點工具列圖示 */
export async function capture(sw: Worker, page: Page): Promise<void> {
  const tabId = await tabIdOf(sw, page);
  await sw.evaluate((id) => (self as unknown as HookScope).__bugpackTest.capture(id), tabId);
}

export async function getBadge(sw: Worker, page: Page): Promise<string> {
  const tabId = await tabIdOf(sw, page);
  return sw.evaluate((id) => (self as unknown as HookScope).__bugpackTest.getBadge(id), tabId);
}

export function reinjectOpenTabs(sw: Worker): Promise<void> {
  return sw.evaluate(() => (self as unknown as HookScope).__bugpackTest.reinjectOpenTabs());
}

interface Fixtures {
  context: BrowserContext;
  /** 擴充功能的 service worker（安裝流程已跑完） */
  sw: Worker;
  server: TestServer;
}

export const test = base.extend<Fixtures>({
  context: async ({}, use) => {
    const userDataDir = createUserDataDir();
    const context = await launchWithExtension(userDataDir);
    await use(context);
    await context.close();
    removeUserDataDir(userDataDir);
  },
  sw: async ({ context }, use) => {
    const sw = await getServiceWorker(context);
    await waitForInstall(sw);
    await use(sw);
  },
  server: async ({}, use) => {
    const server = await startTestServer();
    await use(server);
    await server.close();
  },
});

export { expect };
