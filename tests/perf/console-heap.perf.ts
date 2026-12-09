// T033 console 包裝的 heap 增長根因調查（只在 PERF_CONSOLE_HEAP=1 時執行，不拉長 npm run test:perf）
// 風暴頁只發 console.error（每秒 6 則），實驗組（載入擴充功能、Dashcam 網域）與對照組（不載入）同時跑，
// 到約 900 則（主控台保存上限 1,000 則之前）停止，比較 GC 後 heap 增長：
//   perCallBytes = (實驗組增長 − 對照組增長) / 則數
// 環境變數：
//   PERF_CONSOLE_VARIANT  參數字串變體：concat（現行寫法，預設）／flat（已攤平）／literal（每次同一字串）／
//                         sharedpad（串接、2KB 部分共用）／uniquepad（串接、2KB 部分每則新的平面字串）／
//                         short（約 20 字短訊息）
//   PERF_CONSOLE_SECONDS  風暴秒數（預設 150 ＝ 900 則）
//   PERF_CONSOLE_SNAPSHOT=1  另在約 300 則與結束時各取 heap snapshot（.claude/shots/t033/，不 commit），輸出比對摘要
//   PERF_CONSOLE_TAG      結果檔名額外後綴（例如暫改 src 的診斷：-noRecord）
// 執行：$env:PERF_CONSOLE_HEAP='1'; npx playwright test --config playwright.perf.config.ts console-heap
import { createWriteStream } from 'node:fs';
import { mkdir, readFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { expect, test, type BrowserContext, type CDPSession, type Page } from '@playwright/test';
import {
  createUserDataDir,
  getServiceWorker,
  launchWithExtension,
  removeUserDataDir,
  waitForInstall,
} from '../e2e/fixtures.ts';
import {
  CONSOLE_VARIANTS,
  launchWithoutExtension,
  startPerfServer,
  writeResult,
  type ConsoleVariant,
  type PerfServer,
  type PerfWindow,
} from './perfServer.ts';

const ENABLED = process.env.PERF_CONSOLE_HEAP === '1';
const RATE = 6;
const SECONDS = Number(process.env.PERF_CONSOLE_SECONDS ?? '150');
const SNAPSHOT = process.env.PERF_CONSOLE_SNAPSHOT === '1';
const TAG = process.env.PERF_CONSOLE_TAG ?? '';
const OUT_DIR = resolve(import.meta.dirname, '../../.claude/shots/t033');
/** 第一張 snapshot 的時間點（約 300 則） */
const FIRST_SNAPSHOT_SEC = 50;

function consoleVariant(): ConsoleVariant {
  const raw = process.env.PERF_CONSOLE_VARIANT ?? 'concat';
  if (!(CONSOLE_VARIANTS as readonly string[]).includes(raw)) {
    throw new Error(`PERF_CONSOLE_VARIANT 需為 ${CONSOLE_VARIANTS.join('／')}，收到 ${raw}`);
  }
  return raw as ConsoleVariant;
}

// ── heap snapshot：取檔與摘要 ──

async function takeSnapshot(cdp: CDPSession, file: string): Promise<void> {
  await mkdir(OUT_DIR, { recursive: true });
  const stream = createWriteStream(file, 'utf8');
  const onChunk = ({ chunk }: { chunk: string }): void => {
    stream.write(chunk);
  };
  cdp.on('HeapProfiler.addHeapSnapshotChunk', onChunk);
  try {
    await cdp.send('HeapProfiler.takeHeapSnapshot', { reportProgress: false });
  } finally {
    cdp.off('HeapProfiler.addHeapSnapshotChunk', onChunk);
    await new Promise<void>((done) => stream.end(done));
  }
}

interface SnapshotJson {
  snapshot: {
    meta: {
      node_fields: string[];
      node_types: [string[], ...unknown[]];
      edge_fields: string[];
      edge_types: [string[], ...unknown[]];
    };
  };
  nodes: number[];
  edges: number[];
  strings: string[];
}

interface Bucket {
  count: number;
  selfSize: number;
}

export interface SnapshotSummary {
  totalSelfSize: number;
  /** 依「節點類型:名稱」彙總（字串類只分風暴訊息／其他） */
  byKind: Record<string, Bucket>;
  /** 內容以 storm error 開頭或全是 e 的字串類節點：類型、大小、直接持有者（類型:名稱／邊類型） */
  storm: {
    byType: Record<string, Bucket>;
    retainers: Record<string, number>;
  };
}

const STRING_TYPES = new Set(['string', 'concatenated string', 'sliced string']);

function isStormText(name: string): boolean {
  return name.startsWith('storm error') || name.startsWith('eeeeeeeeeeeeeeee');
}

export async function summarizeSnapshot(file: string): Promise<SnapshotSummary> {
  const data = JSON.parse(await readFile(file, 'utf8')) as SnapshotJson;
  const { meta } = data.snapshot;
  const nodeFieldCount = meta.node_fields.length;
  const edgeFieldCount = meta.edge_fields.length;
  const typeOffset = meta.node_fields.indexOf('type');
  const nameOffset = meta.node_fields.indexOf('name');
  const sizeOffset = meta.node_fields.indexOf('self_size');
  const edgeCountOffset = meta.node_fields.indexOf('edge_count');
  const edgeTypeOffset = meta.edge_fields.indexOf('type');
  const edgeToOffset = meta.edge_fields.indexOf('to_node');
  const nodeTypes = meta.node_types[0];
  const edgeTypes = meta.edge_types[0];
  const { nodes, edges, strings } = data;

  const kindOf = (nodeIndex: number): { type: string; name: string } => {
    const type = nodeTypes[nodes[nodeIndex + typeOffset]!] ?? '?';
    const raw = strings[nodes[nodeIndex + nameOffset]!] ?? '';
    return { type, name: raw };
  };
  // 字串類不依內容分組（每則內容都不同），改依「是否風暴訊息」分組
  const label = (type: string, name: string): string =>
    STRING_TYPES.has(type) ? `${type}:${isStormText(name) ? '(storm)' : '(other)'}` : `${type}:${name.slice(0, 60)}`;

  const byKind: Record<string, Bucket> = {};
  const stormByType: Record<string, Bucket> = {};
  const stormNodes = new Set<number>();
  let totalSelfSize = 0;
  for (let i = 0; i < nodes.length; i += nodeFieldCount) {
    const { type, name } = kindOf(i);
    const size = nodes[i + sizeOffset]!;
    totalSelfSize += size;
    const key = label(type, name);
    const bucket = (byKind[key] ??= { count: 0, selfSize: 0 });
    bucket.count += 1;
    bucket.selfSize += size;
    if (STRING_TYPES.has(type) && isStormText(name)) {
      stormNodes.add(i);
      const stormBucket = (stormByType[`${type}${size >= 1024 ? ' ≥1KB' : ' <1KB'}`] ??= { count: 0, selfSize: 0 });
      stormBucket.count += 1;
      stormBucket.selfSize += size;
    }
  }

  // 走一次所有邊，找 storm 字串的直接持有者
  const retainers: Record<string, number> = {};
  let edgeIndex = 0;
  for (let i = 0; i < nodes.length; i += nodeFieldCount) {
    const edgeCount = nodes[i + edgeCountOffset]!;
    for (let e = 0; e < edgeCount; e += 1, edgeIndex += edgeFieldCount) {
      const to = edges[edgeIndex + edgeToOffset]!;
      if (!stormNodes.has(to)) continue;
      const from = kindOf(i);
      const target = kindOf(to);
      const key = `${label(from.type, from.name)} -${edgeTypes[edges[edgeIndex + edgeTypeOffset]!]}-> ${target.type}`;
      retainers[key] = (retainers[key] ?? 0) + 1;
    }
  }
  return { totalSelfSize, byKind, storm: { byType: stormByType, retainers } };
}

/** 兩張 snapshot 的差異：依 selfSize 增加量排序取前 n 名 */
export function diffSummaries(before: SnapshotSummary, after: SnapshotSummary, top = 15) {
  const keys = new Set([...Object.keys(before.byKind), ...Object.keys(after.byKind)]);
  const rows = [...keys].map((key) => {
    const a = before.byKind[key] ?? { count: 0, selfSize: 0 };
    const b = after.byKind[key] ?? { count: 0, selfSize: 0 };
    return { kind: key, countDelta: b.count - a.count, selfSizeDelta: b.selfSize - a.selfSize };
  });
  rows.sort((x, y) => y.selfSizeDelta - x.selfSizeDelta);
  return {
    totalSelfSizeDelta: after.totalSelfSize - before.totalSelfSize,
    topGrowth: rows.slice(0, top),
  };
}

// ── 量測 ──

interface GroupResult {
  label: string;
  withExtension: boolean;
  /** 開始前（GC 後） */
  startBytes: number;
  /** 每 30 秒取樣（GC 後） */
  samples: { atSec: number; usedBytes: number }[];
  /** 停止後（GC 後） */
  endBytes: number;
  growthBytes: number;
  errors: number;
  /** 實驗組：console.error 確實被包裝（避免量測空轉） */
  consolePatched: boolean;
  snapshots?: { first: string; last: string };
}

async function heapOf(cdp: CDPSession): Promise<number> {
  await cdp.send('HeapProfiler.collectGarbage');
  const { usedSize } = await cdp.send('Runtime.getHeapUsage');
  return usedSize;
}

function sleepUntil(target: number): Promise<void> {
  return new Promise((done) => setTimeout(done, Math.max(0, target - Date.now())));
}

async function runGroup(
  server: PerfServer,
  variant: ConsoleVariant,
  withExtension: boolean,
  label: string,
): Promise<GroupResult> {
  const dir = createUserDataDir();
  const context: BrowserContext = withExtension
    ? await launchWithExtension(dir)
    : await launchWithoutExtension(dir);
  try {
    if (withExtension) await waitForInstall(await getServiceWorker(context));
    const page: Page = await context.newPage();
    // Dashcam 白名單網域：擴充功能會記錄
    await page.goto(server.localUrl('/storm'));
    await expect(page.locator('h1')).toHaveText('BugPack perf storm');
    const consolePatched = await page.evaluate(
      () => !Function.prototype.toString.call(console.error).includes('[native code]'),
    );
    const cdp = await context.newCDPSession(page);
    await cdp.send('HeapProfiler.enable');

    const startBytes = await heapOf(cdp);
    const samples: GroupResult['samples'] = [];
    const t0 = Date.now();
    await page.evaluate(
      ([rate, v]) => (window as unknown as PerfWindow).__perf.startConsole(rate, v),
      [RATE, variant] as const,
    );
    let firstSnapshot: string | undefined;
    const marks = new Set<number>();
    for (let at = 30; at < SECONDS; at += 30) marks.add(at);
    if (SNAPSHOT) marks.add(FIRST_SNAPSHOT_SEC);
    for (const at of [...marks].sort((a, b) => a - b)) {
      await sleepUntil(t0 + at * 1000);
      if (SNAPSHOT && at === FIRST_SNAPSHOT_SEC) {
        firstSnapshot = join(OUT_DIR, `${variant}${TAG}-${label}-${at}s.heapsnapshot`);
        await takeSnapshot(cdp, firstSnapshot);
      }
      if (at % 30 === 0) samples.push({ atSec: at, usedBytes: await heapOf(cdp) });
    }
    await sleepUntil(t0 + SECONDS * 1000);
    await page.evaluate(() => (window as unknown as PerfWindow).__perf.stop());
    // bridge 傳遞、ISOLATED 處理都結束
    await page.waitForTimeout(2_000);
    const endBytes = await heapOf(cdp);
    const errors = (await page.evaluate(() => (window as unknown as PerfWindow).__perf.counts())).error;
    const result: GroupResult = {
      label,
      withExtension,
      startBytes,
      samples,
      endBytes,
      growthBytes: endBytes - startBytes,
      errors,
      consolePatched,
    };
    if (SNAPSHOT && firstSnapshot) {
      const last = join(OUT_DIR, `${variant}${TAG}-${label}-end.heapsnapshot`);
      await takeSnapshot(cdp, last);
      result.snapshots = { first: firstSnapshot, last };
    }
    return result;
  } finally {
    await context.close();
    removeUserDataDir(dir);
  }
}

test.describe('console heap 根因（T033）', () => {
  test.skip(!ENABLED, '只在 PERF_CONSOLE_HEAP=1 時執行');

  test('console.error 每則多留的 heap（實驗組 − 對照組）', async () => {
    test.setTimeout((SECONDS + 240) * 1000);
    const variant = consoleVariant();
    const server = await startPerfServer();
    try {
      const [experiment, control] = await Promise.all([
        runGroup(server, variant, true, 'experiment'),
        runGroup(server, variant, false, 'control'),
      ]);
      const calls = experiment.errors;
      const perCallBytes = (experiment.growthBytes - control.growthBytes) / calls;
      const result: Record<string, unknown> = {
        measuredAt: new Date().toISOString(),
        variant,
        tag: TAG || null,
        ratePerSec: RATE,
        seconds: SECONDS,
        calls,
        controlCalls: control.errors,
        perCallBytes: Math.round(perCallBytes),
        experimentPerCallBytes: Math.round(experiment.growthBytes / calls),
        controlPerCallBytes: Math.round(control.growthBytes / control.errors),
        experiment,
        control,
      };
      if (experiment.snapshots && control.snapshots) {
        const [expFirst, expLast, ctrlFirst, ctrlLast] = await Promise.all([
          summarizeSnapshot(experiment.snapshots.first),
          summarizeSnapshot(experiment.snapshots.last),
          summarizeSnapshot(control.snapshots.first),
          summarizeSnapshot(control.snapshots.last),
        ]);
        result.snapshot = {
          experimentDiff: diffSummaries(expFirst, expLast),
          controlDiff: diffSummaries(ctrlFirst, ctrlLast),
          experimentStormEnd: expLast.storm,
          controlStormEnd: ctrlLast.storm,
        };
      }
      writeResult(`console-heap-${variant}${TAG}.json`, result, OUT_DIR);

      // 量測沒有空轉：兩組都發到 ≥ 600 則、實驗組 console 確實被包裝、對照組沒有
      expect.soft(calls, '實驗組 console.error 則數').toBeGreaterThanOrEqual(Math.min(600, SECONDS * RATE * 0.9));
      expect.soft(control.errors, '對照組 console.error 則數').toBeGreaterThanOrEqual(
        Math.min(600, SECONDS * RATE * 0.9),
      );
      expect.soft(experiment.consolePatched, '實驗組 console.error 已被包裝').toBe(true);
      expect.soft(control.consolePatched, '對照組 console.error 是原生').toBe(false);
    } finally {
      await server.close();
    }
  });
});
