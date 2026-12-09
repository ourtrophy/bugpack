// 預設快捷鍵的回歸防線（T026）：Chrome 保留的組合（例如部分 Alt+Shift 組合）寫在 suggested_key 時
// 不報錯、直接不指派，既有 E2E 經測試鉤子觸發擷取驗不到。這裡用全新 userDataDir 安裝後，
// 以 chrome.commands.getAll() 確認兩個指令真的被指派到預期按鍵，並確認抽屜提示顯示實際按鍵
import { capture, expect, test } from './fixtures.ts';

/** 預期的預設按鍵（manifest.config.ts；Windows／Linux 顯示 Ctrl，Mac 會是 Command） */
const EXPECTED = {
  'capture-dashcam': 'Ctrl+Shift+Y',
  'toggle-manual-rec': 'Ctrl+Shift+E',
} as const;

test('全新安裝後兩個指令都被指派到預設按鍵（非空）', async ({ sw }) => {
  const commands = await sw.evaluate(async () =>
    (await chrome.commands.getAll()).map(({ name, shortcut }) => ({ name, shortcut })),
  );
  for (const [name, shortcut] of Object.entries(EXPECTED)) {
    const actual = commands.find((command) => command.name === name);
    expect(actual, `找不到指令 ${name}`).toBeDefined();
    expect(actual?.shortcut, `${name} 未被指派`).not.toBe('');
    expect(actual?.shortcut).toBe(shortcut);
  }
});

test('抽屜的手動錄製提示顯示實際指派的按鍵', async ({ page, sw, server }) => {
  await page.goto(server.localUrl());
  await capture(sw, page);
  // 空狀態（E1／E2）才有提示；按鍵是非同步向 SW 查詢後補上
  await expect(page.getByTestId('bp-manual-hint')).toContainText(EXPECTED['toggle-manual-rec']);
});
