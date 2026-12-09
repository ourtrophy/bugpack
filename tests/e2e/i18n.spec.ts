// 繁中冒煙測試（T016）：以 --lang=zh-TW 另起一個 context，localhost 擷取後抽屜為繁中字串
// 其他 E2E 透過 fixtures 固定 --lang=en，這支自己管理 context
import {
  capture,
  createUserDataDir,
  expect,
  getServiceWorker,
  launchWithExtension,
  removeUserDataDir,
  test,
  waitForInstall,
} from './fixtures.ts';

test('zh-TW 介面語言：manifest 名稱與抽屜按鈕為繁體中文', async ({ server }) => {
  const userDataDir = createUserDataDir();
  const context = await launchWithExtension(userDataDir, 'zh-TW');
  try {
    const sw = await getServiceWorker(context);
    await waitForInstall(sw);
    // 確認 Chrome 真的以 zh_TW 載入擴充功能字串（manifest 名稱經 __MSG_extName__ 代換）
    // 以擴充功能實際使用的語系（@@ui_locale）判斷；getUILanguage() 在開過擴充功能頁（例如歡迎頁）後
    // 會回報 en-US，屬 Chromium 行為（技術長裁決 D003 第 8 項）
    expect(await sw.evaluate(() => chrome.i18n.getMessage('@@ui_locale'))).toBe('zh_TW');
    expect(await sw.evaluate(() => chrome.runtime.getManifest().name)).toContain(
      '給 AI 的網頁 Bug 時間軸',
    );

    const page = await context.newPage();
    await page.goto(server.localUrl());
    await capture(sw, page);

    await expect(page.locator('bugpack-root')).toHaveCount(1);
    await expect(page.getByTestId('bp-state')).toBeVisible();
    // 抽屜標題是產品名 BugPack（兩語系相同，不翻）；以複製按鈕、全文按鈕、關閉按鈕判斷語系
    await expect(page.getByTestId('bp-copy')).toHaveText('複製給 AI');
    await expect(page.getByRole('button', { name: '關閉' })).toBeVisible();
    await expect(page.getByTestId('bp-fulltext')).toHaveText('檢視全文');
    // 英文字串不應出現
    await expect(page.getByText('Copy for AI')).toHaveCount(0);
  } finally {
    await context.close();
    removeUserDataDir(userDataDir);
  }
});
