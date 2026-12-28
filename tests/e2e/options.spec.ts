// 設定頁 Dashcam 網域 E2E（T013）：真的擴充功能（dist-e2e/）
// e2e 版 manifest 已有 http://*.test/* 權限，permissions.request 不會跳對話框
import type { Page, Worker } from '@playwright/test';
import { capture, expect, getBadge, test } from './fixtures.ts';

type HookScope = { __bugpackTest: { whenIdle(): Promise<void> } };

function optionsUrl(sw: Worker): string {
  const id = new URL(sw.url()).host;
  return `chrome-extension://${id}/src/options/index.html`;
}

/** 等 SW 依新設定重新註冊完 content script，且 matches 符合期望 */
async function waitForRegistration(sw: Worker, check: (matches: string[]) => boolean) {
  await expect
    .poll(async () => {
      await sw.evaluate(() => (self as unknown as HookScope).__bugpackTest.whenIdle());
      const matches = await sw.evaluate(async () => {
        const scripts = await chrome.scripting.getRegisteredContentScripts();
        return scripts.find((s) => s.id === 'bugpack-isolated')?.matches ?? [];
      });
      return check(matches);
    })
    .toBe(true);
}

async function triggerBoom(page: Page): Promise<void> {
  await page.click('#boom');
  await expect(page.locator('body')).toHaveAttribute('data-done', 'boom1');
}

test('加入 http://app.test → 可在 app.test 擷取；停用 localhost → localhost 不再擷取', async ({
  context,
  sw,
  server,
}) => {
  const options = await context.newPage();
  await options.goto(optionsUrl(sw));
  await expect(options.getByTestId('options-domain-row')).toHaveCount(3);

  // 加入並授權
  await options.getByTestId('options-domain-input').fill('http://app.test');
  await expect(options.getByTestId('options-will-grant')).toContainText('http://app.test/*');
  await options.getByTestId('options-domain-add').click();
  const added = options.locator(
    '[data-testid="options-domain-row"][data-pattern="http://app.test/*"]',
  );
  await expect(added).toBeVisible();
  await expect(added.getByTestId('options-domain-status')).toHaveAttribute(
    'data-status',
    'enabled',
  );
  await expect(options.getByTestId('options-domain-added')).toBeVisible();
  await waitForRegistration(sw, (m) => m.includes('http://app.test/*'));

  // app.test：觸發錯誤後擷取 → 抽屜出現，全文含錯誤
  const app = await context.newPage();
  await app.goto(server.testUrl());
  await triggerBoom(app);
  await capture(sw, app);
  await expect(app.locator('bugpack-root')).toHaveCount(1);
  await app.getByTestId('bp-fulltext').click();
  await expect(async () => {
    await capture(sw, app);
    const text = await app.getByTestId('bp-pre').evaluate((pre) => pre.textContent ?? '');
    expect(text).toContain('E2E console boom #1');
  }).toPass({ timeout: 10_000 });

  // 回設定頁停用 localhost
  await options.bringToFront();
  const localhost = options.locator(
    '[data-testid="options-domain-row"][data-pattern="*://localhost/*"]',
  );
  await localhost.getByRole('switch').click();
  await expect(localhost.getByRole('switch')).toHaveAttribute('aria-checked', 'false');
  await expect(localhost.getByTestId('options-domain-status')).toHaveAttribute(
    'data-status',
    'disabled',
  );
  await waitForRegistration(sw, (m) => !m.includes('*://localhost/*'));

  // 新開的 localhost 分頁擷取 → 沒有抽屜、徽章「!」
  const local = await context.newPage();
  await local.goto(server.localUrl());
  await expect(local.locator('h1')).toHaveText('BugPack E2E page');
  await capture(sw, local);
  expect(await getBadge(sw, local)).toBe('!');
  await expect(local.locator('bugpack-root')).toHaveCount(0);
});

test('?domain= 預填：輸入框有值、焦點在加入按鈕、清單未新增', async ({ context, sw }) => {
  const options = await context.newPage();
  await options.goto(`${optionsUrl(sw)}?domain=staging.example.test`);
  await expect(options.getByTestId('options-domain-input')).toHaveValue('staging.example.test');
  await expect(options.getByTestId('options-domain-add')).toBeFocused();
  await expect(options.getByTestId('options-prefill-note')).toBeVisible();
  await expect(options.getByTestId('options-domain-row')).toHaveCount(3);
  // <html lang> 取語系鍵 optionsHtmlLang（不用 getUILanguage，D003 第 8 項）
  const { lang, expected } = await options.evaluate(() => ({
    lang: document.documentElement.lang,
    expected: chrome.i18n.getMessage('@@ui_locale') === 'zh_TW' ? 'zh-TW' : 'en',
  }));
  expect(lang).toBe(expected);
});

// ---------- T014：快捷鍵、自動遮蔽、輸出、關於 ----------

test('五個區塊依序出現；400px 窄視窗無水平捲軸（含快捷鍵未設定）', async ({ context, sw }) => {
  const options = await context.newPage();
  await options.addInitScript(() => {
    const original = chrome.commands.getAll.bind(chrome.commands);
    chrome.commands.getAll = (async () =>
      (await original()).map((command) =>
        command.name === 'toggle-manual-rec' ? { ...command, shortcut: '' } : command,
      )) as typeof chrome.commands.getAll;
  });
  await options.setViewportSize({ width: 400, height: 800 });
  await options.goto(optionsUrl(sw));
  const ids = await options.locator('main section[id]').evaluateAll((els) => els.map((e) => e.id));
  expect(ids).toEqual(['domains', 'shortcuts', 'redaction', 'output', 'about']);
  await expect(
    options.getByTestId('options-shortcut-toggle-manual-rec').getByTestId('options-shortcut-unset'),
  ).toBeVisible();
  await expect(options.getByTestId('options-shortcut-capture-dashcam').locator('kbd')).not.toHaveCount(
    0,
  );
  await options.getByTestId('options-known-limits-toggle').click();
  await expect(options.locator('#options-known-limits li')).toHaveCount(6);
  const { scrollWidth, innerWidth } = await options.evaluate(() => ({
    scrollWidth: document.documentElement.scrollWidth,
    innerWidth: window.innerWidth,
  }));
  expect(scrollWidth).toBeLessThanOrEqual(innerWidth);
});

type StoredSettings = {
  customBlacklist: string[];
  defaultPromptPreset: string;
  redactPii: boolean;
};

async function storedSettings(sw: Worker): Promise<StoredSettings | undefined> {
  return sw.evaluate(
    async () =>
      (await chrome.storage.local.get('settings')).settings as StoredSettings | undefined,
  );
}

// ---------- T081：打包時附上畫面截圖 ----------

test('T081：鍵盤關閉截圖開關 → 重新整理仍為關；無障礙名稱與說明正確', async ({ context, sw }) => {
  const options = await context.newPage();
  await options.goto(optionsUrl(sw));
  const texts = await options.evaluate(() => ({
    name: chrome.i18n.getMessage('optionsAttachScreenshot'),
    hint: chrome.i18n.getMessage('optionsAttachScreenshotHint'),
  }));
  expect(texts.name).not.toBe('');
  expect(texts.hint).not.toBe('');
  const toggle = options.getByRole('switch', { name: texts.name, exact: true });
  await expect(toggle).toBeEnabled();
  await expect(toggle).toBeChecked();
  await expect(toggle).toHaveAccessibleDescription(texts.hint);

  const attachScreenshot = () =>
    sw.evaluate(
      async () =>
        ((await chrome.storage.local.get('settings')).settings as { attachScreenshot?: boolean })
          ?.attachScreenshot,
    );
  await toggle.focus();
  await options.keyboard.press('Space');
  await expect(toggle).not.toBeChecked();
  await options.keyboard.press('Enter');
  await expect(toggle).toBeChecked();
  await options.keyboard.press('Space');
  await expect(toggle).not.toBeChecked();
  await expect.poll(attachScreenshot).toBe(false);

  await options.reload();
  await expect(toggle).toBeEnabled();
  await expect(toggle).not.toBeChecked();
});

test('T081：400px 載入前沒有截圖開關，載入後出現且文字不重新折行', async ({ context, sw }) => {
  const options = await context.newPage();
  await options.addInitScript(() => {
    // 讀取設定卡住，直到測試放行
    const local = chrome.storage.local;
    const original = local.get.bind(local) as (key: string) => Promise<Record<string, unknown>>;
    const gate = new Promise<void>((done) => {
      (window as unknown as { releaseGet: () => void }).releaseGet = done;
    });
    local.get = (async (key: string) => {
      await gate;
      return original(key);
    }) as unknown as typeof local.get;
  });
  await options.setViewportSize({ width: 400, height: 800 });
  await options.goto(optionsUrl(sw));
  const box = () =>
    options.locator('#options-attach-screenshot-hint').evaluate((el) => {
      const { width, height } = el.getBoundingClientRect();
      return { width, height };
    });
  await expect(options.getByTestId('options-attach-screenshot-placeholder')).toBeAttached();
  await expect(options.getByTestId('options-attach-screenshot')).toHaveCount(0);
  const before = await box();
  await options.evaluate(() => (window as unknown as { releaseGet: () => void }).releaseGet());
  await expect(options.getByTestId('options-attach-screenshot')).toBeVisible();
  expect(await box()).toEqual(before);
});

test('T081：#output → 焦點在截圖開關且在可視範圍；#redaction → 焦點仍在黑名單', async ({
  context,
  sw,
}) => {
  for (const [hash, testId] of [
    ['#output', 'options-attach-screenshot'],
    ['#redaction', 'options-blacklist'],
  ] as const) {
    const options = await context.newPage();
    // 視窗壓矮：不捲動就看不到目標
    await options.setViewportSize({ width: 1280, height: 480 });
    await options.goto(`${optionsUrl(sw)}${hash}`);
    const target = options.getByTestId(testId);
    await expect(target).toBeFocused();
    await expect(target).toBeInViewport({ ratio: 1 });
    // 瀏覽器原生的 hash 捲動只會把區塊頂端對齊視窗頂端；要捲到目標置中才算（平滑捲動，所以用 poll）
    await expect
      .poll(() =>
        target.evaluate((el) => {
          const { top, height } = el.getBoundingClientRect();
          return Math.abs(top + height / 2 - window.innerHeight / 2);
        }),
      )
      .toBeLessThanOrEqual(2);
    await options.close();
  }
});

/** 擷取後打開全文，回傳全文（重試到含 marker 為止，避免事件還沒進緩衝） */
async function captureFullText(sw: Worker, page: Page, marker: string): Promise<string> {
  let text = '';
  await expect(async () => {
    await capture(sw, page);
    await expect(page.locator('bugpack-root')).toHaveCount(1);
    const pre = page.getByTestId('bp-pre');
    if (!(await pre.isVisible())) await page.getByTestId('bp-fulltext').click();
    text = await pre.evaluate((el) => el.textContent ?? '');
    expect(text).toContain(marker);
  }).toPass({ timeout: 10_000 });
  return text;
}

test('設定頁黑名單 ProjectFalcon、Prompt backend → 擷取全文不含 ProjectFalcon、下拉預設 backend；關閉 redactPii 後 Email 保留', async ({
  context,
  sw,
  server,
}) => {
  const options = await context.newPage();
  await options.goto(optionsUrl(sw));

  // 黑名單：停止輸入 500ms 後自動儲存
  await options.getByTestId('options-blacklist').fill('ProjectFalcon');
  await expect.poll(async () => (await storedSettings(sw))?.customBlacklist).toEqual([
    'ProjectFalcon',
  ]);
  await expect(options.getByTestId('options-redaction-saved')).toHaveAttribute(
    'data-visible',
    'true',
  );
  // 預設 Prompt
  await options.getByTestId('options-default-preset').selectOption('backend');
  await expect.poll(async () => (await storedSettings(sw))?.defaultPromptPreset).toBe('backend');

  // localhost 觸發含 ProjectFalcon 與 Email 的錯誤
  const page = await context.newPage();
  await page.goto(server.localUrl());
  await expect(page.locator('h1')).toHaveText('BugPack E2E page');
  await page.evaluate(() =>
    console.error('E2E T014 ProjectFalcon checkout failed for qa.user@example.com'),
  );
  const first = await captureFullText(sw, page, 'E2E T014');
  expect(first).not.toContain('ProjectFalcon');
  expect(first).toContain('[REDACTED_CUSTOM]');
  expect(first).not.toContain('qa.user@example.com');
  // 回摘要看 Prompt 下拉
  await page.getByTestId('bp-back').click();
  await expect(page.getByTestId('bp-preset')).toHaveValue('backend');

  // 關閉 redactPii → 再擷取，Email 保留在全文（黑名單仍生效）
  await options.bringToFront();
  const pii = options.getByTestId('options-redact-pii');
  await expect(pii).toHaveAttribute('aria-checked', 'true');
  await pii.click();
  await expect(pii).toHaveAttribute('aria-checked', 'false');
  await expect.poll(async () => (await storedSettings(sw))?.redactPii).toBe(false);

  await page.bringToFront();
  let second = '';
  await expect(async () => {
    second = await captureFullText(sw, page, 'E2E T014');
    expect(second).toContain('qa.user@example.com');
  }).toPass({ timeout: 10_000 });
  expect(second).not.toContain('ProjectFalcon');
});
