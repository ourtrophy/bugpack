// T022 時間量測（每項 5 次，取中位數與最大值）
// - 擷取耗時：最壞情況緩衝（各分類灌超過配額、各欄位超過單筆上限）→ capture 鉤子 → 抽屜 bp-copy 可見
// - 大 body：頁面 fetch 3MB chunked（500／200）到 text() 完成，實驗組（Dashcam）vs 對照組（無擴充功能）
// - 大 body 擷取後的長度：手動錄製 rec:<tabId> 裡該筆的 responseBody
// - v1.1 截圖（T083）：有截圖、拍照逾時的擷取耗時，與開關抽屜 5 次後的 heap；用 <all_urls> 副本才拍得到圖
import { resolve } from 'node:path';
import { expect, test, type BrowserContext, type Page, type Worker } from '@playwright/test';
import type { RecState } from '../../src/services/storage.ts';
import { LIMITS, type NetworkEvent } from '../../src/types/index.ts';
import {
  createUserDataDir,
  getServiceWorker,
  launchWithExtension,
  makeAllUrlsExtension,
  removeUserDataDir,
  tabIdOf,
  waitForInstall,
} from '../e2e/fixtures.ts';
import {
  BIG_BODY_BYTES,
  MB,
  launchWithoutExtension,
  maxOf,
  median,
  perfMinutes,
  startPerfServer,
  writeResult,
  type PerfServer,
  type PerfWindow,
} from './perfServer.ts';

interface Hook {
  capture(tabId: number): Promise<void>;
  toggleManual(tabId: number): Promise<void>;
  getRec(tabId: number): Promise<RecState | undefined>;
}
type HookScope = { __bugpackTest: Hook };

const RUNS = 5;

/**
 * 非正式參數（快速版 PERF_MINUTES≠6）另存檔名，不覆蓋正式版 timing-*.json
 * （T022 審查遺留第 4 項；比照 memory.perf.ts 的 fileSuffix()）
 */
function fileSuffix(): string {
  const minutes = perfMinutes();
  return minutes !== 6 ? `-${minutes}min` : '';
}

const THRESHOLDS = {
  /** #5 */
  captureMedianMs: 1_000,
  captureMaxMs: 2_000,
  /** #7：實驗組比對照組多 ≤ max(50ms, 20%) */
  bigBodyExtraMs: 50,
  bigBodyExtraRatio: 0.2,
  /** #8 */
  bigBodyChars: LIMITS.failedBodyChars,
};

/** 長網址讓 stack 每行都超過單筆上限（512 字） */
const LONG_PAGE_PATH = `/storm?pad=${'q'.repeat(600)}`;

function timeFetch(page: Page, path: string): Promise<{ ms: number; status: number; length: number }> {
  return page.evaluate((p) => (window as unknown as PerfWindow).__perf.timeFetch(p), path);
}

function getRec(sw: Worker, tabId: number): Promise<RecState | null> {
  return sw.evaluate(
    async (id) => (await (self as unknown as HookScope).__bugpackTest.getRec(id)) ?? null,
    tabId,
  );
}

test('擷取耗時：最壞情況緩衝 → 抽屜 bp-copy 可見', async () => {
  const server = await startPerfServer();
  const dir = createUserDataDir();
  const context = await launchWithExtension(dir);
  try {
    const sw = await getServiceWorker(context);
    await waitForInstall(sw);
    const page = await context.newPage();
    const runs: number[] = [];
    let fullTextChars = 0;
    let truncatedMarks = 0;
    for (let i = 0; i < RUNS; i++) {
      // 每次重新載入：新文件＝新緩衝
      await page.goto(server.localUrl(LONG_PAGE_PATH));
      await expect(page.locator('h1')).toHaveText('BugPack perf storm');
      await page.evaluate(() => (window as unknown as PerfWindow).__perf.fillWorstCase());
      const tabId = await tabIdOf(sw, page);
      const t0 = Date.now();
      await sw.evaluate((id) => (self as unknown as HookScope).__bugpackTest.capture(id), tabId);
      await page.getByTestId('bp-copy').waitFor({ state: 'visible', timeout: 10_000 });
      runs.push(Date.now() - t0);
      if (i === 0) {
        // 計時外：確認輸出真的是大份量（避免量到空緩衝）
        await page.getByTestId('bp-fulltext').click();
        await expect(page.getByTestId('bp-pre')).toBeVisible();
        const text = await page.getByTestId('bp-pre').evaluate((pre) => pre.textContent ?? '');
        fullTextChars = text.length;
        truncatedMarks = text.split('(body truncated)').length - 1;
      }
    }
    const result = {
      measuredAt: new Date().toISOString(),
      runsMs: runs,
      medianMs: median(runs),
      maxMs: maxOf(runs),
      fullTextChars,
      truncatedMarks,
      thresholds: { medianMs: THRESHOLDS.captureMedianMs, maxMs: THRESHOLDS.captureMaxMs },
      pass: median(runs) <= THRESHOLDS.captureMedianMs && maxOf(runs) <= THRESHOLDS.captureMaxMs,
    };
    writeResult(`timing-capture${fileSuffix()}.json`, result);

    // 不是空緩衝：輸出夠大、有截斷標記
    expect.soft(fullTextChars, '最壞情況輸出字數').toBeGreaterThan(100_000);
    expect.soft(truncatedMarks, '截斷標記數').toBeGreaterThan(0);
    expect.soft(result.medianMs, '#5 擷取中位數').toBeLessThanOrEqual(THRESHOLDS.captureMedianMs);
    expect.soft(result.maxMs, '#5 擷取最大').toBeLessThanOrEqual(THRESHOLDS.captureMaxMs);
  } finally {
    await context.close();
    removeUserDataDir(dir);
    await server.close();
  }
});

// ─── v1.1 截圖（T083）：有截圖、拍照逾時、關抽屜後的記憶體 ───────────────

/** T083 量測產出目錄（不進版控） */
const SHOT_OUT_DIR = resolve(import.meta.dirname, '../../.claude/shots/t083');
/** 有截圖時量兩種畫面大小；1920×1080 另鋪雜訊底圖，讓圖片接近真實的大圖 */
const SHOT_SCREENS = [
  { name: '1280x720', viewport: { width: 1280, height: 720 }, texture: false },
  { name: '1920x1080-texture', viewport: { width: 1920, height: 1080 }, texture: true },
] as const;
const HEAP_CYCLES = 5;
/** 暖機後 5 次循環（關抽屜並 GC 後）的 heap 增長上限 */
const HEAP_GROWTH_BYTES = 1 * MB;
/** Chrome 每秒最多拍 2 次，也大於截圖沿用時間：每輪都重新拍 */
const SHOT_INTERVAL_MS = 600;

interface ShotRecord {
  /** captureVisibleTab 耗時；永不回覆時為 null */
  ms: number | null;
  /** data URL 長度 */
  chars: number;
}
type ShotScope = { __perfShots: ShotRecord[] };

/** 包住 SW 的 captureVisibleTab：記耗時與圖片大小（不留圖）；hang＝永不回覆，走到拍照逾時 */
async function spyShots(sw: Worker, hang: boolean): Promise<void> {
  await sw.evaluate((never) => {
    const raw = chrome.tabs.captureVisibleTab.bind(chrome.tabs) as (
      ...args: unknown[]
    ) => Promise<string>;
    const shots: ShotRecord[] = [];
    Object.assign(self, { __perfShots: shots });
    Object.assign(chrome.tabs, {
      captureVisibleTab: async (...args: unknown[]) => {
        const record: ShotRecord = { ms: null, chars: 0 };
        shots.push(record);
        if (never) return new Promise(() => {});
        const start = performance.now();
        const image = await raw(...args);
        record.ms = performance.now() - start;
        record.chars = image.length;
        return image;
      },
    });
  }, hang);
}

const readShots = (sw: Worker): Promise<ShotRecord[]> =>
  sw.evaluate(() => (self as unknown as ShotScope).__perfShots);

/** 鋪一張固定亂數的雜訊底圖（每格 2px），讓 JPEG 夠大 */
async function paintTexture(page: Page): Promise<void> {
  await page.evaluate(async () => {
    const canvas = document.createElement('canvas');
    canvas.width = Math.ceil(innerWidth / 2);
    canvas.height = Math.ceil(innerHeight / 2);
    const ctx = canvas.getContext('2d');
    if (!ctx) throw new Error('拿不到 2d context');
    const image = ctx.createImageData(canvas.width, canvas.height);
    let seed = 20261228;
    for (let i = 0; i < image.data.length; i += 4) {
      seed = (seed * 1103515245 + 12345) % 2147483648;
      const value = 96 + (seed >> 16) % 128;
      image.data.set([value, 255 - value, (value * 3) % 256, 255], i);
    }
    ctx.putImageData(image, 0, 0);
    canvas.style.cssText = 'position:fixed;inset:0;width:100vw;height:100vh;z-index:-1';
    document.body.append(canvas);
    // 等兩個畫面更新，底圖真的畫上去
    await new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done)));
  });
}

const screenInfo = (page: Page) =>
  page.evaluate(() => ({
    screen: `${screen.width}x${screen.height}`,
    viewport: `${innerWidth}x${innerHeight}`,
    devicePixelRatio,
  }));

/** 啟動可拍照的 <all_urls> 副本（只在系統暫存資料夾），用完一併清掉 */
async function withShotExtension(
  run: (tools: { context: BrowserContext; sw: Worker; server: PerfServer }) => Promise<void>,
): Promise<void> {
  const server = await startPerfServer();
  const extension = makeAllUrlsExtension();
  const dir = createUserDataDir();
  let context: BrowserContext | undefined;
  try {
    context = await launchWithExtension(dir, 'en', extension.path);
    const sw = await getServiceWorker(context);
    await waitForInstall(sw);
    await run({ context, sw, server });
  } finally {
    await context?.close();
    removeUserDataDir(dir);
    extension.remove();
    await server.close();
  }
}

/** 最壞情況緩衝擷取 RUNS 次，量到抽屜 bp-copy 可見；每次都確認截圖狀態符合預期 */
async function measureShotCaptures(
  sw: Worker,
  page: Page,
  url: string,
  options: { texture: boolean; expectImage: boolean },
) {
  const runs: number[] = [];
  let shotSize: string | null = null;
  let fullTextChars = 0;
  let screenInfoResult: Awaited<ReturnType<typeof screenInfo>> | null = null;
  for (let i = 0; i < RUNS; i++) {
    await page.goto(url);
    await expect(page.locator('h1')).toHaveText('BugPack perf storm');
    if (options.texture) await paintTexture(page);
    await page.evaluate(() => (window as unknown as PerfWindow).__perf.fillWorstCase());
    const tabId = await tabIdOf(sw, page);
    const t0 = Date.now();
    await sw.evaluate((id) => (self as unknown as HookScope).__bugpackTest.capture(id), tabId);
    await page.getByTestId('bp-copy').waitFor({ state: 'visible', timeout: 10_000 });
    runs.push(Date.now() - t0);

    // 以下計時外：確認每一輪真的有圖／真的逾時，避免量到別條路徑
    await expect(page.getByTestId('bp-shot')).toHaveAttribute(
      'data-status',
      options.expectImage ? 'ok' : 'failed',
    );
    if (options.expectImage) {
      const canvas = page.getByTestId('bp-shot-canvas');
      await expect(canvas).toHaveAttribute('data-shot-ready', 'true');
      shotSize = await canvas.evaluate((el) => `${el.dataset.shotWidth}x${el.dataset.shotHeight}`);
    }
    if (i === 0) {
      screenInfoResult = await screenInfo(page);
      await page.getByTestId('bp-fulltext').click();
      const text = await page.getByTestId('bp-pre').evaluate((pre) => pre.textContent ?? '');
      fullTextChars = text.length;
      expect(text.includes('**Screenshot**')).toBe(options.expectImage);
    }
  }
  const shots = await readShots(sw);
  expect(shots, '每輪各拍一次').toHaveLength(RUNS);
  return {
    runsMs: runs,
    medianMs: median(runs),
    maxMs: maxOf(runs),
    shotMs: shots.map((shot) => (shot.ms === null ? null : Math.round(shot.ms))),
    shotChars: shots.map((shot) => shot.chars),
    shotSize,
    ...screenInfoResult,
    fullTextChars,
  };
}

for (const { name, viewport, texture } of SHOT_SCREENS) {
  test(`有截圖（${name}）：最壞情況緩衝 → 抽屜 bp-copy 可見`, async () => {
    await withShotExtension(async ({ context, sw, server }) => {
      await spyShots(sw, false);
      const page = await context.newPage();
      await page.setViewportSize(viewport);
      const measured = await measureShotCaptures(sw, page, server.localUrl(LONG_PAGE_PATH), {
        texture,
        expectImage: true,
      });
      writeResult(
        `timing-shot-${name}${fileSuffix()}.json`,
        {
          measuredAt: new Date().toISOString(),
          ...measured,
          thresholds: { medianMs: THRESHOLDS.captureMedianMs, maxMs: THRESHOLDS.captureMaxMs },
        },
        SHOT_OUT_DIR,
      );
      expect.soft(measured.fullTextChars, '最壞情況輸出字數').toBeGreaterThan(100_000);
      expect.soft(measured.medianMs, '有截圖：中位數').toBeLessThanOrEqual(THRESHOLDS.captureMedianMs);
      expect.soft(measured.maxMs, '有截圖：最大').toBeLessThanOrEqual(THRESHOLDS.captureMaxMs);
    });
  });
}

test('拍照逾時：captureVisibleTab 永不回覆，抽屜仍在時限內出現', async () => {
  await withShotExtension(async ({ context, sw, server }) => {
    await spyShots(sw, true);
    const page = await context.newPage();
    const measured = await measureShotCaptures(sw, page, server.localUrl(LONG_PAGE_PATH), {
      texture: false,
      expectImage: false,
    });
    writeResult(
      `timing-shot-timeout${fileSuffix()}.json`,
      {
        measuredAt: new Date().toISOString(),
        ...measured,
        shotTimeoutMs: LIMITS.shotTimeoutMs,
        thresholds: { maxMs: THRESHOLDS.captureMaxMs },
      },
      SHOT_OUT_DIR,
    );
    // 真的等到逾時，不是提早失敗
    expect.soft(Math.min(...measured.runsMs), '等到拍照逾時').toBeGreaterThanOrEqual(LIMITS.shotTimeoutMs);
    expect.soft(measured.fullTextChars, '最壞情況輸出字數').toBeGreaterThan(100_000);
    expect.soft(measured.maxMs, '拍照逾時：最大').toBeLessThanOrEqual(THRESHOLDS.captureMaxMs);
  });
});

test('關抽屜後釋放截圖：暖機後開關 5 次的 heap 增長', async () => {
  await withShotExtension(async ({ context, sw, server }) => {
    await spyShots(sw, false);
    const page = await context.newPage();
    await page.goto(server.localUrl('/storm'));
    await paintTexture(page);
    const cdp = await context.newCDPSession(page);
    const heap = async () => {
      // 過了截圖沿用時間，關閉後不該再有人留著圖
      await page.waitForTimeout(SHOT_INTERVAL_MS);
      await cdp.send('HeapProfiler.collectGarbage');
      const usage = (await cdp.send('Runtime.getHeapUsage')) as {
        usedSize: number;
        backingStorageSize?: number;
      };
      return { usedBytes: usage.usedSize, backingBytes: usage.backingStorageSize ?? null };
    };

    const tabId = await tabIdOf(sw, page);
    // samples：[0] 第一次開抽屜之前、[1] 暖機一次之後（起算點，D003 第 30 項）、之後每次循環一筆
    const samples = [await heap()];
    let openBytes = 0;
    for (let i = 0; i <= HEAP_CYCLES; i++) {
      await sw.evaluate((id) => (self as unknown as HookScope).__bugpackTest.capture(id), tabId);
      await expect(page.getByTestId('bp-shot-canvas')).toHaveAttribute('data-shot-ready', 'true');
      // 最後一輪另量抽屜開著時：證明圖真的算在這個 heap 裡，量得到沒釋放的情況
      if (i === HEAP_CYCLES) openBytes = (await heap()).usedBytes;
      await page.keyboard.press('Escape');
      await expect(page.locator('bugpack-root aside')).toHaveCount(0);
      samples.push(await heap());
    }

    const shots = await readShots(sw);
    expect(shots, '暖機加 5 次循環，每次都重新拍').toHaveLength(HEAP_CYCLES + 1);
    const minChars = Math.min(...shots.map((shot) => shot.chars));
    const closedBytes = samples.at(-1)!.usedBytes;
    const growthBytes = closedBytes - samples[1]!.usedBytes;
    // 首次開抽屜的一次性成本（沒有圖也有）：只記錄，不斷言
    const warmupBytes = samples[1]!.usedBytes - samples[0]!.usedBytes;
    writeResult(
      'memory-shot-drawer.json',
      {
        measuredAt: new Date().toISOString(),
        cycles: HEAP_CYCLES,
        samples,
        growthMB: +(growthBytes / MB).toFixed(3),
        warmupMB: +(warmupBytes / MB).toFixed(3),
        openMinusClosedMB: +((openBytes - closedBytes) / MB).toFixed(3),
        shotChars: shots.map((shot) => shot.chars),
        ...(await screenInfo(page)),
        thresholdBytes: HEAP_GROWTH_BYTES,
      },
      SHOT_OUT_DIR,
    );
    // 前提：5 張圖都沒釋放的話一定超過門檻，而且開著時 heap 量得到圖
    expect(minChars * HEAP_CYCLES).toBeGreaterThan(HEAP_GROWTH_BYTES * 2);
    expect(openBytes - closedBytes, '抽屜開著時 heap 含圖').toBeGreaterThan(minChars * 0.9);
    expect(growthBytes, '暖機後開關 5 次的 heap 增長').toBeLessThanOrEqual(HEAP_GROWTH_BYTES);
  });
});

test('大 body：3MB chunked 讀取不被拖慢，擷取長度不超過單筆上限', async () => {
  const server = await startPerfServer();
  const expDir = createUserDataDir();
  const ctrlDir = createUserDataDir();
  const expContext = await launchWithExtension(expDir);
  const ctrlContext = await launchWithoutExtension(ctrlDir);
  try {
    const sw = await getServiceWorker(expContext);
    await waitForInstall(sw);
    const expPage = await expContext.newPage();
    const ctrlPage = await ctrlContext.newPage();
    await expPage.goto(server.localUrl('/storm'));
    await ctrlPage.goto(server.localUrl('/storm'));

    const paths = ['/big/500', '/big/200'] as const;
    const timing: Record<string, { experiment: number[]; control: number[] }> = {};
    for (const path of paths) {
      // 暖機一次（連線建立），不計
      await timeFetch(expPage, path);
      await timeFetch(ctrlPage, path);
      const experiment: number[] = [];
      const control: number[] = [];
      for (let i = 0; i < RUNS; i++) {
        // 交替先後，避免順序偏差
        const order = i % 2 === 0 ? (['exp', 'ctrl'] as const) : (['ctrl', 'exp'] as const);
        for (const who of order) {
          const r = await timeFetch(who === 'exp' ? expPage : ctrlPage, path);
          expect(r.length, `${path} 讀完整個 body`).toBe(BIG_BODY_BYTES);
          (who === 'exp' ? experiment : control).push(r.ms);
        }
      }
      timing[path] = { experiment, control };
    }

    const bigBody = paths.map((path) => {
      const { experiment, control } = timing[path]!;
      const expMedian = median(experiment);
      const ctrlMedian = median(control);
      const extraMs = expMedian - ctrlMedian;
      const allowedMs = Math.max(THRESHOLDS.bigBodyExtraMs, ctrlMedian * THRESHOLDS.bigBodyExtraRatio);
      return {
        path,
        experimentMs: experiment.map((ms) => +ms.toFixed(1)),
        controlMs: control.map((ms) => +ms.toFixed(1)),
        experimentMedianMs: +expMedian.toFixed(1),
        experimentMaxMs: +maxOf(experiment).toFixed(1),
        controlMedianMs: +ctrlMedian.toFixed(1),
        controlMaxMs: +maxOf(control).toFixed(1),
        extraMs: +extraMs.toFixed(1),
        allowedMs: +allowedMs.toFixed(1),
        pass: extraMs <= allowedMs,
      };
    });

    // #8：手動錄製（app.test）下 fetch 同樣的大 body，讀 rec:<tabId> 裡該筆的 body 長度
    const manualPage = await expContext.newPage();
    await manualPage.goto(server.testUrl('/storm'));
    const tabId = await tabIdOf(sw, manualPage);
    await sw.evaluate((id) => (self as unknown as HookScope).__bugpackTest.toggleManual(id), tabId);
    await expect.poll(async () => (await getRec(sw, tabId)) !== null).toBe(true);
    for (const path of paths) await timeFetch(manualPage, path);
    const findEvent = async (path: string): Promise<NetworkEvent | undefined> =>
      (await getRec(sw, tabId))?.events.find(
        (event): event is NetworkEvent => event.type === 'network' && event.url.endsWith(path),
      );
    // 等所有大 body 請求都進緩衝（T022 審查遺留第 2 項：原本只等 /big/500）
    await expect
      .poll(async () => (await Promise.all(paths.map(findEvent))).every((event) => event !== undefined), {
        timeout: 15_000,
      })
      .toBe(true);
    const captured = await Promise.all(
      paths.map(async (path) => {
        const event = await findEvent(path);
        return {
          path,
          found: event !== undefined,
          status: event?.status,
          isFailed: event?.isFailed,
          responseBodyChars: event?.responseBody?.length ?? null,
          bodyTruncated: event?.bodyTruncated ?? false,
          skippedReason: event?.skippedReason ?? null,
        };
      }),
    );

    const failed = captured.find((c) => c.path === '/big/500')!;
    const result = {
      measuredAt: new Date().toISOString(),
      bodyBytes: BIG_BODY_BYTES,
      runs: RUNS,
      timing: bigBody,
      captured,
      thresholds: {
        extraMs: `max(${THRESHOLDS.bigBodyExtraMs}ms, ${THRESHOLDS.bigBodyExtraRatio * 100}% of control median)`,
        bodyChars: THRESHOLDS.bigBodyChars,
      },
      pass: {
        timing: bigBody.every((b) => b.pass),
        capturedLength:
          failed.responseBodyChars !== null &&
          failed.responseBodyChars <= THRESHOLDS.bigBodyChars &&
          failed.bodyTruncated,
      },
    };
    writeResult(`timing-bigbody${fileSuffix()}.json`, result);

    for (const b of bigBody) {
      expect.soft(b.extraMs, `#7 ${b.path} 實驗組比對照組多（允許 ${b.allowedMs}ms）`).toBeLessThanOrEqual(
        b.allowedMs,
      );
    }
    expect.soft(failed.found, '#8 /big/500 有被記錄').toBe(true);
    expect.soft(failed.responseBodyChars ?? Number.POSITIVE_INFINITY, '#8 body 長度').toBeLessThanOrEqual(
      THRESHOLDS.bigBodyChars,
    );
    expect.soft(failed.bodyTruncated, '#8 有截斷標記').toBe(true);
  } finally {
    await expContext.close();
    await ctrlContext.close();
    removeUserDataDir(expDir);
    removeUserDataDir(ctrlDir);
    await server.close();
  }
});
