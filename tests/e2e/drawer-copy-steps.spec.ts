// 兩步按鈕 E2E（T078）：真實 Chromium 對 playground（localhost），驗證剪貼簿內容與按鈕位置
// 截圖存 .claude/shots/t078/（可用 BP_SHOTS_DIR 覆寫）
import { mkdirSync } from 'node:fs';
import { resolve } from 'node:path';
import { expect, test, type Page } from '@playwright/test';
import { createServer, type ViteDevServer } from 'vite';

const repoRoot = resolve(import.meta.dirname, '../..');
const shotsDir = process.env.BP_SHOTS_DIR ?? resolve(repoRoot, '.claude/shots/t078');

const LABELS = {
  en: {
    text: 'Copy for AI',
    textCopied: 'Text copied',
    image: 'Copy screenshot next',
    imageCopied: 'Screenshot copied',
    inTab: 'Open in new tab to copy screenshot',
  },
  zh_TW: {
    text: '複製給 AI',
    textCopied: '已複製文字',
    image: '再複製截圖',
    imageCopied: '已複製截圖',
    inTab: '在新分頁開啟來複製截圖',
  },
} as const;
const LANGS = ['en', 'zh_TW'] as const;

/** T086：說明列文字；截圖存 .claude/shots/t086/ */
const t086ShotsDir = process.env.BP_SHOTS_DIR ?? resolve(repoRoot, '.claude/shots/t086');
const HELP = {
  en: {
    shotNext:
      'Paste the text into your AI tool, then come back to copy the screenshot·Copy text again',
    pasteShot: 'Now paste the screenshot into your AI tool·Copy text again',
    reminder: 'The screenshot may still be on your clipboard. Copy something else to replace it.',
  },
  zh_TW: {
    shotNext: '先到 AI 工具貼上文字，再回來複製截圖·重新複製文字',
    pasteShot: '現在到 AI 工具貼上截圖·重新複製文字',
    reminder: '剛才的截圖可能還在剪貼簿，複製其他內容就會蓋掉。',
  },
} as const;

let server: ViteDevServer;
let baseUrl: string;

test.beforeAll(async () => {
  mkdirSync(shotsDir, { recursive: true });
  server = await createServer({
    configFile: resolve(repoRoot, 'vite.playground.config.ts'),
    server: { port: 0, strictPort: false },
    logLevel: 'error',
  });
  await server.listen();
  const address = server.resolvedUrls?.local[0];
  if (!address) throw new Error('playground 伺服器沒有回報網址');
  baseUrl = address.replace(/\/$/, '');
});

test.afterAll(async () => {
  await server?.close();
});

test.use({ viewport: { width: 1280, height: 800 } });

const byId = (page: Page, id: string) => page.locator(`[data-testid="${id}"]`);

/** 等抽屜滑入結束、縮圖畫好 */
async function open(page: Page, query: string): Promise<void> {
  await page.goto(`${baseUrl}/src/dev/drawer-playground.html?${query}`);
  await byId(page, 'bp-shot').locator('[data-shot-ready="true"]').waitFor();
  await page.waitForFunction(() => {
    const aside = document
      .querySelector('bugpack-root')
      ?.shadowRoot?.querySelector('[data-testid="bp-state"]');
    return !!aside && aside.getAnimations().every((a) => a.playState === 'finished');
  });
}

const allowClipboard = (page: Page) =>
  page.context().grantPermissions(['clipboard-read', 'clipboard-write'], { origin: baseUrl });

/** 剪貼簿目前每個項目的型別 */
const clipboardTypes = (page: Page) =>
  page.evaluate(async () => (await navigator.clipboard.read()).map((item) => [...item.types]));

/** 等按鈕顏色過場結束再截圖 */
async function shoot(page: Page, name: string, dir = shotsDir): Promise<void> {
  await page.waitForFunction(() => {
    const button = document
      .querySelector('bugpack-root')
      ?.shadowRoot?.querySelector('[data-testid="bp-copy"]');
    return !!button && button.getAnimations().every((a) => a.playState === 'finished');
  });
  await page.screenshot({ path: resolve(dir, `${name}.png`) });
}

/** 主按鈕與整個按鈕區的位置、尺寸 */
async function measure(page: Page) {
  const footer = page.locator('[data-testid="bp-state"] footer');
  return { button: await byId(page, 'bp-copy').boundingBox(), footer: await footer.boundingBox() };
}

const TAB_FAILED = {
  en: "Couldn't open a new tab. Try again.",
  zh_TW: '無法開啟新分頁，請再試一次。',
} as const;

/** 抽屜 420px 與窄視窗 320px：按鈕區沒有水平溢出，每個元素都在按鈕區左右緣內 */
async function expectNoOverflow(page: Page): Promise<void> {
  for (const [viewport, width] of [
    [1280, 420],
    [320, 320],
  ] as const) {
    await page.setViewportSize({ width: viewport, height: 800 });
    const result = await page.locator('[data-testid="bp-state"] footer').evaluate((footer) => {
      const box = footer.getBoundingClientRect();
      const outside = [...footer.querySelectorAll('*')].filter((el) => {
        const r = el.getBoundingClientRect();
        return r.left < box.left || r.right > box.right;
      });
      return {
        width: footer.parentElement!.getBoundingClientRect().width,
        scroll: footer.scrollWidth - footer.clientWidth,
        outside: outside.map((el) => el.tagName),
      };
    });
    expect(result).toEqual({ width, scroll: 0, outside: [] });
  }
  await page.setViewportSize({ width: 1280, height: 800 });
}

test('第一下只放文字，第二下只放 PNG', async ({ page }) => {
  await allowClipboard(page);
  await open(page, 'shot=ok');
  const button = byId(page, 'bp-copy');
  await button.click();
  await expect(button).toHaveText(LABELS.en.textCopied);
  expect(await clipboardTypes(page)).toEqual([['text/plain']]);
  const [text, expected] = await page.evaluate(async () => [
    await navigator.clipboard.readText(),
    (window as unknown as { __BP_PLAYGROUND__: { markdown: string } }).__BP_PLAYGROUND__.markdown,
  ]);
  // Windows 剪貼簿會把換行轉成 CRLF
  expect(text!.replace(/\r\n/g, '\n')).toBe(expected);

  await expect(button).toHaveText(LABELS.en.image);
  await button.click();
  await expect(button).toHaveText(LABELS.en.imageCopied);
  expect(await clipboardTypes(page)).toEqual([['image/png']]);
});

test('不預先授權剪貼簿：靠真實點擊也能複製圖片', async ({ page }) => {
  await open(page, 'shot=ok&copyStep=image');
  const button = byId(page, 'bp-copy');
  await expect(button).toHaveText(LABELS.en.image);
  await button.click();
  await expect(button).toHaveText(LABELS.en.imageCopied);
  // 寫完才授權，只為了讀回來確認
  await allowClipboard(page);
  expect(await clipboardTypes(page)).toEqual([['image/png']]);
});

test('圖片轉檔中移除截圖再複製文字：剪貼簿最後是文字，不會變回圖片', async ({ page }) => {
  await allowClipboard(page);
  await page.addInitScript(() => {
    const original = OffscreenCanvas.prototype.convertToBlob;
    OffscreenCanvas.prototype.convertToBlob = async function (options) {
      await new Promise((resolve) => setTimeout(resolve, 1200));
      return original.call(this, options);
    };
  });
  await open(page, 'shot=ok&copyStep=image');
  const button = byId(page, 'bp-copy');
  const idle = await measure(page);
  const color = () => button.evaluate((el) => getComputedStyle(el).color);
  const idleColor = await color();
  await button.click();
  await expect(button).toBeDisabled();
  await expect(button).toHaveCSS('cursor', 'wait');
  await expect(button).toHaveCSS('opacity', '1');
  await expect(byId(page, 'bp-copy-text-again')).toHaveCSS('cursor', 'wait');
  await expect(button).toHaveText(LABELS.en.image);
  expect(await color()).toBe(idleColor);
  expect(await measure(page)).toEqual(idle);

  await byId(page, 'bp-shot-remove').click();
  await expect(button).toHaveText(LABELS.en.text);
  // click 會等到按鈕可按才按：鎖有效時等轉檔結束，鎖失效時會搶先寫入、再被圖片蓋掉
  await button.click();
  await expect(button).toContainText('Copied');
  await page.waitForTimeout(1500);
  expect(await clipboardTypes(page)).toEqual([['text/plain']]);
});

test('圖片寫入中按 Esc：抽屜照常關閉', async ({ page }) => {
  await page.addInitScript(() => {
    OffscreenCanvas.prototype.convertToBlob = () => new Promise(() => {});
  });
  await open(page, 'shot=ok&copyStep=image');
  await byId(page, 'bp-copy').focus();
  await page.keyboard.press('Enter');
  await expect(byId(page, 'bp-copy')).toBeDisabled();
  await page.keyboard.press('Escape');
  await expect(byId(page, 'bp-state')).toHaveCount(0);
});

for (const lang of LANGS) {
  for (const variant of ['drawer', 'page'] as const) {
    test(`四個狀態的按鈕高度與位置不變（${lang}、${variant}）`, async ({ page }) => {
      await allowClipboard(page);
      await open(page, `shot=ok&lang=${lang}&variant=${variant}`);
      const button = byId(page, 'bp-copy');
      const label = LABELS[lang];
      const suffix = variant === 'page' ? `page-${lang}` : lang;
      await expect(button).toHaveText(label.text);
      const first = await measure(page);
      expect(first.button!.height).toBe(40);
      await shoot(page, `1-text-${suffix}`);

      await button.click();
      await expect(button).toHaveText(label.textCopied);
      expect(await measure(page)).toEqual(first);
      await shoot(page, `2-text-copied-${suffix}`);

      await expect(button).toHaveText(label.image);
      expect(await measure(page)).toEqual(first);
      await shoot(page, `3-image-${suffix}`);

      await button.click();
      await expect(button).toHaveText(label.imageCopied);
      expect(await measure(page)).toEqual(first);
      await shoot(page, `4-image-copied-${suffix}`);

      await expect(button).toHaveText(label.image);
      expect(await measure(page)).toEqual(first);
    });
  }

  test(`不能寫圖：第二步改為開新分頁，位置不變、文字不截斷（${lang}）`, async ({ page }) => {
    await open(page, `shot=ok&lang=${lang}&clipboard=none&openTab=slow-fail`);
    const button = byId(page, 'bp-copy');
    const first = await measure(page);
    await button.click();
    await expect(button).toHaveText(LABELS[lang].textCopied);
    await expect(button).toHaveText(LABELS[lang].inTab);
    expect(await measure(page)).toEqual(first);
    const cut = await button.locator('span').evaluate((el) => el.scrollWidth - el.clientWidth);
    expect(cut).toBeLessThanOrEqual(0);
    await shoot(page, `5-in-tab-${lang}`);

    await button.click();
    await expect(page.locator('#host-log')).toHaveText('open in new tab: image');
    await expect(button).toBeDisabled();
    await expect(byId(page, 'bp-copy-text-again')).toBeDisabled();
    await expect(byId(page, 'bp-open-tab-error')).toHaveText(TAB_FAILED[lang]);
    await expect(byId(page, 'bp-copy-failed')).toHaveCount(0);
    await expect(button).toHaveText(LABELS[lang].inTab);
    await expectNoOverflow(page);
    await shoot(page, `6-in-tab-failed-${lang}`);
  });

  test(`圖片複製失敗：琥珀提示框、可開新分頁，不進 E3（${lang}）`, async ({ page }) => {
    await open(page, `shot=ok&lang=${lang}&clipboard=image-fail&copyStep=image&openTab=fail`);
    await byId(page, 'bp-copy').click();
    await expect(byId(page, 'bp-shot-copy-failed')).toBeVisible();
    await expect(byId(page, 'bp-copy-failed')).toHaveCount(0);
    await expect(byId(page, 'bp-state')).toHaveAttribute('data-state', 'ready');
    await shoot(page, `7-image-failed-${lang}`);
    await byId(page, 'bp-shot-open-tab').click();
    await expect(byId(page, 'bp-open-tab-error')).toHaveText(TAB_FAILED[lang]);
    await expect(byId(page, 'bp-shot-open-tab')).toBeEnabled();
    await expectNoOverflow(page);
    await shoot(page, `8-image-open-tab-failed-${lang}`);
  });
}

/** 主按鈕下方那一行，抽屜 420px 與窄視窗 320px 都不超過兩行、不截斷 */
async function expectHelpWithinTwoLines(page: Page): Promise<void> {
  for (const width of [320, 1280]) {
    await page.setViewportSize({ width, height: 800 });
    const size = await byId(page, 'bp-copy').evaluate((button) => {
      const help = button.nextElementSibling!;
      return {
        height: help.getBoundingClientRect().height,
        cut: help.scrollWidth - help.clientWidth,
      };
    });
    expect(size).toEqual({ height: 36, cut: 0 });
  }
}

for (const lang of LANGS) {
  for (const variant of ['drawer', 'page'] as const) {
    test(`T086 複製截圖後說明改為貼截圖、移除後提醒剪貼簿，主按鈕不動（${lang}、${variant}）`, async ({
      page,
    }) => {
      mkdirSync(t086ShotsDir, { recursive: true });
      const shootT086 = (name: string) => shoot(page, `${name}-${variant}-${lang}`, t086ShotsDir);
      await allowClipboard(page);
      await open(page, `shot=ok&lang=${lang}&variant=${variant}&copyStep=image`);
      const button = byId(page, 'bp-copy');
      const help = page.locator('[data-testid="bp-copy"] + p');
      const note = byId(page, 'bp-shot-clipboard-note');
      await expect(help).toHaveText(HELP[lang].shotNext);
      const first = await measure(page);

      await button.click();
      await expect(button).toHaveText(LABELS[lang].imageCopied);
      await expect(help).toHaveText(HELP[lang].pasteShot);
      expect(await measure(page)).toEqual(first);
      await expectHelpWithinTwoLines(page);
      await shootT086('1-shot-copied');

      await page.waitForTimeout(3000);
      await expect(button).toHaveText(LABELS[lang].image);
      await expect(help).toHaveText(HELP[lang].pasteShot);
      expect(await measure(page)).toEqual(first);
      await shootT086('2-after-3s');

      await byId(page, 'bp-shot-remove').click();
      await expect(note).toHaveText(HELP[lang].reminder);
      await expect(note).toHaveAttribute('role', 'status');
      expect(await measure(page)).toEqual(first);
      await expectHelpWithinTwoLines(page);
      expect(await clipboardTypes(page)).toEqual([['image/png']]);
      await shootT086('3-removed');

      await button.click();
      await expect(note).toHaveCount(0);
      expect(await clipboardTypes(page)).toEqual([['text/plain']]);
      expect(await measure(page)).toEqual(first);
    });
  }
}

test('T086 圖片寫入途中移除：寫入成功後出現提醒，主按鈕不動', async ({ page }) => {
  await allowClipboard(page);
  await page.addInitScript(() => {
    const original = OffscreenCanvas.prototype.convertToBlob;
    OffscreenCanvas.prototype.convertToBlob = async function (options) {
      await new Promise((resolve) => setTimeout(resolve, 1200));
      return original.call(this, options);
    };
  });
  await open(page, 'shot=ok&copyStep=image');
  const first = await measure(page);
  await byId(page, 'bp-copy').click();
  await byId(page, 'bp-shot-remove').click();
  await expect(byId(page, 'bp-copy')).toHaveText(LABELS.en.text);
  await expect(byId(page, 'bp-shot-clipboard-note')).toHaveCount(0);
  expect(await measure(page)).toEqual(first);
  await expect(byId(page, 'bp-shot-clipboard-note')).toHaveText(HELP.en.reminder);
  expect(await measure(page)).toEqual(first);
});

test('只用鍵盤開分頁：處理中與結束後按 Esc 都能關抽屜', async ({ page }) => {
  for (const phase of ['busy', 'done']) {
    await open(page, 'shot=ok&clipboard=none&copyStep=image&openTab=slow-fail');
    const button = byId(page, 'bp-copy');
    await button.focus();
    await page.keyboard.press('Enter');
    await expect(button).toBeDisabled();
    if (phase === 'done') {
      await expect(byId(page, 'bp-open-tab-error')).toBeVisible();
      await expect(button).toBeFocused();
    }
    await page.keyboard.press('Escape');
    await expect(byId(page, 'bp-state')).toHaveCount(0);
  }
});

test('改備註（Markdown 變了）：第二步回到「複製給 AI」', async ({ page }) => {
  await open(page, 'shot=ok&copyStep=image');
  await expect(byId(page, 'bp-copy')).toHaveText(LABELS.en.image);
  await byId(page, 'bp-note').fill('new note');
  await expect(byId(page, 'bp-copy')).toHaveText(LABELS.en.text);
});

test('0 個事件但有圖：可以複製', async ({ page }) => {
  await allowClipboard(page);
  await open(page, 'state=e2&shot=ok');
  await byId(page, 'bp-copy').click();
  await expect(byId(page, 'bp-copy')).toHaveText(LABELS.en.textCopied);
  await shoot(page, '9-e2-text-copied-en');
});
