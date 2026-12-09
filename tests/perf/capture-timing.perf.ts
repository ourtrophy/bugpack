// T022 時間量測（每項 5 次，取中位數與最大值）
// - 擷取耗時：最壞情況緩衝（各分類灌超過配額、各欄位超過單筆上限）→ capture 鉤子 → 抽屜 bp-copy 可見
// - 大 body：頁面 fetch 3MB chunked（500／200）到 text() 完成，實驗組（Dashcam）vs 對照組（無擴充功能）
// - 大 body 擷取後的長度：手動錄製 rec:<tabId> 裡該筆的 responseBody
import { expect, test, type Page, type Worker } from '@playwright/test';
import type { RecState } from '../../src/services/storage.ts';
import { LIMITS, type NetworkEvent } from '../../src/types/index.ts';
import {
  createUserDataDir,
  getServiceWorker,
  launchWithExtension,
  removeUserDataDir,
  tabIdOf,
  waitForInstall,
} from '../e2e/fixtures.ts';
import {
  BIG_BODY_BYTES,
  launchWithoutExtension,
  maxOf,
  median,
  perfMinutes,
  startPerfServer,
  writeResult,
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
