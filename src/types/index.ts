// 核心資料結構（規格第 6 節＋architecture 第 5 節的調整）

export type TimelineEventType = 'click' | 'input' | 'navigation' | 'console' | 'network';

export interface BaseEvent {
  id: string;
  type: TimelineEventType;
  /** Unix 時間（毫秒） */
  timestamp: number;
}

export interface ClickEvent extends BaseEvent {
  type: 'click';
  selector: string;
  /** 元素文字，最多 LIMITS.elementTextChars 字 */
  text: string;
}

export interface InputEvent extends BaseEvent {
  type: 'input';
  selector: string;
  /** 敏感欄位在寫入記憶體前已遮蔽；最多 LIMITS.inputValueChars 字 */
  value: string;
}

export interface NavigationEvent extends BaseEvent {
  type: 'navigation';
  from: string;
  to: string;
}

export interface ConsoleEvent extends BaseEvent {
  type: 'console';
  level: 'error' | 'warn';
  message: string;
  /** 最多 LIMITS.stackLines 行 */
  stack?: string;
  /** 去重後的重複次數（1 表示沒有重複） */
  count: number;
}

export type NetworkFailureKind = 'http' | 'network' | 'graphql' | 'trpc';

export interface NetworkEvent extends BaseEvent {
  type: 'network';
  method: string;
  url: string;
  /** 0 表示網路／CORS 失敗 */
  status: number;
  durationMs: number;
  isFailed: boolean;
  failureKind?: NetworkFailureKind;
  /** 疑似業務錯誤：HTTP 2xx 但回應本體看起來是錯誤（architecture 第 18 節）；isFailed 仍為 false */
  suspectedBusinessError?: true;
  /** 疑似業務錯誤的錯誤碼，最多 LIMITS.businessCodeChars 字 */
  businessCode?: string;
  /** 疑似業務錯誤的錯誤訊息，最多 LIMITS.businessMessageChars 字 */
  businessMessage?: string;
  networkErrorNote?: string;
  requestHeaders?: Record<string, string>;
  requestBody?: string;
  responseBody?: string;
  /** body 因超過上限被截斷 */
  bodyTruncated?: boolean;
  /**
   * 成功 API 的 body 因超過輸出預算（LIMITS.okBodyOutputBudgetChars）被省略（architecture 第 18.6 節）；
   * 設了這個旗標時 requestBody／responseBody／bodyTruncated 都已刪除
   */
  bodyOmitted?: true;
  /** 沒讀 body 的原因（例如不支援的 Content-Type、串流） */
  skippedReason?: string;
  /** 由 AbortController 或 xhr.abort() 中止，不算網路失敗 */
  aborted?: boolean;
}

export type TimelineEvent = ClickEvent | InputEvent | NavigationEvent | ConsoleEvent | NetworkEvent;

export interface RedactionSummary {
  totalRedacted: number;
  /** 例如 { JWT: 2, EMAIL: 1, PARAM: 1 } */
  breakdown: Record<string, number>;
}

export type PromptPreset = 'generic' | 'react-next' | 'backend';

/** 截圖種類：擷取當下的畫面，或換頁之後才拍的畫面 */
export type ScreenshotKind = 'capture' | 'afterNavigation';

/** 截圖狀態：有圖、沒拍到、換到別的網站所以不拍、使用者移除（architecture 第 21.5 節） */
export type ShotStatus = 'ok' | 'failed' | 'otherSite' | 'removed';

export interface BugPackPayload {
  url: string;
  viewport: string;
  userAgent: string;
  mode: 'dashcam' | 'manual';
  durationSec: number;
  userNote?: string;
  promptPreset: PromptPreset;
  events: TimelineEvent[];
  redactionSummary: RedactionSummary;
  estimatedTokens: number;
  /** 腳本是在頁面載入後才注入（早期請求可能沒抓到） */
  lateInjection: boolean;
  /** 沒擷取到的類型說明，輸出成 `Not captured: …` */
  notCaptured: string[];
  /** 因分類配額或過期而丟掉的事件數 */
  dropped: { quota: number; expired: number };
}

export interface DashcamDomain {
  /** match pattern，例如 `*://localhost/*` */
  pattern: string;
  enabled: boolean;
  /** 內建項目（localhost 類）不可刪除，只能停用 */
  builtin: boolean;
}

/** 全部存 chrome.storage.local；不使用 storage.sync */
export interface UserSettings {
  dashcamDomains: DashcamDomain[];
  /** 預設 2048，上限 LIMITS.maxBodyCharsCeiling */
  maxBodyChars: number;
  redactPii: boolean;
  customBlacklist: string[];
  defaultPromptPreset: PromptPreset;
  /** 打包時附上目前畫面的截圖 */
  attachScreenshot: boolean;
  schemaVersion: number;
}

/** architecture 第 5、7 節的所有上限 */
export const LIMITS = {
  /** EventBuffer 總上限（architecture 第 18.4 節：300 → 340） */
  bufferTotal: 340,
  /** 各分類配額 */
  bufferQuota: {
    action: 150,
    consoleError: 50,
    consoleWarn: 30,
    networkFail: 50,
    /** architecture 第 18.4 節：20 → 60 */
    networkOk: 60,
  },
  /** Dashcam 保留時間（毫秒） */
  dashcamWindowMs: 60_000,
  /** Dashcam 清理週期（毫秒） */
  dashcamSweepMs: 5_000,
  urlChars: 2048,
  headerValueChars: 2048,
  failedBodyChars: 5120,
  /** 成功 API 的 body 上限（architecture 第 18.4 節：1024 → 5120） */
  okBodyChars: 5120,
  /**
   * 成功（非中止、非疑似業務錯誤）API 的 body 輸出合計預算（字元；architecture 第 18.6 節）。
   * 從最新往最舊累加 req＋res，超過的那筆與更舊的只省略 body，摘要表照常列出
   */
  okBodyOutputBudgetChars: 30_000,
  stackLines: 10,
  /** console 訊息上限（T002 退件 1 新增，記憶體封頂） */
  consoleMessageChars: 2048,
  /** stack 每行上限（T002 退件 1 新增） */
  stackLineChars: 512,
  /** 疑似業務錯誤的錯誤碼上限（architecture 第 18.2 節） */
  businessCodeChars: 64,
  /** 疑似業務錯誤的錯誤訊息上限（architecture 第 18.2 節） */
  businessMessageChars: 200,
  elementTextChars: 30,
  inputValueChars: 50,
  /** maxBodyChars 設定的預設值與上限 */
  maxBodyCharsDefault: 2048,
  maxBodyCharsCeiling: 5120,
  /** MAIN 握手前的事件暫存上限 */
  bridgeQueue: 100,
  /** pending pack 存活時間（毫秒） */
  pendingTtlMs: 30 * 60_000,
  /** 手動錄製同步週期（毫秒） */
  manualSyncMs: 1_000,
  // 以下為第 7 節 fetch／XHR 攔截規則的上限（T004 使用）
  /** GraphQL／tRPC 錯誤判定最多讀取的位元組 */
  errorScanBytes: 64 * 1024,
  /** 背景讀 body 的逾時（毫秒） */
  bodyReadTimeoutMs: 3_000,
  /** Content-Length 超過就不讀 body */
  maxContentLength: 1024 * 1024,
  // 以下為截圖上限（architecture 第 21 節）
  /** 從藏自己的 UI 到拿到圖的時間上限（毫秒），逾時當作沒拍到 */
  shotTimeoutMs: 700,
  /** 這段時間內的成功截圖直接沿用（毫秒；Chrome 限制每秒最多拍 2 次） */
  shotReuseMs: 500,
  /** 截圖 dataURL 的長度上限（字元，約 2MB） */
  shotMaxChars: 2_800_000,
  /** 截圖重編或轉 PNG 時的長邊上限（像素） */
  shotMaxEdge: 2560,
  /** storage.session 最多同時保留幾張截圖 */
  shotMaxStored: 2,
} as const;

export const SETTINGS_SCHEMA_VERSION = 1;

export const DEFAULT_SETTINGS: UserSettings = {
  dashcamDomains: [
    { pattern: '*://localhost/*', enabled: true, builtin: true },
    { pattern: '*://127.0.0.1/*', enabled: true, builtin: true },
    { pattern: '*://[::1]/*', enabled: true, builtin: true },
  ],
  maxBodyChars: LIMITS.maxBodyCharsDefault,
  redactPii: true,
  customBlacklist: [],
  defaultPromptPreset: 'generic',
  attachScreenshot: true,
  schemaVersion: SETTINGS_SCHEMA_VERSION,
};
