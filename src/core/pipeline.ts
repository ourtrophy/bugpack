// 打包管線（architecture 第 4 節「遮蔽順序」）：
//   selectAndMerge（挑選、合併，不截斷）→ redact（只遮會保留的事件）→ truncateBodies
//   → applyOkBodyBudget（成功 API body 輸出預算，architecture 第 18.6 節）→ formatMarkdown → estimateTokens
// 兩段式：preparePayload 做到截斷並算好摘要（重的部分，擷取時一次）；
//         renderPayload 只套備註與 Prompt、產出 Markdown 與 token（改備註／Prompt 時重跑）
import { applyOkBodyBudget, selectAndMerge, truncateBodies } from './compressor.ts';
import { formatMarkdown, type ScreenshotKind } from './markdownFormatter.ts';
import { countRedactionTags, createRedactor } from './redactor.ts';
import { estimateTokens } from './tokenEstimate.ts';
import { LIMITS } from '../types/index.ts';
import type {
  BugPackPayload,
  PromptPreset,
  RedactionSummary,
  TimelineEvent,
  UserSettings,
} from '../types/index.ts';

/** 打包時的環境資訊（由呼叫端收集） */
export interface PayloadMeta {
  url: string;
  viewport: string;
  userAgent: string;
  mode: BugPackPayload['mode'];
  /** 實際錄製秒數 */
  durationSec: number;
  userNote?: string;
  /** 使用者在抽屜改選的預設；沒給就用設定的 defaultPromptPreset */
  promptPreset?: PromptPreset;
  lateInjection: boolean;
  notCaptured: string[];
  dropped: { quota: number; expired: number };
}

export type PipelineSettings = Pick<
  UserSettings,
  'maxBodyChars' | 'defaultPromptPreset' | 'redactPii' | 'customBlacklist'
>;

/** 遮蔽函式介面（T007 實作）：回傳遮蔽後的 payload 與統計 */
export type RedactFn = (payload: BugPackPayload) => {
  payload: BugPackPayload;
  summary: RedactionSummary;
};

export interface BuildPayloadOptions {
  /** 測試用：換掉預設遮蔽（預設依設定 createRedactor） */
  redact?: RedactFn;
}

/** 已遮蔽、已截斷、含摘要的 payload；不含備註與 Prompt 選擇（由 renderPayload 套上） */
export type PreparedPayload = Omit<BugPackPayload, 'userNote' | 'promptPreset' | 'estimatedTokens'>;

export interface RenderOptions {
  userNote?: string;
  promptPreset: PromptPreset;
  /** 有可用的截圖時才帶，Markdown 會多一行說明 */
  screenshot?: ScreenshotKind;
}

/**
 * 第一段：挑選合併 → 遮蔽 → 截斷 → 輸出預算 → 依實際輸出算摘要。
 * meta 的 userNote、promptPreset 不使用（交給 renderPayload）。
 */
export function preparePayload(
  rawEvents: readonly TimelineEvent[],
  meta: PayloadMeta,
  settings: PipelineSettings,
  opts?: BuildPayloadOptions,
): PreparedPayload {
  const selected = selectAndMerge(rawEvents);
  const draft: BugPackPayload = {
    url: meta.url,
    viewport: meta.viewport,
    userAgent: meta.userAgent,
    mode: meta.mode,
    durationSec: meta.durationSec,
    // 遮蔽函式的型別要完整 payload：Prompt 先放設定的預設，不影響遮蔽結果
    promptPreset: settings.defaultPromptPreset,
    events: selected,
    redactionSummary: { totalRedacted: 0, breakdown: {} },
    estimatedTokens: 0,
    lateInjection: meta.lateInjection,
    notCaptured: [...meta.notCaptured],
    dropped: { ...meta.dropped },
  };

  const redact =
    opts?.redact ??
    createRedactor({ redactPii: settings.redactPii, customBlacklist: [...settings.customBlacklist] });
  // 遮蔽函式自己的統計含「之後會被截掉」與「不輸出（requestHeaders）」的標籤，不採用
  const { payload: redacted } = redact(draft);
  const truncated: BugPackPayload = {
    ...redacted,
    // 截斷後再套輸出預算：被省略的 body 不進 Markdown，也就不計入 redactionSummary
    events: applyOkBodyBudget(
      truncateBodies(redacted.events, settings.maxBodyChars),
      LIMITS.okBodyOutputBudgetChars,
    ),
  };

  // 摘要以實際輸出為準：數「不含備註」的 Markdown 裡的標籤。
  // Security 那一行本身不含標籤，所以先用 0 排版、數完再填回，數字不會互相影響
  const forCount: BugPackPayload = { ...truncated };
  delete forCount.userNote;
  const redactionSummary = countRedactionTags(formatMarkdown(forCount));

  return {
    url: truncated.url,
    viewport: truncated.viewport,
    userAgent: truncated.userAgent,
    mode: truncated.mode,
    durationSec: truncated.durationSec,
    events: truncated.events,
    redactionSummary,
    lateInjection: truncated.lateInjection,
    notCaptured: truncated.notCaptured,
    dropped: truncated.dropped,
  };
}

/** 第二段：套上備註與 Prompt，產出 Markdown 與 token 估算（不遮蔽、不截斷） */
export function renderPayload(
  prepared: PreparedPayload,
  opts: RenderOptions,
): { payload: BugPackPayload; markdown: string } {
  const withMeta: BugPackPayload = {
    ...prepared,
    ...(opts.userNote !== undefined ? { userNote: opts.userNote } : {}),
    promptPreset: opts.promptPreset,
    estimatedTokens: 0,
  };
  const markdown = formatMarkdown(withMeta, { screenshot: opts.screenshot });
  return { payload: { ...withMeta, estimatedTokens: estimateTokens(markdown) }, markdown };
}

/** 一次跑完兩段（preview 與測試用） */
export function buildPayload(
  rawEvents: readonly TimelineEvent[],
  meta: PayloadMeta,
  settings: PipelineSettings,
  opts?: BuildPayloadOptions,
): { payload: BugPackPayload; markdown: string } {
  const prepared = preparePayload(rawEvents, meta, settings, opts);
  return renderPayload(prepared, {
    ...(meta.userNote !== undefined ? { userNote: meta.userNote } : {}),
    promptPreset: meta.promptPreset ?? settings.defaultPromptPreset,
  });
}
