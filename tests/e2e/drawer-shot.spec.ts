// 抽屜截圖列與放大檢視層 E2E（T077）：真實 Chromium 對 playground
// 截圖存 .claude/shots/t077/（可用 BP_SHOTS_DIR 覆寫）
import { mkdirSync } from 'node:fs';
import { resolve } from 'node:path';
import { expect, test, type Page } from '@playwright/test';
import { createServer, type ViteDevServer } from 'vite';

const repoRoot = resolve(import.meta.dirname, '../..');
const shotsDir = process.env.BP_SHOTS_DIR ?? resolve(repoRoot, '.claude/shots/t077');
const VIEWPORT = { width: 1280, height: 800 };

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

test.use({ viewport: VIEWPORT });

const byId = (page: Page, id: string) => page.locator(`[data-testid="${id}"]`);

async function open(page: Page, query: string): Promise<void> {
  await page.goto(`${baseUrl}/src/dev/drawer-playground.html?${query}`);
  await byId(page, 'bp-shot').waitFor();
  await page.waitForFunction(() => {
    const aside = document
      .querySelector('bugpack-root')
      ?.shadowRoot?.querySelector('[data-testid="bp-state"]');
    return !!aside && aside.getAnimations().every((a) => a.playState === 'finished');
  });
}

/** 等縮圖畫好 */
async function openReady(page: Page, query: string): Promise<void> {
  await open(page, query);
  await byId(page, 'bp-shot').locator('[data-shot-ready="true"]').waitFor();
}

async function openViewer(page: Page): Promise<void> {
  await byId(page, 'bp-shot-thumb').click();
  await byId(page, 'bp-shot-viewer').locator('[data-shot-ready="true"]').waitFor();
  await page.waitForFunction(() => {
    const viewer = document
      .querySelector('bugpack-root')
      ?.shadowRoot?.querySelector('[data-testid="bp-shot-viewer"]');
    return !!viewer && viewer.getAnimations().every((a) => a.playState === 'finished');
  });
}

function shotCalls(page: Page): Promise<string[]> {
  return page.evaluate(
    () =>
      (window as unknown as { __BP_PLAYGROUND__: { shotCalls: string[] } }).__BP_PLAYGROUND__
        .shotCalls,
  );
}

/** 目前焦點元素的 data-testid */
function focused(page: Page): Promise<string | undefined> {
  return page.evaluate(
    () =>
      (document.querySelector('bugpack-root')?.shadowRoot?.activeElement as HTMLElement | null)
        ?.dataset.testid,
  );
}

/** 從 document 遞迴走訪所有 open shadow root：元素數、canvas／img、含圖片資料的屬性 */
function scanOpenRoots(page: Page) {
  return page.evaluate(() => {
    const found = { elements: 0, images: [] as string[], leaks: [] as string[] };
    const walk = (node: Document | ShadowRoot) => {
      for (const el of node.querySelectorAll('*')) {
        found.elements += 1;
        if (['CANVAS', 'IMG'].includes(el.tagName.toUpperCase())) found.images.push(el.tagName);
        for (const attr of el.attributes) {
          if (attr.value.includes('data:image')) found.leaks.push(`${el.tagName}.${attr.name}`);
        }
        if (el.shadowRoot) walk(el.shadowRoot);
      }
    };
    walk(document);
    return found;
  });
}

for (const lang of ['en', 'zh_TW']) {
  for (const state of ['ok', 'nav', 'removed', 'failed', 'other-site']) {
    test(`截圖：${state}（${lang}），沒有水平溢出`, async ({ page }) => {
      const query = `shot=${state}&lang=${lang}`;
      if (state === 'ok' || state === 'nav') await openReady(page, query);
      else await open(page, query);
      const overflow = await byId(page, 'bp-shot').evaluate(
        (el) => el.scrollWidth - el.clientWidth,
      );
      expect(overflow).toBeLessThanOrEqual(0);
      await page.screenshot({ path: resolve(shotsDir, `${state}-${lang}.png`) });
    });
  }

  test(`檢視層與首次提示截圖（${lang}）`, async ({ page }) => {
    await openReady(page, `shot=ok&tip=1&lang=${lang}`);
    await page.screenshot({ path: resolve(shotsDir, `tip-${lang}.png`) });
    await openViewer(page);
    await page.screenshot({ path: resolve(shotsDir, `viewer-fit-${lang}.png`) });
    await byId(page, 'bp-shot-viewer-image').click();
    await page.screenshot({ path: resolve(shotsDir, `viewer-full-${lang}.png`) });
  });
}

for (const [kind, lang] of [
  ['ok', 'en'],
  ['ok', 'zh_TW'],
  ['nav', 'en'],
] as const) {
  for (const width of [1280, 320]) {
    test(`移除前後同高、下方卡片不位移（${kind}、${lang}、${width}px）`, async ({ page }) => {
      await page.setViewportSize({ width, height: 800 });
      await openReady(page, `shot=${kind}&lang=${lang}`);
      const measure = async () => ({
        row: (await byId(page, 'bp-shot').boundingBox())!.height,
        below: (await byId(page, 'bp-summary').boundingBox())!.y,
      });
      const before = await measure();
      // 英文的換頁後標題在 420px 會折成兩行、比 94px 高，靠移除前記下的高度維持不變
      if (width === 1280 && kind === 'ok') expect(before.row).toBe(94);
      await byId(page, 'bp-shot-remove').click();
      await expect(byId(page, 'bp-shot')).toHaveAttribute('data-status', 'removed');
      expect(await measure()).toEqual(before);
      await byId(page, 'bp-shot-restore').click();
      await expect(byId(page, 'bp-shot')).toHaveAttribute('data-status', 'ok');
      expect(await measure()).toEqual(before);
      expect(await shotCalls(page)).toEqual(['remove', 'restore']);
    });
  }
}

test('直接以已移除狀態開啟，高度也和有圖時相同', async ({ page }) => {
  await open(page, 'shot=removed');
  expect((await byId(page, 'bp-shot').boundingBox())!.height).toBe(94);
});

for (const variant of ['drawer', 'page']) {
  test(`檢視層蓋滿視窗；符合視窗 → 100% 可捲到四個角（${variant}）`, async ({ page }) => {
    await openReady(page, `shot=ok&variant=${variant}`);
    await openViewer(page);
    expect(await byId(page, 'bp-shot-viewer').boundingBox()).toEqual({ x: 0, y: 0, ...VIEWPORT });

    const viewer = byId(page, 'bp-shot-viewer');
    const image = byId(page, 'bp-shot-viewer-image');
    const stage = byId(page, 'bp-shot-stage');
    const scrollRange = () =>
      stage.evaluate((el) => [el.scrollWidth - el.clientWidth, el.scrollHeight - el.clientHeight]);

    // 符合視窗：完整可見、比例不變、沒有捲軸
    await expect(viewer).toHaveAttribute('data-shot-zoom', 'fit');
    const fit = (await image.boundingBox())!;
    const stageBox = (await stage.boundingBox())!;
    expect(fit.width / fit.height).toBeCloseTo(1920 / 1200, 2);
    expect(fit.x).toBeGreaterThanOrEqual(stageBox.x);
    expect(fit.y).toBeGreaterThanOrEqual(stageBox.y);
    expect(fit.y + fit.height).toBeLessThanOrEqual(stageBox.y + stageBox.height);
    expect(await scrollRange()).toEqual([0, 0]);

    await image.click();
    await expect(viewer).toHaveAttribute('data-shot-zoom', 'full');
    const full = (await image.boundingBox())!;
    expect([full.width, full.height]).toEqual([1920, 1200]);
    // 捲到最左上：上緣與左緣看得到；捲到最右下：下緣與右緣看得到
    await stage.evaluate((el) => el.scrollTo(0, 0));
    const start = (await image.boundingBox())!;
    expect(start.x).toBeGreaterThanOrEqual(stageBox.x);
    expect(start.y).toBeGreaterThanOrEqual(stageBox.y);
    await stage.evaluate((el) => el.scrollTo(el.scrollWidth, el.scrollHeight));
    const end = (await image.boundingBox())!;
    expect(end.x + end.width).toBeLessThanOrEqual(stageBox.x + stageBox.width);
    expect(end.y + end.height).toBeLessThanOrEqual(stageBox.y + stageBox.height);

    await image.click();
    await expect(viewer).toHaveAttribute('data-shot-zoom', 'fit');
    expect(await image.boundingBox()).toEqual(fit);
  });
}

test('page 版：Esc 關檢視層，再按一次抽屜還在', async ({ page }) => {
  await openReady(page, 'shot=ok&variant=page');
  await openViewer(page);
  await page.keyboard.press('Escape');
  await expect(byId(page, 'bp-shot-viewer')).toHaveCount(0);
  await page.keyboard.press('Escape');
  await expect(byId(page, 'bp-state')).toHaveCount(1);
});

test('只用鍵盤：放大、焦點困在層內、Esc、移除、復原、關抽屜', async ({ page }) => {
  await openReady(page, 'shot=ok');
  // 從抽屜本體一路 Tab 到縮圖
  for (let i = 0; i < 10 && (await focused(page)) !== 'bp-shot-thumb'; i++) {
    await page.keyboard.press('Tab');
  }
  expect(await focused(page)).toBe('bp-shot-thumb');

  await page.keyboard.press('Enter');
  await byId(page, 'bp-shot-viewer').locator('[data-shot-ready="true"]').waitFor();
  expect(await focused(page)).toBe('bp-shot-viewer-close');
  const visited: (string | undefined)[] = [];
  for (let i = 0; i < 3; i++) {
    await page.keyboard.press('Tab');
    visited.push(await focused(page));
  }
  expect(visited).toEqual([
    'bp-shot-viewer-image',
    'bp-shot-viewer-remove',
    'bp-shot-viewer-close',
  ]);
  await page.keyboard.press('Shift+Tab');
  await page.keyboard.press('Shift+Tab');
  expect(await focused(page)).toBe('bp-shot-viewer-image');
  await page.keyboard.press('Enter');
  await expect(byId(page, 'bp-shot-viewer')).toHaveAttribute('data-shot-zoom', 'full');

  await page.keyboard.press('Escape');
  await expect(byId(page, 'bp-shot-viewer')).toHaveCount(0);
  expect(await focused(page)).toBe('bp-shot-thumb');

  // 列上的移除與復原
  await page.keyboard.press('Tab');
  await page.keyboard.press('Enter');
  expect(await focused(page)).toBe('bp-shot-restore');
  await page.keyboard.press('Enter');
  expect(await focused(page)).toBe('bp-shot-remove');

  // 檢視層內的移除
  await page.keyboard.press('Shift+Tab');
  await page.keyboard.press('Enter');
  await page.keyboard.press('Shift+Tab');
  expect(await focused(page)).toBe('bp-shot-viewer-remove');
  await page.keyboard.press('Enter');
  await expect(byId(page, 'bp-shot-viewer')).toHaveCount(0);
  expect(await focused(page)).toBe('bp-shot-restore');
  expect(await shotCalls(page)).toEqual(['remove', 'restore', 'remove']);

  await page.keyboard.press('Escape');
  await expect(byId(page, 'bp-state')).toHaveCount(0);
});

test('滑鼠點工具列空白處後，Esc 仍只關檢視層', async ({ page }) => {
  await openReady(page, 'shot=ok');
  await openViewer(page);
  await page.mouse.click(VIEWPORT.width / 2, 24);
  await page.keyboard.press('Escape');
  await expect(byId(page, 'bp-shot-viewer')).toHaveCount(0);
  await expect(byId(page, 'bp-state')).toHaveCount(1);
});

test('走訪所有 open shadow root：沒有 canvas、img，屬性不含圖片資料', async ({ page }) => {
  await openReady(page, 'shot=ok');
  await openViewer(page);
  const found = await scanOpenRoots(page);
  // 確認真的走進抽屜與檢視層了
  expect(found.elements).toBeGreaterThan(80);
  expect(await page.locator('[data-shot-ready="true"]').count()).toBe(2);
  expect(found.images).toEqual([]);
  expect(found.leaks).toEqual([]);
});

test('網頁監看新節點並搶先 attachShadow：一律丟錯、取不到 root', async ({ page }) => {
  await page.addInitScript(() => {
    const results: { error: string | null; root: boolean }[] = [];
    (window as unknown as { __grab: typeof results }).__grab = results;
    const grab = (el: Element) => {
      if ((el as HTMLElement).dataset?.testid !== 'bp-shot-canvas') return;
      let error: string | null = null;
      try {
        el.attachShadow({ mode: 'open' });
      } catch (e) {
        error = (e as DOMException).name;
      }
      results.push({ error, root: el.shadowRoot !== null });
    };
    const watch = (target: Node) =>
      new MutationObserver((records) => {
        for (const node of records.flatMap((r) => [...r.addedNodes])) {
          if (!(node instanceof Element)) continue;
          for (const el of [node, ...node.querySelectorAll('*')]) {
            grab(el);
            if (el.shadowRoot) watch(el.shadowRoot);
          }
        }
      }).observe(target, { childList: true, subtree: true });
    watch(document);
    // 抽屜的 open root 可能在同一輪就填好內容：建立時就開始監看
    const original = Element.prototype.attachShadow;
    Element.prototype.attachShadow = function (init) {
      const root = original.call(this, init);
      if (init.mode === 'open') watch(root);
      return root;
    };
  });
  await openReady(page, 'shot=ok');
  await openViewer(page);
  const results = await page.evaluate(
    () => (window as unknown as { __grab: { error: string | null; root: boolean }[] }).__grab,
  );
  expect(results.length).toBeGreaterThanOrEqual(2);
  for (const result of results) expect(result).toEqual({ error: 'NotSupportedError', root: false });
});

test('建立 closed root 失敗：降為「沒拍到」，沒有 canvas 外流', async ({ page }) => {
  await page.addInitScript(() => {
    const original = Element.prototype.attachShadow;
    Element.prototype.attachShadow = function (init) {
      if (init.mode === 'closed') throw new DOMException('blocked', 'NotSupportedError');
      return original.call(this, init);
    };
  });
  await open(page, 'shot=ok');
  await expect(byId(page, 'bp-shot')).toHaveAttribute('data-status', 'failed');
  expect(await shotCalls(page)).toEqual(['decode-error:shot-1']);
  expect((await scanOpenRoots(page)).images).toEqual([]);
});

test('壞掉的 dataUrl：回報 1 次並降為「沒拍到」', async ({ page }) => {
  await open(page, 'shot=broken');
  await expect(byId(page, 'bp-shot')).toHaveAttribute('data-status', 'failed');
  await expect(byId(page, 'bp-shot')).toHaveText(
    "No screenshot this time. The text isn't affected.",
  );
  expect(await shotCalls(page)).toEqual(['decode-error:shot-1']);
});

for (const shape of ['wide', 'tall']) {
  test(`${shape} 的圖：縮圖完整顯示不裁切`, async ({ page }) => {
    await openReady(page, `shot=${shape}`);
    // closed root 讀不到像素，改拍縮圖再數四角的紅色標記
    const png = await byId(page, 'bp-shot-thumb').screenshot({
      path: resolve(shotsDir, `thumb-${shape}.png`),
    });
    const box = await page.evaluate(async (b64) => {
      const bytes = Uint8Array.from(atob(b64), (c) => c.charCodeAt(0));
      const bitmap = await createImageBitmap(new Blob([bytes], { type: 'image/png' }));
      const canvas = new OffscreenCanvas(bitmap.width, bitmap.height);
      const ctx = canvas.getContext('2d')!;
      ctx.drawImage(bitmap, 0, 0);
      const { data } = ctx.getImageData(0, 0, bitmap.width, bitmap.height);
      const at = (x: number, y: number) => {
        const i = (y * bitmap.width + x) * 4;
        return [data[i], data[i + 1], data[i + 2]];
      };
      const midX = Math.floor(bitmap.width / 2);
      const midY = Math.floor(bitmap.height / 2);
      return { top: at(midX, 3), left: at(3, midY), width: bitmap.width, height: bitmap.height };
    }, png.toString('base64'));
    expect([box.width, box.height]).toEqual([96, 60]);
    // 寬圖上緣、高圖左緣必須是留白底色 #e2e8f0；裁切填滿時這裡會是圖
    expect(shape === 'wide' ? box.top : box.left).toEqual([226, 232, 240]);
  });
}

test('窄視窗 320px：檢視層兩顆按鈕都在畫面內', async ({ page }) => {
  await page.setViewportSize({ width: 320, height: 640 });
  await openReady(page, 'shot=nav');
  await openViewer(page);
  for (const id of ['bp-shot-viewer-remove', 'bp-shot-viewer-close']) {
    const box = (await byId(page, id).boundingBox())!;
    expect(box.x).toBeGreaterThanOrEqual(0);
    expect(box.x + box.width).toBeLessThanOrEqual(320);
  }
});

test('減少動態：檢視層沒有動畫且不透明', async ({ page }) => {
  await page.emulateMedia({ reducedMotion: 'reduce' });
  await openReady(page, 'shot=ok');
  await openViewer(page);
  const style = await byId(page, 'bp-shot-viewer').evaluate((el) => {
    const { animationName, opacity } = getComputedStyle(el);
    return { animationName, opacity };
  });
  expect(style).toEqual({ animationName: 'none', opacity: '1' });
});
