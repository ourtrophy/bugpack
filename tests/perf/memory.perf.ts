// T022 記憶體量測：事件風暴（取代 8 小時實測）下，擴充功能對頁面 heap 與 storage.session 的佔用
// - 實驗組：載入擴充功能；Dashcam 用 localhost、手動錄製用 app.test（先開始錄製）
// - 對照組：同一頁、同一串事件，不載入擴充功能；佔用＝實驗組 − 對照組（皆 GC 後）
// - 四組同時跑（各自一個瀏覽器、各自的 renderer），PERF_MINUTES=1 的快速版才能在 3 分鐘內跑完
// 鑑別力驗證用環境變數：PERF_CONTROL_WITH_EXTENSION=1（對照組也載入擴充功能，差值應約 0）、PERF_RATE=0（增長應約 0）
import { expect, test, type BrowserContext, type Page, type Worker } from '@playwright/test';
import type { RecState } from '../../src/services/storage.ts';
import {
  createUserDataDir,
  getServiceWorker,
  launchWithExtension,
  removeUserDataDir,
  tabIdOf,
  waitForInstall,
} from '../e2e/fixtures.ts';
import {
  MB,
  launchWithoutExtension,
  perfMinutes,
  perfRate,
  startPerfServer,
  writeResult,
  type PerfServer,
  type PerfWindow,
} from './perfServer.ts';

type Mode = 'dashcam' | 'manual';

interface ManualHook {
  capture(tabId: number): Promise<void>;
  toggleManual(tabId: number): Promise<void>;
  getRec(tabId: number): Promise<RecState | undefined>;
}
type HookScope = { __bugpackTest: ManualHook };

interface Sample {
  /** 風暴開始後的秒數（0＝開始前） */
  atSec: number;
  /** GC 後的 heap usedSize（位元組） */
  usedBytes: number;
  /** 手動錄製實驗組：rec:<tabId> 的 getBytesInUse */
  recBytes?: number;
}

interface GroupResult {
  label: string;
  mode: Mode;
  withExtension: boolean;
  samples: Sample[];
  /** 停止風暴、等請求與同步結束後的 GC 後 heap */
  finalBytes: number;
  finalRecBytes?: number;
  counts: ReturnType<PerfWindow['__perf']['counts']>;
  /** 擴充功能確實有在記錄（避免量測空轉）：手動＝rec 事件數；Dashcam＝擷取後抽屜出現 */
  recEvents?: number;
  drawerShown?: boolean;
}

const MINUTES = perfMinutes();
const RATE = perfRate();
const TOTAL_MS = MINUTES * 60_000;
const SAMPLE_MS = 30_000;
/**
 * #2／#3 增長的量法（D003 第 20 項）：
 * 實驗組的 heap 會隨 console.error 呼叫次數成長（每則約 2KB），約 1,000 則後持平，
 * 與 Chrome 主控台訊息保存上限（1,000 則）有關。T033 查明根因（console 包裝讀參數字串時 V8 就地攤平
 * 風暴頁的串接字串）並已修正，飽和前增長降到約 0.2MB；量法維持不變。
 * 所以增長改從「主控台保存飽和後」量：第 4 分鐘（SATURATED_SEC）取樣到結束（正式版 6 分鐘）。
 * 風暴不到 6 分鐘（例如快速版 PERF_MINUTES=1）涵蓋不到飽和後兩分鐘，增長只記錄、不斷言。
 */
const SATURATED_SEC = 240;
const GROWTH_ASSERTED = MINUTES * 60 >= SATURATED_SEC + 120;
/**
 * 飽和前增長（只記錄）：第 1 分鐘取樣（快速版取一半時間）到飽和點或結束。
 * 起點對齊取樣格線（SAMPLE_MS 的倍數，向下取整），且一定早於終點（T037）：
 * PERF_MINUTES 為 0.5／1／1.5／6 時分別是 [0,30]／[30,60]／[30,90]／[60,240]。
 */
const EARLY_END_SEC = Math.min(SATURATED_SEC, MINUTES * 60);
const SAMPLE_SEC = SAMPLE_MS / 1000;
const EARLY_START_SEC = Math.max(
  0,
  Math.min(
    Math.floor(Math.min(60, (MINUTES * 60) / 2) / SAMPLE_SEC) * SAMPLE_SEC,
    Math.ceil(EARLY_END_SEC / SAMPLE_SEC) * SAMPLE_SEC - SAMPLE_SEC,
  ),
);
/** 斷言用增長的起點：有涵蓋飽和就從第 4 分鐘，否則沿用飽和前的起點（只記錄） */
const BASELINE_SEC = GROWTH_ASSERTED ? SATURATED_SEC : EARLY_START_SEC;
/** 旁證增長的區間（秒）：風暴中→風暴中 */
const SIDE_GROWTH_WINDOW_SEC: readonly [number, number] = [SATURATED_SEC, 330];
const CONTROL_WITH_EXTENSION = process.env.PERF_CONTROL_WITH_EXTENSION === '1';

const THRESHOLDS = {
  /** #1／#3：擴充功能佔用（實驗 − 對照） */
  extensionBytes: 5 * MB,
  /** #2／#3：緩衝滿後的 heap 增長 */
  growthBytes: 1 * MB,
  /** #4：rec:<tabId> 大小 */
  recBytes: 5 * MB,
};

/** 非正式參數的結果另存檔名，不覆蓋正式量測 */
function fileSuffix(): string {
  let suffix = '';
  if (CONTROL_WITH_EXTENSION) suffix += '-ctrlext';
  if (RATE !== 30) suffix += `-rate${RATE}`;
  if (MINUTES !== 6) suffix += `-${MINUTES}min`;
  return suffix;
}

function sleepUntil(target: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, Math.max(0, target - Date.now())));
}

function stopStorm(page: Page): Promise<void> {
  return page.evaluate(() => (window as unknown as PerfWindow).__perf.stop());
}

async function runGroup(
  server: PerfServer,
  mode: Mode,
  withExtension: boolean,
  label: string,
): Promise<GroupResult> {
  const dir = createUserDataDir();
  const context: BrowserContext = withExtension
    ? await launchWithExtension(dir)
    : await launchWithoutExtension(dir);
  try {
    let sw: Worker | null = null;
    if (withExtension) {
      sw = await getServiceWorker(context);
      await waitForInstall(sw);
    }
    const page = await context.newPage();
    await page.goto(mode === 'dashcam' ? server.localUrl('/storm') : server.testUrl('/storm'));
    await expect(page.locator('h1')).toHaveText('BugPack perf storm');

    let tabId = -1;
    if (sw) {
      tabId = await tabIdOf(sw, page);
      if (mode === 'manual') {
        await sw.evaluate((id) => (self as unknown as HookScope).__bugpackTest.toggleManual(id), tabId);
        const worker = sw;
        await expect
          .poll(() =>
            worker.evaluate(
              async (id) => (await (self as unknown as HookScope).__bugpackTest.getRec(id)) !== undefined,
              tabId,
            ),
          )
          .toBe(true);
      }
    }

    const cdp = await context.newCDPSession(page);
    const heap = async (): Promise<number> => {
      await cdp.send('HeapProfiler.collectGarbage');
      const { usedSize } = await cdp.send('Runtime.getHeapUsage');
      return usedSize;
    };
    const recBytes = async (): Promise<number | undefined> => {
      if (!sw || mode !== 'manual') return undefined;
      return sw.evaluate((key) => chrome.storage.session.getBytesInUse(key), `rec:${tabId}`);
    };
    const sample = async (atSec: number): Promise<Sample> => {
      const usedBytes = await heap();
      const rec = await recBytes();
      return rec === undefined ? { atSec, usedBytes } : { atSec, usedBytes, recBytes: rec };
    };

    const samples: Sample[] = [await sample(0)];
    const t0 = Date.now();
    await page.evaluate((rate) => (window as unknown as PerfWindow).__perf.start(rate), RATE);
    for (let at = SAMPLE_MS; at < TOTAL_MS; at += SAMPLE_MS) {
      await sleepUntil(t0 + at);
      samples.push(await sample(at / 1000));
    }
    await sleepUntil(t0 + TOTAL_MS);
    await stopStorm(page);
    await page.evaluate(() => (window as unknown as PerfWindow).__perf.idle());
    // 背景讀 body、bridge 傳遞、手動錄製每秒同步都跑完
    await page.waitForTimeout(2_000);
    const finalBytes = await heap();
    const finalRecBytes = await recBytes();
    samples.push(
      finalRecBytes === undefined
        ? { atSec: TOTAL_MS / 1000, usedBytes: finalBytes }
        : { atSec: TOTAL_MS / 1000, usedBytes: finalBytes, recBytes: finalRecBytes },
    );
    const counts = await page.evaluate(() => (window as unknown as PerfWindow).__perf.counts());

    const result: GroupResult = { label, mode, withExtension, samples, finalBytes, counts };
    if (finalRecBytes !== undefined) result.finalRecBytes = finalRecBytes;
    // 量測結束後才確認擴充功能有在記錄（不影響上面的數字）
    if (sw && mode === 'manual') {
      const rec = await sw.evaluate(
        async (id) => (await (self as unknown as HookScope).__bugpackTest.getRec(id)) ?? null,
        tabId,
      );
      result.recEvents = rec?.events.length ?? 0;
    }
    if (sw && mode === 'dashcam') {
      await sw.evaluate((id) => (self as unknown as HookScope).__bugpackTest.capture(id), tabId);
      result.drawerShown = await page
        .getByTestId('bp-copy')
        .waitFor({ state: 'visible', timeout: 15_000 })
        .then(() => true)
        .catch(() => false);
    }
    return result;
  } finally {
    await context.close();
    removeUserDataDir(dir);
  }
}

function sampleAt(group: GroupResult, atSec: number): Sample {
  const found = group.samples.find((s) => s.atSec === atSec);
  if (!found) throw new Error(`${group.label} 沒有 ${atSec} 秒的取樣`);
  return found;
}

function summarize(mode: Mode, experiment: GroupResult, control: GroupResult) {
  const extensionBytes = experiment.finalBytes - control.finalBytes;
  const growthBytes = experiment.finalBytes - sampleAt(experiment, BASELINE_SEC).usedBytes;
  const controlGrowthBytes = control.finalBytes - sampleAt(control, BASELINE_SEC).usedBytes;
  // 飽和前增長（只記錄，D003 第 20 項）
  const earlyGrowthBytes =
    sampleAt(experiment, EARLY_END_SEC).usedBytes - sampleAt(experiment, EARLY_START_SEC).usedBytes;
  const controlEarlyGrowthBytes =
    sampleAt(control, EARLY_END_SEC).usedBytes - sampleAt(control, EARLY_START_SEC).usedBytes;
  // 旁證（只記錄不斷言，T022 審查遺留第 5 項）：240→330 秒，起終點都在風暴中（同狀態），
  // 不像 growthBytes 的終點在停止風暴、閒置後。正式版 6 分鐘才有這兩個取樣點，否則 null
  const sideWindow = SIDE_GROWTH_WINDOW_SEC;
  const hasSide = sideWindow.every((sec) => experiment.samples.some((s) => s.atSec === sec));
  const sideGrowthBytes = hasSide
    ? sampleAt(experiment, sideWindow[1]).usedBytes - sampleAt(experiment, sideWindow[0]).usedBytes
    : null;
  const controlSideGrowthBytes = hasSide
    ? sampleAt(control, sideWindow[1]).usedBytes - sampleAt(control, sideWindow[0]).usedBytes
    : null;
  const recSamples = experiment.samples.flatMap((s) => (s.recBytes === undefined ? [] : [s.recBytes]));
  const maxRecBytes = recSamples.length > 0 ? Math.max(...recSamples) : undefined;
  return {
    mode,
    measuredAt: new Date().toISOString(),
    minutes: MINUTES,
    ratePerSec: RATE,
    sampleEverySec: SAMPLE_SEC,
    baselineSec: BASELINE_SEC,
    /** false＝風暴不到 6 分鐘，沒涵蓋主控台保存飽和後，增長只記錄不斷言 */
    growthAsserted: GROWTH_ASSERTED,
    controlWithExtension: CONTROL_WITH_EXTENSION,
    extensionBytes,
    extensionMB: +(extensionBytes / MB).toFixed(3),
    growthBytes,
    growthMB: +(growthBytes / MB).toFixed(3),
    controlGrowthBytes,
    earlyGrowthWindowSec: [EARLY_START_SEC, EARLY_END_SEC],
    earlyGrowthBytes,
    earlyGrowthMB: +(earlyGrowthBytes / MB).toFixed(3),
    controlEarlyGrowthBytes,
    sideGrowthWindowSec: sideWindow,
    sideGrowthBytes,
    sideGrowthMB: sideGrowthBytes === null ? null : +(sideGrowthBytes / MB).toFixed(3),
    controlSideGrowthBytes,
    ...(maxRecBytes !== undefined ? { maxRecBytes, maxRecMB: +(maxRecBytes / MB).toFixed(3) } : {}),
    thresholds: THRESHOLDS,
    pass: {
      extension: extensionBytes <= THRESHOLDS.extensionBytes,
      // 快速版沒涵蓋飽和後、增長不斷言：記 null，不寫看似達標的 true／false（T022 審查遺留第 3 項）
      growth: GROWTH_ASSERTED ? growthBytes <= THRESHOLDS.growthBytes : null,
      ...(maxRecBytes !== undefined ? { rec: maxRecBytes <= THRESHOLDS.recBytes } : {}),
    },
    experiment,
    control,
  };
}

test('記憶體：Dashcam 與手動錄製事件風暴（實驗組＋對照組同時跑）', async () => {
  const server = await startPerfServer();
  try {
    const [dashExp, dashCtrl, manualExp, manualCtrl] = await Promise.all([
      runGroup(server, 'dashcam', true, 'dashcam-experiment'),
      runGroup(server, 'dashcam', CONTROL_WITH_EXTENSION, 'dashcam-control'),
      runGroup(server, 'manual', true, 'manual-experiment'),
      runGroup(server, 'manual', CONTROL_WITH_EXTENSION, 'manual-control'),
    ]);
    const dashcam = summarize('dashcam', dashExp, dashCtrl);
    const manual = summarize('manual', manualExp, manualCtrl);
    const suffix = fileSuffix();
    writeResult(`memory-dashcam${suffix}.json`, dashcam);
    writeResult(`memory-manual${suffix}.json`, manual);

    // 量測沒有空轉：有產生事件、擴充功能確實在記錄
    if (RATE > 0) {
      for (const group of [dashExp, dashCtrl, manualExp, manualCtrl]) {
        expect.soft(group.counts.total, `${group.label} 產生的事件數`).toBeGreaterThan(0);
      }
      expect.soft(dashExp.drawerShown, 'Dashcam 實驗組擷取後抽屜出現').toBe(true);
      expect.soft(manualExp.recEvents ?? 0, '手動錄製實驗組 rec 事件數').toBeGreaterThan(0);
    }

    // #1、#3 佔用：任何長度都斷言
    expect.soft(dashcam.extensionBytes, '#1 Dashcam 擴充功能佔用').toBeLessThanOrEqual(THRESHOLDS.extensionBytes);
    expect.soft(manual.extensionBytes, '#3 手動錄製擴充功能佔用').toBeLessThanOrEqual(THRESHOLDS.extensionBytes);
    // #2、#3 增長：只在涵蓋主控台保存飽和後（第 4～6 分鐘）時斷言；快速版只記錄在 JSON
    if (GROWTH_ASSERTED) {
      expect.soft(dashcam.growthBytes, '#2 Dashcam 飽和後 heap 增長').toBeLessThanOrEqual(THRESHOLDS.growthBytes);
      expect.soft(manual.growthBytes, '#3 手動錄製飽和後 heap 增長').toBeLessThanOrEqual(THRESHOLDS.growthBytes);
    }
    // #4：rec:<tabId> 大小
    expect.soft(manual.maxRecBytes, '#4 rec:<tabId> 有取樣').toBeDefined();
    expect.soft(manual.maxRecBytes ?? Number.POSITIVE_INFINITY, '#4 rec:<tabId> 最大').toBeLessThanOrEqual(
      THRESHOLDS.recBytes,
    );
  } finally {
    await server.close();
  }
});
