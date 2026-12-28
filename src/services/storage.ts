// 儲存層（architecture 第 5 節）：settings 與 ui 狀態的唯一出入口
// - 只用 chrome.storage.local（不同步雲端；ESLint 已禁 storage.sync）
// - 讀出來的資料一律經 migrate 正規化，壞資料不會流到呼叫端
// - 之後的卡只「新增」自己的函式（rec：T010、pending：T011、badge：T019），不改既有函式
import { isValidDashcamPattern } from '../core/matchPattern.ts';
import {
  DEFAULT_SETTINGS,
  LIMITS,
  SETTINGS_SCHEMA_VERSION,
  type DashcamDomain,
  type PromptPreset,
  type ScreenshotKind,
  type ShotStatus,
  type TimelineEvent,
  type UserSettings,
} from '../types/index.ts';
import type { RecMeta } from '../types/messages.ts';

const SETTINGS_KEY = 'settings';
const UI_KEY = 'ui';

/** maxBodyChars 的下限 */
export const MIN_BODY_CHARS = 256;

const PROMPT_PRESETS: readonly PromptPreset[] = ['generic', 'react-next', 'backend'];

/** 內建網域（不可刪、只能停用），依 DEFAULT_SETTINGS 的順序 */
const BUILTIN_DOMAINS: readonly DashcamDomain[] = DEFAULT_SETTINGS.dashcamDomains.filter(
  (d) => d.builtin,
);
const BUILTIN_PATTERNS = new Set(BUILTIN_DOMAINS.map((d) => d.pattern));

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** DEFAULT_SETTINGS 的深複本，避免呼叫端改到共用常數 */
function defaultSettingsCopy(): UserSettings {
  return {
    ...DEFAULT_SETTINGS,
    dashcamDomains: DEFAULT_SETTINGS.dashcamDomains.map((d) => ({ ...d })),
    customBlacklist: [...DEFAULT_SETTINGS.customBlacklist],
  };
}

function migrateDashcamDomains(raw: unknown): DashcamDomain[] {
  if (!Array.isArray(raw)) return defaultSettingsCopy().dashcamDomains;

  const userRows: DashcamDomain[] = [];
  const builtinEnabled = new Map<string, boolean>();
  const seen = new Set<string>();
  for (const item of raw) {
    if (!isPlainObject(item)) continue;
    const { pattern, enabled } = item;
    if (typeof pattern !== 'string' || typeof enabled !== 'boolean') continue;
    // 過寬或不合法的 pattern（含埠號、user@、壞 IPv6…）直接濾掉
    if (!isValidDashcamPattern(pattern) || seen.has(pattern)) continue;
    seen.add(pattern);
    if (BUILTIN_PATTERNS.has(pattern)) builtinEnabled.set(pattern, enabled);
    // builtin 旗標以內建清單為準，不信任儲存的值
    else userRows.push({ pattern, enabled, builtin: false });
  }

  // 內建三列一定存在且排最前面；缺的補回預設，有的保留使用者的 enabled
  const builtinRows = BUILTIN_DOMAINS.map((d) => ({
    pattern: d.pattern,
    enabled: builtinEnabled.get(d.pattern) ?? d.enabled,
    builtin: true,
  }));
  return [...builtinRows, ...userRows];
}

function migrateMaxBodyChars(raw: unknown): number {
  if (typeof raw !== 'number' || !Number.isFinite(raw)) return DEFAULT_SETTINGS.maxBodyChars;
  return Math.min(LIMITS.maxBodyCharsCeiling, Math.max(MIN_BODY_CHARS, Math.round(raw)));
}

function migrateCustomBlacklist(raw: unknown): string[] {
  if (!Array.isArray(raw)) return [];
  const result: string[] = [];
  for (const item of raw) {
    if (typeof item !== 'string') continue;
    const value = item.trim();
    if (value.length > 0 && !result.includes(value)) result.push(value);
  }
  return result;
}

/**
 * 把任意儲存內容正規化成合法的 UserSettings（純函式）。
 * - 缺欄位或型別不對的欄位用預設；maxBodyChars 夾在 [256, 上限]；customBlacklist 只留非空字串並去重
 * - dashcamDomains 濾掉不合法項目，內建三列一定存在且 builtin 為 true
 * - 無 schemaVersion 視為 0 並升到目前版本；未來版本保留版本號與不認得的欄位（降版後再升版不遺失）
 */
export function migrateSettings(raw: unknown): UserSettings {
  if (!isPlainObject(raw)) return defaultSettingsCopy();

  const storedVersion =
    typeof raw.schemaVersion === 'number' && Number.isInteger(raw.schemaVersion)
      ? raw.schemaVersion
      : 0;
  const isFuture = storedVersion > SETTINGS_SCHEMA_VERSION;

  // 目前只有版本 1：版本 0（M1 之前、或沒寫版本）沒有欄位需要搬移，正規化即可升版
  const migrated: UserSettings = {
    dashcamDomains: migrateDashcamDomains(raw.dashcamDomains),
    maxBodyChars: migrateMaxBodyChars(raw.maxBodyChars),
    redactPii: typeof raw.redactPii === 'boolean' ? raw.redactPii : DEFAULT_SETTINGS.redactPii,
    customBlacklist: migrateCustomBlacklist(raw.customBlacklist),
    defaultPromptPreset: PROMPT_PRESETS.includes(raw.defaultPromptPreset as PromptPreset)
      ? (raw.defaultPromptPreset as PromptPreset)
      : DEFAULT_SETTINGS.defaultPromptPreset,
    attachScreenshot:
      typeof raw.attachScreenshot === 'boolean'
        ? raw.attachScreenshot
        : DEFAULT_SETTINGS.attachScreenshot,
    schemaVersion: isFuture ? storedVersion : SETTINGS_SCHEMA_VERSION,
  };

  // 未來版本：保留目前版本不認得的欄位
  return isFuture ? { ...raw, ...migrated } : migrated;
}

/** 有 chrome.storage.local 就回傳；測試或非擴充功能環境沒有時回 null */
function getLocalArea(): chrome.storage.LocalStorageArea | null {
  const g = globalThis as { chrome?: { storage?: { local?: chrome.storage.LocalStorageArea } } };
  return g.chrome?.storage?.local ?? null;
}

/** 寫入路徑用：沒有 chrome.storage.local 直接拋錯 */
function requireLocalArea(): chrome.storage.LocalStorageArea {
  const local = getLocalArea();
  if (!local) throw new Error('chrome.storage.local 不可用');
  return local;
}

/** 讀單一鍵；沒有 chrome.storage.local 回 undefined（＝預設值），讀取失敗往外拋 */
async function readKey(key: string): Promise<unknown> {
  const local = getLocalArea();
  if (!local) return undefined;
  const stored = await local.get(key);
  return stored?.[key];
}

/**
 * 讀設定；沒存過或格式壞掉回預設值的複本。
 * 只有「沒有 chrome.storage.local」時才回預設；真的讀取失敗往外拋，
 * 讓呼叫端（例如 reconcile）這輪失敗，不要拿預設值去對帳。
 */
export async function getSettings(): Promise<UserSettings> {
  return migrateSettings(await readKey(SETTINGS_KEY));
}

/** 建一條 Promise 鏈：排進去的工作依序執行，前一個失敗不影響後一個 */
function createChain(): <T>(task: () => Promise<T>) => Promise<T> {
  let tail: Promise<unknown> = Promise.resolve();
  return (task) => {
    const run = tail.then(task);
    tail = run.catch(() => {});
    return run;
  };
}

// 讀→合併→寫回要序列化，否則同時兩次 update 會互相蓋掉
const serialize = createChain();

/** 濾掉值是 undefined 的鍵，避免 `{ maxBodyChars: undefined }` 把既有值蓋成預設 */
function definedOnly<T extends object>(patch: Partial<T>): Partial<T> {
  return Object.fromEntries(
    Object.entries(patch).filter(([, value]) => value !== undefined),
  ) as Partial<T>;
}

/**
 * 讀→合併→migrate→寫回，回傳寫入後的設定。
 * 寫入路徑直接讀 storage：讀取失敗就 reject、絕不呼叫 set，避免拿預設值蓋掉使用者設定。
 */
export function updateSettings(patch: Partial<UserSettings>): Promise<UserSettings> {
  return serialize(async () => {
    const local = requireLocalArea();
    const stored = await local.get(SETTINGS_KEY);
    const current = migrateSettings(stored?.[SETTINGS_KEY]);
    const next = migrateSettings({ ...current, ...definedOnly(patch) });
    await local.set({ [SETTINGS_KEY]: next });
    return next;
  });
}

export type SettingsChangedCallback = (next: UserSettings, prev: UserSettings | undefined) => void;

/** 監聽設定變更（只看 local 的 settings 鍵）；回傳取消函式 */
export function onSettingsChanged(cb: SettingsChangedCallback): () => void {
  const listener = (changes: Record<string, chrome.storage.StorageChange>, areaName: string) => {
    if (areaName !== 'local') return;
    const change = changes[SETTINGS_KEY];
    if (!change) return;
    cb(
      migrateSettings(change.newValue),
      change.oldValue === undefined ? undefined : migrateSettings(change.oldValue),
    );
  };
  chrome.storage.onChanged.addListener(listener);
  return () => chrome.storage.onChanged.removeListener(listener);
}

// ── ui 狀態 ──

export type RecBarCorner = 'br' | 'bl' | 'tr' | 'tl';

export interface UiState {
  /** 錄製條停靠的角落 */
  recBarCorner: RecBarCorner;
  /** 首次錄製提示已顯示次數 */
  recTipShownCount: number;
  /** 使用者已關掉首次錄製提示 */
  recTipDismissed: boolean;
  /** 截圖提示已顯示次數 */
  shotTipShownCount: number;
  /** 使用者已關掉截圖提示 */
  shotTipDismissed: boolean;
}

export const DEFAULT_UI_STATE: Readonly<UiState> = {
  recBarCorner: 'br',
  recTipShownCount: 0,
  recTipDismissed: false,
  shotTipShownCount: 0,
  shotTipDismissed: false,
};

const REC_BAR_CORNERS: readonly RecBarCorner[] = ['br', 'bl', 'tr', 'tl'];

/** 提示顯示次數：非負數字取整，其他用預設 */
function migrateCount(raw: unknown, fallback: number): number {
  return typeof raw === 'number' && Number.isFinite(raw) && raw >= 0 ? Math.floor(raw) : fallback;
}

/** 把任意儲存內容正規化成合法的 UiState（純函式） */
export function migrateUiState(raw: unknown): UiState {
  if (!isPlainObject(raw)) return { ...DEFAULT_UI_STATE };
  return {
    recBarCorner: REC_BAR_CORNERS.includes(raw.recBarCorner as RecBarCorner)
      ? (raw.recBarCorner as RecBarCorner)
      : DEFAULT_UI_STATE.recBarCorner,
    recTipShownCount: migrateCount(raw.recTipShownCount, DEFAULT_UI_STATE.recTipShownCount),
    recTipDismissed:
      typeof raw.recTipDismissed === 'boolean'
        ? raw.recTipDismissed
        : DEFAULT_UI_STATE.recTipDismissed,
    shotTipShownCount: migrateCount(raw.shotTipShownCount, DEFAULT_UI_STATE.shotTipShownCount),
    shotTipDismissed:
      typeof raw.shotTipDismissed === 'boolean'
        ? raw.shotTipDismissed
        : DEFAULT_UI_STATE.shotTipDismissed,
  };
}

/** 讀 ui 狀態；沒有 chrome.storage.local 時回預設值，讀取失敗往外拋 */
export async function getUiState(): Promise<UiState> {
  return migrateUiState(await readKey(UI_KEY));
}

/** 讀→合併→寫回；讀取失敗就 reject、不寫入 */
export function updateUiState(patch: Partial<UiState>): Promise<UiState> {
  return serialize(async () => {
    const local = requireLocalArea();
    const stored = await local.get(UI_KEY);
    const next = migrateUiState({ ...migrateUiState(stored?.[UI_KEY]), ...definedOnly(patch) });
    await local.set({ [UI_KEY]: next });
    return next;
  });
}

// ── 手動錄製狀態（T010）：storage.session 的 rec:<tabId> ──

/** 手動錄製中的狀態（architecture 第 5 節）；SW 被回收也不丟 */
export interface RecState {
  /** 開始時間（Unix 毫秒） */
  startedAt: number;
  meta: RecMeta;
  events: TimelineEvent[];
  dropped: { quota: number; expired: number };
  /** 最後一次同步來自 pagehide（頁面正要離開）；轉成 pending 是 T011 的事 */
  final?: boolean;
  /**
   * 最後一次收到 recSync 的時間（Unix 毫秒，T029）：沒有 pagehide 訊號就轉成 pending 時，用它當結束時間。
   * 剛開始、還沒收到任何同步時沒有
   */
  syncedAt?: number;
}

const REC_KEY_PREFIX = 'rec:';
/** 待取回打包的鍵前綴（T011 沿用）；這裡只在配額不足時用來找最舊的一筆 */
export const PENDING_KEY_PREFIX = 'pending:';
const SHOT_KEY_PREFIX = 'shot:';

const recKey = (tabId: number): string => `${REC_KEY_PREFIX}${tabId}`;
const pendingKey = (packId: string): string => `${PENDING_KEY_PREFIX}${packId}`;
const shotKey = (packId: string): string => `${SHOT_KEY_PREFIX}${packId}`;

const SESSION_LOCK_NAME = 'bugpack-session';

/** 沒有 Web Locks 時的退路，只管得到同一個 context */
const sessionChain = createChain();

/**
 * rec:／pending:／shot: 的寫入與刪除共用一把鎖（architecture 第 21.5 節）。
 * 用 Web Locks 是因為預覽頁也會寫 session，模組內的鏈管不到別的 context。
 * 不可巢狀：task 內只能呼叫未上鎖的內部函式（名稱帶 Unlocked），而且只做 storage 操作
 */
async function withSessionLock<T>(task: () => Promise<T>): Promise<T> {
  const { navigator } = globalThis as { navigator?: { locks?: LockManager } };
  if (!navigator?.locks) return sessionChain(task);
  return navigator.locks.request(SESSION_LOCK_NAME, task);
}

/** 有 chrome.storage.session 就回傳；content script 與測試環境沒有時回 null */
function getSessionArea(): chrome.storage.SessionStorageArea | null {
  const g = globalThis as {
    chrome?: { storage?: { session?: chrome.storage.SessionStorageArea } };
  };
  return g.chrome?.storage?.session ?? null;
}

/** 已對哪個 session 區設過存取層級（每個 SW 生命週期一次） */
let trustedArea: chrome.storage.SessionStorageArea | null = null;

/**
 * 取得 session 區，並確保存取層級維持 TRUSTED_CONTEXTS（content script 讀不到錄製內容）。
 * 設定失敗不擋讀寫：預設值本來就是 TRUSTED_CONTEXTS
 */
async function trustedSession(): Promise<chrome.storage.SessionStorageArea | null> {
  const session = getSessionArea();
  if (!session) return null;
  if (trustedArea !== session) {
    trustedArea = session;
    try {
      await session.setAccessLevel({ accessLevel: 'TRUSTED_CONTEXTS' });
    } catch {
      // 維持預設層級
    }
  }
  return session;
}

function isRecState(value: unknown): value is RecState {
  return (
    isPlainObject(value) &&
    typeof value.startedAt === 'number' &&
    isPlainObject(value.meta) &&
    Array.isArray(value.events) &&
    isPlainObject(value.dropped)
  );
}

/** 讀分頁的手動錄製狀態；沒在錄、格式壞掉或沒有 storage.session 回 undefined */
export async function getRec(tabId: number): Promise<RecState | undefined> {
  const session = await trustedSession();
  if (!session) return undefined;
  const key = recKey(tabId);
  const stored = await session.get(key);
  const value: unknown = stored?.[key];
  return isRecState(value) ? value : undefined;
}

function isQuotaError(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error);
  return /quota/i.test(message);
}

/** 寫入；配額不足回 false，其他錯誤往外拋 */
async function trySetUnlocked(
  session: chrome.storage.SessionStorageArea,
  items: Record<string, unknown>,
): Promise<boolean> {
  try {
    await session.set(items);
    return true;
  } catch (error) {
    if (!isQuotaError(error)) throw error;
    return false;
  }
}

/** 刪掉一筆 pending 與它的截圖；先刪截圖，中途失敗也不會留下孤兒圖 */
async function removePendingUnlocked(
  session: chrome.storage.SessionStorageArea,
  packId: string,
): Promise<void> {
  await session.remove(shotKey(packId));
  await session.remove(pendingKey(packId));
}

/** 刪掉 createdAt 最舊的一筆 pending（連同截圖）；沒有可刪的回 false */
async function removeOldestPendingUnlocked(
  session: chrome.storage.SessionStorageArea,
): Promise<boolean> {
  const all = await session.get(null);
  let oldestKey: string | undefined;
  let oldestAt = Infinity;
  for (const [key, value] of Object.entries(all ?? {})) {
    if (!key.startsWith(PENDING_KEY_PREFIX)) continue;
    const createdAt =
      isPlainObject(value) && typeof value.createdAt === 'number' ? value.createdAt : 0;
    if (createdAt < oldestAt) {
      oldestAt = createdAt;
      oldestKey = key;
    }
  }
  if (oldestKey === undefined) return false;
  await removePendingUnlocked(session, oldestKey.slice(PENDING_KEY_PREFIX.length));
  return true;
}

/**
 * 不動要寫的內容，靠騰出空間寫入（architecture 第 21.5 節「先丟圖、不丟事件」）：
 * 配額不足先清掉所有截圖重試，再刪最舊的一筆 pending 重試。都不夠回 false；其他錯誤往外拋
 */
async function setWithFreeingUnlocked(
  session: chrome.storage.SessionStorageArea,
  items: Record<string, unknown>,
): Promise<boolean> {
  if (await trySetUnlocked(session, items)) return true;
  for (const free of [dropShotImagesUnlocked, removeOldestPendingUnlocked]) {
    const freed = await free(session).catch(() => false);
    if (freed && (await trySetUnlocked(session, items))) return true;
  }
  return false;
}

async function setRecUnlocked(tabId: number, rec: RecState): Promise<RecState> {
  const session = await trustedSession();
  if (!session) throw new Error('chrome.storage.session 不可用');
  const key = recKey(tabId);
  if (await setWithFreeingUnlocked(session, { [key]: rec })) return rec;

  let current = rec;
  for (;;) {
    if (current.events.length === 0) throw new Error('storage.session 配額不足');
    const removed = Math.ceil(current.events.length / 2);
    current = {
      ...current,
      events: current.events.slice(removed),
      dropped: { ...current.dropped, quota: current.dropped.quota + removed },
    };
    if (await trySetUnlocked(session, { [key]: current })) return current;
  }
}

/**
 * 寫入分頁的手動錄製狀態，回傳實際寫入的內容。
 * 配額不足：先清掉所有截圖重試，再刪最舊的一筆 pending 重試；仍失敗就截掉較舊的一半事件
 * （計入 dropped.quota，輸出會註明）再試，截到沒有事件還寫不進去才往外拋。其他錯誤直接往外拋
 */
export function setRec(tabId: number, rec: RecState): Promise<RecState> {
  return withSessionLock(() => setRecUnlocked(tabId, rec));
}

/** 刪掉分頁的手動錄製狀態（停止、放棄、關分頁） */
export function removeRec(tabId: number): Promise<void> {
  return withSessionLock(async () => {
    const session = await trustedSession();
    await session?.remove(recKey(tabId));
  });
}

// ── 待取回打包（T011）：storage.session 的 pending:<packId> ──

/** navigation＝整頁跳轉自動結束（T011）；fallback＝複製失敗的備援（T018） */
export type PendingKind = 'navigation' | 'fallback';

/** 待取回打包的環境資訊（取自 rec:<tabId>.meta，再加上錄製起訖與丟棄筆數） */
export interface PendingMeta extends RecMeta {
  startedAt: number;
  endedAt: number;
  dropped: { quota: number; expired: number };
  note?: string;
  preset?: PromptPreset;
  /** 打包模式（T018 fallback 才帶：Dashcam 擷取的備援要維持 dashcam）；沒有＝manual（navigation 一定是手動錄製） */
  mode?: 'dashcam' | 'manual';
  /** 未擷取項目（T018 fallback 才帶，與抽屜一致）；沒有＝空 */
  notCaptured?: string[];
  /** 預覽頁直接從「複製截圖」這一步開始（fallback 才帶，architecture 第 21.6 節） */
  copyStep?: 'image';
}

/** 待取回打包（architecture 第 5 節）；preview 讀取後不刪，重新整理仍可看 */
export interface PendingPack {
  packId: string;
  tabId: number;
  kind: PendingKind;
  /** 建立時間（Unix 毫秒），TTL 與配額不足時刪最舊的都看它 */
  createdAt: number;
  events: TimelineEvent[];
  meta: PendingMeta;
  /** 使用者已從圖示（之後是 Popup）取回過：徽章不再顯示「1」，打包本身保留到丟掉或 TTL */
  retrieved?: boolean;
}

function isPendingPack(value: unknown): value is PendingPack {
  return (
    isPlainObject(value) &&
    typeof value.packId === 'string' &&
    typeof value.tabId === 'number' &&
    (value.kind === 'navigation' || value.kind === 'fallback') &&
    typeof value.createdAt === 'number' &&
    Array.isArray(value.events) &&
    isPlainObject(value.meta) &&
    typeof value.meta.url === 'string' &&
    typeof value.meta.startedAt === 'number' &&
    typeof value.meta.endedAt === 'number' &&
    isPlainObject(value.meta.dropped)
  );
}

/** 列出全部待取回打包（可依 kind 篩選），依 createdAt 由舊到新；格式壞掉的略過 */
export async function listPending(kind?: PendingKind): Promise<PendingPack[]> {
  const session = await trustedSession();
  if (!session) return [];
  const all = (await session.get(null)) ?? {};
  const packs: PendingPack[] = [];
  for (const [key, value] of Object.entries(all)) {
    if (!key.startsWith(PENDING_KEY_PREFIX) || !isPendingPack(value)) continue;
    if (kind !== undefined && value.kind !== kind) continue;
    packs.push(value);
  }
  return packs.sort((a, b) => a.createdAt - b.createdAt);
}

/** 讀一筆待取回打包；不存在、格式壞掉或沒有 storage.session 回 undefined（不判斷過期，由呼叫端決定） */
export async function getPending(packId: string): Promise<PendingPack | undefined> {
  const session = await trustedSession();
  if (!session) return undefined;
  const key = pendingKey(packId);
  const stored = await session.get(key);
  const value: unknown = stored?.[key];
  return isPendingPack(value) ? value : undefined;
}

async function setPendingUnlocked(pack: PendingPack): Promise<PendingPack> {
  const session = await trustedSession();
  if (!session) throw new Error('chrome.storage.session 不可用');
  const key = pendingKey(pack.packId);
  if (await setWithFreeingUnlocked(session, { [key]: pack })) return pack;

  let current = pack;
  for (;;) {
    if (current.events.length === 0) throw new Error('storage.session 配額不足');
    const removed = Math.ceil(current.events.length / 2);
    current = {
      ...current,
      events: current.events.slice(removed),
      meta: {
        ...current.meta,
        dropped: { ...current.meta.dropped, quota: current.meta.dropped.quota + removed },
      },
    };
    if (await trySetUnlocked(session, { [key]: current })) return current;
  }
}

/**
 * 寫入待取回打包，回傳實際寫入的內容。
 * 配額不足：先清掉所有截圖重試，再刪最舊的一筆 pending 重試；仍失敗就截掉較舊的一半事件
 * （計入 meta.dropped.quota，輸出會註明）再試，截到沒有事件還寫不進去才往外拋
 */
export function setPending(pack: PendingPack): Promise<PendingPack> {
  return withSessionLock(() => setPendingUnlocked(pack));
}

/** 刪掉一筆待取回打包，連同它的截圖 */
export function removePending(packId: string): Promise<void> {
  return withSessionLock(async () => {
    const session = await trustedSession();
    if (session) await removePendingUnlocked(session, packId);
  });
}

// ── 截圖（architecture 第 21.5 節）：storage.session 的 shot:<packId>，與 pending: 分開存 ──

/** 一筆打包的截圖；沒有這筆＝截圖設定關閉 */
export interface ShotRecord {
  packId: string;
  /** 建立時間（Unix 毫秒），超過張數上限時先清最舊的 */
  createdAt: number;
  status: ShotStatus;
  kind: ScreenshotKind;
  /** 只有 status 為 ok 時才有 */
  dataUrl?: string;
}

const SHOT_STATUSES: readonly ShotStatus[] = ['ok', 'failed', 'otherSite', 'removed'];
const SHOT_KINDS: readonly ScreenshotKind[] = ['capture', 'afterNavigation'];

function hasImage(record: ShotRecord): boolean {
  return record.status === 'ok' && !!record.dataUrl;
}

function isShotRecord(value: unknown): value is ShotRecord {
  return (
    isPlainObject(value) &&
    typeof value.packId === 'string' &&
    typeof value.createdAt === 'number' &&
    SHOT_STATUSES.includes(value.status as ShotStatus) &&
    SHOT_KINDS.includes(value.kind as ScreenshotKind) &&
    (value.dataUrl === undefined || typeof value.dataUrl === 'string')
  );
}

/** 同一筆紀錄去掉圖片，換成指定狀態 */
function withoutImage(record: ShotRecord, status: ShotStatus): ShotRecord {
  return { packId: record.packId, createdAt: record.createdAt, status, kind: record.kind };
}

/** 把指定的紀錄改成 failed 並清掉圖片；沒有要改的不寫入 */
async function failShotsUnlocked(
  session: chrome.storage.SessionStorageArea,
  records: readonly ShotRecord[],
): Promise<void> {
  if (records.length === 0) return;
  await session.set(
    Object.fromEntries(records.map((r) => [shotKey(r.packId), withoutImage(r, 'failed')])),
  );
}

/** 從整份 session 內容挑出有圖的紀錄，由舊到新 */
function shotsWithImage(all: Record<string, unknown>): ShotRecord[] {
  return Object.entries(all)
    .filter(([key]) => key.startsWith(SHOT_KEY_PREFIX))
    .map(([, value]) => value)
    .filter(isShotRecord)
    .filter(hasImage)
    .sort((a, b) => a.createdAt - b.createdAt);
}

/** 清掉所有截圖的圖片（紀錄留著，狀態改 failed）；沒有圖可清回 false */
async function dropShotImagesUnlocked(
  session: chrome.storage.SessionStorageArea,
): Promise<boolean> {
  const shots = shotsWithImage((await session.get(null)) ?? {});
  await failShotsUnlocked(session, shots);
  return shots.length > 0;
}

/** 讀一筆打包的截圖；不存在、格式壞掉或沒有 storage.session 回 undefined */
export async function getShot(packId: string): Promise<ShotRecord | undefined> {
  const session = await trustedSession();
  if (!session) return undefined;
  const key = shotKey(packId);
  const stored = await session.get(key);
  const value: unknown = stored?.[key];
  return isShotRecord(value) ? value : undefined;
}

async function setShotUnlocked(record: ShotRecord): Promise<ShotRecord> {
  const failed = withoutImage(record, 'failed');
  const session = await trustedSession();
  if (!session) return failed;
  const all = (await session.get(null)) ?? {};
  if (!(pendingKey(record.packId) in all)) return failed;

  const key = shotKey(record.packId);
  try {
    let next = record;
    if (hasImage(record)) {
      // 先騰出位置才寫新圖：先寫再清會撞到配額
      const others = shotsWithImage(all).filter((r) => r.packId !== record.packId);
      const excess = others.length - (LIMITS.shotMaxStored - 1);
      await failShotsUnlocked(session, others.slice(0, Math.max(0, excess)));
    } else {
      next = withoutImage(record, record.status === 'ok' ? 'failed' : record.status);
    }
    await session.set({ [key]: next });
    return next;
  } catch {
    // 只放棄圖片，不動 pending:／rec:
    await session.set({ [key]: failed });
    return failed;
  }
}

/**
 * 寫入一筆打包的截圖，回傳實際結果；永不 reject，呼叫端只看回傳的 status。
 * 沒有對應的 pending:、配額不足、沒有 storage.session 都回 failed
 */
export async function setShot(record: ShotRecord): Promise<ShotRecord> {
  try {
    return await withSessionLock(() => setShotUnlocked(record));
  } catch {
    return withoutImage(record, 'failed');
  }
}

/** 刪掉一筆打包的截圖紀錄 */
export function removeShot(packId: string): Promise<void> {
  return withSessionLock(async () => {
    const session = await trustedSession();
    await session?.remove(shotKey(packId));
  });
}

/** 刪掉沒有對應 pending: 的截圖紀錄 */
export function purgeOrphanShots(): Promise<void> {
  return withSessionLock(async () => {
    const session = await trustedSession();
    if (!session) return;
    const all = (await session.get(null)) ?? {};
    for (const key of Object.keys(all)) {
      if (!key.startsWith(SHOT_KEY_PREFIX)) continue;
      if (pendingKey(key.slice(SHOT_KEY_PREFIX.length)) in all) continue;
      await session.remove(key);
    }
  });
}
