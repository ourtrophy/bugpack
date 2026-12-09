// 冒煙測試：headless Chromium 載入 dist-e2e/，確認 manifest 被接受、service worker 啟動
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { chromium, expect, test, type BrowserContext } from '@playwright/test';

const extensionPath = resolve(import.meta.dirname, '../../dist-e2e');

let context: BrowserContext;
let userDataDir: string;

test.beforeAll(async () => {
  userDataDir = mkdtempSync(join(tmpdir(), 'bugpack-e2e-'));
  context = await chromium.launchPersistentContext(userDataDir, {
    channel: 'chromium',
    headless: true,
    // --lang=en：T016 起有 zh_TW 語系，下面以英文 manifest 名稱斷言，介面語言要固定
    args: [
      `--disable-extensions-except=${extensionPath}`,
      `--load-extension=${extensionPath}`,
      '--lang=en',
    ],
  });
});

test.afterAll(async () => {
  await context?.close();
  rmSync(userDataDir, { recursive: true, force: true });
});

test('擴充功能載入成功、service worker 啟動', async () => {
  const worker = context.serviceWorkers()[0] ?? (await context.waitForEvent('serviceworker'));
  expect(worker.url()).toMatch(/^chrome-extension:\/\/[a-p]{32}\/background\.js$/);

  // 在 service worker 內讀 manifest，確認 Chrome 接受的權限（含 [::1] 與 e2e 測試網域）
  const manifest = await worker.evaluate(() => chrome.runtime.getManifest());
  expect(manifest.manifest_version).toBe(3);
  expect(manifest.host_permissions).toEqual(
    expect.arrayContaining([
      '*://localhost/*',
      '*://127.0.0.1/*',
      '*://[::1]/*',
      'http://*.test/*',
    ]),
  );
  expect(manifest.name).toBe('BugPack - Web Bug Timeline for AI');

  // manifest 寫了不代表 Chrome 接受：確認實際授予的 origins 也有 [::1]
  const granted = await worker.evaluate(() => chrome.permissions.getAll());
  expect(granted.origins).toEqual(expect.arrayContaining(['*://[::1]/*', 'http://*.test/*']));
});
