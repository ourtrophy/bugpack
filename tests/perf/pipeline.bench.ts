// T022 第 6 項：最壞情況 300 筆事件直接跑 core/pipeline（selectAndMerge → redact → truncateBodies → Markdown）
// 執行：npm run perf:pipeline（tsx，不是 Vitest）。中位數超過門檻時以 exit code 1 結束
// 鑑別力驗證：PERF_PIPELINE_EVENTS=0 跑空事件（耗時應接近 0）；PERF_PIPELINE_THRESHOLD_MS=0 應失敗
import { mkdirSync, writeFileSync } from 'node:fs';
import { cpus } from 'node:os';
import { join, resolve } from 'node:path';
import { performance } from 'node:perf_hooks';
import { buildPayload, type PayloadMeta, type PipelineSettings } from '../../src/core/pipeline.ts';
import { DEFAULT_SETTINGS, LIMITS, type TimelineEvent } from '../../src/types/index.ts';

const RUNS = 5;
const THRESHOLD_MS = Number(process.env.PERF_PIPELINE_THRESHOLD_MS ?? '300');
/** 事件總數上限（預設 = 緩衝總上限 300） */
const EVENT_SCALE = Number(process.env.PERF_PIPELINE_EVENTS ?? String(LIMITS.bufferTotal));
const OUT_DIR = resolve(import.meta.dirname, '../../.claude/shots/t022');

function pad(length: number, unit: string): string {
  return unit.repeat(Math.ceil(length / unit.length)).slice(0, length);
}

/** 含各種會被遮蔽的內容，讓遮蔽引擎每條規則都有事做 */
const SENSITIVE_UNIT =
  'user.name@example.com eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiJwZXJmIn0.c2lnbmF0dXJl ' +
  'password=hunter2 api_key=sk_live_1234567890abcdef 4111 1111 1111 1111 0912-345-678 ';

/** 依配額組出最壞情況：各分類滿額、各欄位到單筆上限（architecture 第 5 節） */
function worstCaseEvents(total: number): TimelineEvent[] {
  const quota = LIMITS.bufferQuota;
  const scale = total / LIMITS.bufferTotal;
  const n = (count: number): number => Math.round(count * scale);
  const events: TimelineEvent[] = [];
  let t = 1_700_000_000_000;
  let seq = 0;
  const next = (): { id: string; timestamp: number } => {
    seq += 1;
    t += 37;
    return { id: `e${seq}`, timestamp: t };
  };
  const stack = Array.from(
    { length: LIMITS.stackLines },
    (_, i) => `    at frame${i} (${pad(LIMITS.stackLineChars - 40, `http://localhost:3000/assets/chunk-${i}.js?`)}:1:2)`.slice(0, LIMITS.stackLineChars),
  ).join('\n');
  const headers: Record<string, string> = {
    authorization: '[REDACTED_HEADER]',
    cookie: '[REDACTED_HEADER]',
  };
  for (let h = 0; h < 6; h++) headers[`x-perf-${h}`] = pad(LIMITS.headerValueChars, `${SENSITIVE_UNIT}h${h} `);

  for (let i = 0; i < n(quota.action); i++) {
    const base = next();
    events.push(
      i % 2 === 0
        ? { ...base, type: 'click', selector: `main > section:nth-of-type(${i}) > button.btn-primary`, text: pad(LIMITS.elementTextChars, 'Click ') }
        : { ...base, type: 'input', selector: `form#checkout > input[name="field${i}"]`, value: pad(LIMITS.inputValueChars, 'typed value ') },
    );
  }
  for (let i = 0; i < n(quota.consoleError); i++) {
    events.push({
      ...next(),
      type: 'console',
      level: 'error',
      message: `#${i} ${pad(LIMITS.consoleMessageChars - 8, SENSITIVE_UNIT)}`,
      stack,
      count: 1,
    });
  }
  for (let i = 0; i < n(quota.consoleWarn); i++) {
    events.push({
      ...next(),
      type: 'console',
      level: 'warn',
      message: `#${i} ${pad(LIMITS.consoleMessageChars - 8, SENSITIVE_UNIT)}`,
      stack,
      count: 1,
    });
  }
  const url = (i: number): string =>
    `http://localhost:3000/api/orders/${i}?token=abc.def.ghi&email=a@b.co&q=${pad(LIMITS.urlChars, 'x')}`.slice(0, LIMITS.urlChars);
  // 成功 API：T056 起 compressor 保留所有網路事件，全部計入最壞情況（architecture 第 18.1 節）
  for (let i = 0; i < n(quota.networkOk); i++) {
    events.push({
      ...next(),
      type: 'network',
      method: 'GET',
      url: url(1000 + i),
      status: 200,
      durationMs: 40,
      isFailed: false,
      requestHeaders: { ...headers },
      responseBody: pad(LIMITS.okBodyChars, `{"ok":true,"who":"${SENSITIVE_UNIT}"}`),
      bodyTruncated: true,
    });
  }
  for (let i = 0; i < n(quota.networkFail); i++) {
    events.push({
      ...next(),
      type: 'network',
      method: 'POST',
      url: url(i),
      status: 500,
      durationMs: 120,
      isFailed: true,
      failureKind: 'http',
      requestHeaders: { ...headers },
      requestBody: pad(LIMITS.failedBodyChars, SENSITIVE_UNIT),
      responseBody: pad(LIMITS.failedBodyChars, `{"error":"boom ${i}","detail":"${SENSITIVE_UNIT}"}`),
      bodyTruncated: true,
    });
  }
  return events;
}

const meta: PayloadMeta = {
  url: 'http://localhost:3000/checkout?step=pay',
  viewport: '1920x1080',
  userAgent: 'Mozilla/5.0 (perf bench)',
  mode: 'dashcam',
  durationSec: 60,
  userNote: 'perf bench note someone@example.com',
  lateInjection: false,
  notCaptured: [],
  dropped: { quota: 123, expired: 45 },
};

const settings: PipelineSettings = {
  // body 上限開到最大，最壞情況
  maxBodyChars: LIMITS.maxBodyCharsCeiling,
  defaultPromptPreset: DEFAULT_SETTINGS.defaultPromptPreset,
  redactPii: true,
  customBlacklist: ['internalSecret', 'sessionKey', 'tenantId'],
};

function median(values: readonly number[]): number {
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1 ? sorted[mid]! : (sorted[mid - 1]! + sorted[mid]!) / 2;
}

const events = worstCaseEvents(EVENT_SCALE);
const runs: number[] = [];
let markdownChars = 0;
let redacted = 0;
let okEvents = 0;
for (let i = 0; i < RUNS; i++) {
  const t0 = performance.now();
  const { payload, markdown } = buildPayload(events, meta, settings);
  runs.push(performance.now() - t0);
  markdownChars = markdown.length;
  redacted = payload.redactionSummary.totalRedacted;
  okEvents = payload.events.filter((e) => e.type === 'network' && !e.isFailed && !e.aborted).length;
}

const med = median(runs);
const max = Math.max(...runs);
// 輸入的成功 API 要全部出現在輸出（T056：網路事件一律保留）
const inputOkEvents = events.filter((e) => e.type === 'network' && !e.isFailed && !e.aborted).length;
const okKept = okEvents === inputOkEvents;
const pass = med <= THRESHOLD_MS && okKept;
const lines = [
  `T022 pipeline bench（${new Date().toISOString()}）`,
  `機器：${cpus()[0]?.model ?? 'unknown'} ×${cpus().length}，Node ${process.version}`,
  `事件數：${events.length}（最壞情況：各分類配額滿額、各欄位到單筆上限；maxBodyChars=${settings.maxBodyChars}）`,
  `輸出 Markdown：${markdownChars} 字；遮蔽標籤 ${redacted} 個；成功 API ${okEvents}／${inputOkEvents} 筆`,
  `每次耗時（ms）：${runs.map((ms) => ms.toFixed(1)).join(', ')}`,
  `中位數：${med.toFixed(1)} ms；最大：${max.toFixed(1)} ms；門檻：中位數 ≤ ${THRESHOLD_MS} ms`,
  `結果：${pass ? '達標' : '不達標'}${okKept ? '' : '（輸出缺成功 API）'}`,
];
const report = lines.join('\n');
console.log(report);
mkdirSync(OUT_DIR, { recursive: true });
// 鑑別力驗證等非正式參數另存，不覆蓋正式結果
const official = EVENT_SCALE === LIMITS.bufferTotal && THRESHOLD_MS === 300;
writeFileSync(join(OUT_DIR, official ? 'pipeline.txt' : 'pipeline-variant.txt'), `${report}\n`, 'utf8');
if (!pass) process.exitCode = 1;
