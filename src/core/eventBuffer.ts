// EventBuffer：分類配額的環形緩衝（architecture 第 5 節、第 7 節陷阱 19）
// - 進 buffer 前先過 noiseFilter，再依 LIMITS 截斷單筆欄位
// - 各類滿了丟該類最舊；dashcam 模式 prune() 清掉超過 60 秒的事件
import { LIMITS } from '../types/index.ts';
import type { NetworkEvent, TimelineEvent } from '../types/index.ts';
import { shouldDrop } from './noiseFilter.ts';

export type BufferMode = 'dashcam' | 'manual';
export type BufferCategory = keyof typeof LIMITS.bufferQuota;

export interface DroppedCounts {
  /** 因分類配額滿了被淘汰 */
  quota: number;
  /** dashcam 模式超過保留時間被清掉 */
  expired: number;
}

export interface BufferSnapshot {
  /** 依 timestamp 排序（同時間依進入順序）的複本 */
  events: TimelineEvent[];
  startedAt: number;
  dropped: DroppedCounts;
}

export interface EventBuffer {
  readonly mode: BufferMode;
  /** 回傳 true 表示已收下；被 noiseFilter 濾掉回傳 false */
  push(event: TimelineEvent): boolean;
  /** dashcam：移除超過 LIMITS.dashcamWindowMs 的事件並計入 expired；manual：不做事。回傳移除筆數 */
  prune(): number;
  snapshot(): BufferSnapshot;
  clear(): void;
  readonly size: number;
}

export interface EventBufferOptions {
  mode: BufferMode;
  now?: () => number;
}

interface Entry {
  seq: number;
  event: TimelineEvent;
}

const CATEGORIES = Object.keys(LIMITS.bufferQuota) as BufferCategory[];

export function categorize(event: TimelineEvent): BufferCategory {
  switch (event.type) {
    case 'click':
    case 'input':
    case 'navigation':
      return 'action';
    case 'console':
      return event.level === 'error' ? 'consoleError' : 'consoleWarn';
    case 'network':
      // 疑似業務錯誤和失敗請求一樣進 networkFail 配額（architecture 第 18.4 節）
      return event.isFailed || event.suspectedBusinessError === true ? 'networkFail' : 'networkOk';
  }
}

/** 截到 max 個 UTF-16 單位；切點落在代理對中間時往前退一格，不留下半個字 */
export function cut(value: string, max: number): string {
  if (value.length <= max) return value;
  let end = max;
  const last = value.charCodeAt(end - 1);
  if (end > 0 && last >= 0xd800 && last <= 0xdbff) end--;
  return value.slice(0, end);
}

function truncateNetwork(event: NetworkEvent): NetworkEvent {
  const out: NetworkEvent = { ...event, url: cut(event.url, LIMITS.urlChars) };
  if (event.requestHeaders) {
    const headers: Record<string, string> = {};
    for (const [key, value] of Object.entries(event.requestHeaders)) {
      headers[key] = cut(String(value), LIMITS.headerValueChars);
    }
    out.requestHeaders = headers;
  }
  // 失敗與疑似業務錯誤共用較大的 body 上限（architecture 第 18.4 節）
  const bodyMax =
    event.isFailed || event.suspectedBusinessError === true ? LIMITS.failedBodyChars : LIMITS.okBodyChars;
  let truncated = false;
  if (event.requestBody !== undefined && event.requestBody.length > bodyMax) {
    out.requestBody = cut(event.requestBody, bodyMax);
    truncated = true;
  }
  if (event.responseBody !== undefined && event.responseBody.length > bodyMax) {
    out.responseBody = cut(event.responseBody, bodyMax);
    truncated = true;
  }
  if (truncated) out.bodyTruncated = true;
  return out;
}

/** 依 LIMITS 截斷單筆欄位，回傳新物件（不改呼叫端傳入的事件） */
export function truncateEvent(event: TimelineEvent): TimelineEvent {
  switch (event.type) {
    case 'network':
      return truncateNetwork(event);
    case 'navigation':
      return {
        ...event,
        from: cut(event.from, LIMITS.urlChars),
        to: cut(event.to, LIMITS.urlChars),
      };
    case 'console': {
      const out = { ...event, message: cut(event.message, LIMITS.consoleMessageChars) };
      if (event.stack !== undefined) {
        out.stack = event.stack
          .split('\n')
          .slice(0, LIMITS.stackLines)
          .map((line) => cut(line, LIMITS.stackLineChars))
          .join('\n');
      }
      return out;
    }
    default:
      return { ...event };
  }
}

export function createEventBuffer(options: EventBufferOptions): EventBuffer {
  const { mode } = options;
  const now = options.now ?? (() => Date.now());
  let seq = 0;
  let startedAt = now();
  const dropped: DroppedCounts = { quota: 0, expired: 0 };
  // 每類一個陣列，依進入順序排列（最舊在前）
  const queues = new Map<BufferCategory, Entry[]>(CATEGORIES.map((c) => [c, []]));

  const queueOf = (category: BufferCategory): Entry[] => queues.get(category) as Entry[];

  return {
    mode,
    push(event) {
      if (shouldDrop(event)) return false;
      const category = categorize(event);
      const queue = queueOf(category);
      queue.push({ seq: seq++, event: truncateEvent(event) });
      const quota = LIMITS.bufferQuota[category];
      while (queue.length > quota) {
        queue.shift();
        dropped.quota++;
      }
      return true;
    },
    prune() {
      if (mode !== 'dashcam') return 0;
      const cutoff = now() - LIMITS.dashcamWindowMs;
      let removed = 0;
      for (const [category, queue] of queues) {
        const kept = queue.filter((entry) => entry.event.timestamp >= cutoff);
        removed += queue.length - kept.length;
        queues.set(category, kept);
      }
      dropped.expired += removed;
      return removed;
    },
    snapshot() {
      const all: Entry[] = [];
      for (const queue of queues.values()) all.push(...queue);
      all.sort((a, b) => a.event.timestamp - b.event.timestamp || a.seq - b.seq);
      return {
        events: all.map((entry) => structuredClone(entry.event)),
        startedAt,
        dropped: { ...dropped },
      };
    },
    clear() {
      for (const category of CATEGORIES) queues.set(category, []);
      dropped.quota = 0;
      dropped.expired = 0;
      startedAt = now();
    },
    get size() {
      let total = 0;
      for (const queue of queues.values()) total += queue.length;
      return total;
    },
  };
}
