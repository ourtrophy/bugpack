// Popup（S1，T012）：依分頁狀態顯示 A～G 其中一種與對應的主按鈕；美術依據 docs/reviews/R011
// - 所有查詢並行、全部到齊才畫第一次（不閃、不跳高度）；ping 逾時就當作沒注入（狀態 B）
// - 會產生動作的按鈕：先送 popupCommand 給 SW，再關掉 Popup；只有狀態 E「重新啟用」留在原地重新判斷
// - 不在 Popup 內請求權限（F4）；固定亮色，不做 dark
import { Fragment, type ComponentChildren } from 'preact';
import { useCallback, useEffect, useRef, useState } from 'preact/hooks';
import { t } from '../shared/i18n.ts';
import { CAPTURE_COMMAND, MANUAL_REC_COMMAND, type ShortcutMap } from '../shared/shortcuts.ts';
import type { UserSettings } from '../types/index.ts';
import type { PopupCommandName } from '../types/messages.ts';
import {
  BUFFER_FULL_SEC,
  decidePopupState,
  domainParamOf,
  enableFirstMatchingDomain,
  findRetrievedNavigation,
  formatClock,
  matchingDomains,
  splitDuration,
  type PendingLike,
  type PopupState,
} from './state.ts';

/** Popup 要看的分頁 */
export interface PopupTab {
  id: number;
  url?: string;
}

/** 對外的依賴（chrome.*、storage）：單元測試以假物件替換；實作在 main.tsx */
export interface PopupDeps {
  now(): number;
  /** 待取回打包的存活時間（毫秒） */
  pendingTtlMs: number;
  /** 目前分頁；找不到回 undefined */
  getTab(): Promise<PopupTab | undefined>;
  getSettings(): Promise<UserSettings>;
  updateSettings(patch: Partial<UserSettings>): Promise<UserSettings>;
  /** permissions.contains({ origins: [pattern] }) */
  hasPermission(pattern: string): Promise<boolean>;
  /** 分頁 ISOLATED 的回覆；沒回應或逾時回 undefined */
  ping(tabId: number): Promise<{ dashcam: boolean; bufferedSec?: number } | undefined>;
  /** 手動錄製狀態；沒在錄回 undefined */
  getRec(tabId: number): Promise<{ startedAt: number; eventCount: number } | undefined>;
  listPending(): Promise<PendingLike[]>;
  loadShortcuts(): Promise<ShortcutMap>;
  /** 送 popupCommand 給 SW；SW 回覆（或短暫逾時）後 resolve */
  sendCommand(command: PopupCommandName, tabId: number): Promise<void>;
  openOptions(): void;
  /** 設定頁並預填網域（狀態 C） */
  openOptionsForDomain(domain: string): void;
  /** chrome://extensions 的 BugPack 詳情頁（狀態 F 的 file://） */
  openExtensionDetails(): void;
  close(): void;
}

export interface PopupSnapshot {
  tab: PopupTab;
  settings: UserSettings;
  state: PopupState;
  shortcuts: ShortcutMap;
  /** 查詢完成的時間：狀態 A 的秒數從這裡往上加 */
  loadedAt: number;
  /** 分頁有已取回、沒過期的跳轉打包：狀態 A、B、C、E 顯示「重新開啟上一次的打包結果」（T028） */
  reopenable: boolean;
}

/**
 * 並行查完所有資料、算出狀態。
 * 分頁找不到或設定讀取失敗 → reject（畫面顯示一行錯誤）；其餘查詢失敗各自當作「沒有」
 */
export async function loadSnapshot(deps: PopupDeps): Promise<PopupSnapshot> {
  const tab = await deps.getTab();
  if (!tab) throw new Error('找不到目前的分頁');

  const settingsAndGranted = deps.getSettings().then(async (settings) => {
    const enabled = matchingDomains(tab.url, settings.dashcamDomains).filter(
      (domain) => domain.enabled,
    );
    const checks = await Promise.all(
      enabled.map((domain) => deps.hasPermission(domain.pattern).catch(() => false)),
    );
    return {
      settings,
      granted: enabled.filter((_, i) => checks[i] === true).map((domain) => domain.pattern),
    };
  });

  const [{ settings, granted }, pong, rec, pending, shortcuts] = await Promise.all([
    settingsAndGranted,
    deps.ping(tab.id).catch(() => undefined),
    deps.getRec(tab.id).catch(() => undefined),
    deps.listPending().catch((): PendingLike[] => []),
    deps.loadShortcuts().catch((): ShortcutMap => null),
  ]);

  const loadedAt = deps.now();
  const state = decidePopupState({
    tabId: tab.id,
    url: tab.url,
    domains: settings.dashcamDomains,
    granted,
    pong,
    rec,
    pending,
    now: loadedAt,
    pendingTtlMs: deps.pendingTtlMs,
  });
  const reopenable =
    findRetrievedNavigation(pending, tab.id, loadedAt, deps.pendingTtlMs) !== undefined;
  return { tab, settings, state, shortcuts, loadedAt, reopenable };
}

// ── 樣式常數（R011 第 3 節）──

const FOCUS_RING =
  'focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-blue-600 focus-visible:ring-offset-2 focus-visible:ring-offset-white';
const PRIMARY_BUTTON = `group w-full min-h-[40px] px-3 py-2 rounded-md bg-blue-600 text-white text-[14px] leading-[20px] font-semibold transition-colors duration-150 hover:bg-blue-700 active:bg-blue-800 disabled:opacity-60 ${FOCUS_RING}`;
const SECONDARY_BUTTON = `group w-full min-h-[36px] px-3 py-1.5 rounded-md border border-slate-300 bg-white text-slate-800 text-[13px] leading-[18px] font-medium transition-colors duration-150 hover:bg-slate-100 hover:text-slate-900 hover:border-slate-400 active:bg-slate-200 disabled:opacity-60 ${FOCUS_RING}`;
const KBD_BASE =
  'shrink-0 whitespace-nowrap rounded border px-1.5 py-[1px] bp-font-sans text-[13px] leading-[18px] font-normal tracking-[-0.01em] tabular-nums';
const KBD_ON_PRIMARY = `${KBD_BASE} bg-blue-700/80 border-blue-500/60 text-blue-50 group-hover:bg-blue-800/75`;
const KBD_ON_SECONDARY = `${KBD_BASE} bg-slate-100 border-slate-200 text-slate-600 group-hover:bg-white`;
const LINK_FOCUS =
  'focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-blue-600 focus-visible:ring-offset-2 focus-visible:ring-offset-slate-50';
const TEXT_LINK = `inline-flex items-center gap-1.5 min-h-[24px] rounded bg-transparent text-[13px] leading-[18px] font-medium text-blue-700 hover:text-blue-800 hover:underline underline-offset-2 active:text-blue-900 disabled:opacity-50 ${LINK_FOCUS}`;
const DANGER_LINK = `inline-flex items-center gap-1.5 min-h-[24px] rounded bg-transparent text-[13px] leading-[18px] font-medium text-red-700 hover:text-red-800 hover:underline underline-offset-2 active:text-red-900 disabled:opacity-50 ${LINK_FOCUS}`;
/** 「重新開啟上一次的打包結果」：白底 <main> 上的第三層文字連結（焦點環外距用白色，R013 第 1.4 節） */
const REOPEN_LINK = `inline-flex items-center gap-1.5 min-h-[24px] rounded bg-transparent text-[13px] leading-[18px] font-medium text-blue-700 hover:text-blue-800 hover:underline underline-offset-2 active:text-blue-900 disabled:opacity-50 ${FOCUS_RING}`;
const FOOTER = 'flex-none px-4 py-2.5 border-t border-slate-200 bg-slate-50/70';
const TITLE = 'text-[14px] leading-[20px] font-semibold text-slate-900';
const SUBTITLE = 'mt-0.5 text-[13px] leading-[18px] text-slate-600';
const DESCRIPTION = 'mt-1 text-[13px] leading-[19px] text-slate-600';

// ── 小元件 ──

/** 把語系字串裡的佔位符換成元件（做法同歡迎頁的 AutoHosts：先塞控制字元再切開） */
function rich(key: string, nodes: ComponentChildren[]): ComponentChildren {
  const marks = nodes.map((_, i) => String.fromCharCode(i + 1));
  const text = t(key, marks);
  const parts = text.split(/([\u0001-\u0008])/);
  return parts.map((part, i) => {
    const index = marks.indexOf(part);
    return <Fragment key={i}>{index < 0 ? part : nodes[index]}</Fragment>;
  });
}

/** 原創幾何圖示：兩條水平滑桿（設定） */
function IconSliders() {
  return (
    <svg
      width="14"
      height="14"
      viewBox="0 0 16 16"
      fill="none"
      stroke="currentColor"
      stroke-width="1.5"
      stroke-linecap="round"
      stroke-linejoin="round"
      aria-hidden="true"
      class="shrink-0"
    >
      <path d="M2.5 5h7M12.5 5h1M2.5 11h1M6.5 11h7" />
      <circle cx="11" cy="5" r="1.5" />
      <circle cx="5" cy="11" r="1.5" />
    </svg>
  );
}

/** 圓內的線條圖示：減號（已停用）或斜線（無法使用） */
function IconCircle({ path }: { path: string }) {
  return (
    <svg
      width="14"
      height="14"
      viewBox="0 0 16 16"
      fill="none"
      stroke="currentColor"
      stroke-width="1.5"
      stroke-linecap="round"
      aria-hidden="true"
      class="text-slate-500"
    >
      <circle cx="8" cy="8" r="5.5" />
      <path d={path} />
    </svg>
  );
}

function IconChevron() {
  return (
    <svg
      width="14"
      height="14"
      viewBox="0 0 16 16"
      fill="none"
      stroke="currentColor"
      stroke-width="1.5"
      stroke-linecap="round"
      stroke-linejoin="round"
      aria-hidden="true"
      class="shrink-0 text-blue-600/80"
    >
      <path d="M6 3.5 10.5 8 6 12.5" />
    </svg>
  );
}

/** 「重新開啟」用的逆時針返回弧線箭頭（R013 第 1.4 節，原創幾何線段） */
function IconReopen() {
  return (
    <svg
      width="14"
      height="14"
      viewBox="0 0 16 16"
      fill="none"
      stroke="currentColor"
      stroke-width="1.5"
      stroke-linecap="round"
      stroke-linejoin="round"
      aria-hidden="true"
      class="shrink-0 text-blue-600/80"
    >
      <path d="M3.5 7A4.5 4.5 0 1 1 5 11.2" />
      <path d="M3.5 3.8V7h3.2" />
    </svg>
  );
}

function IconAlert() {
  return (
    <svg
      width="14"
      height="14"
      viewBox="0 0 16 16"
      fill="none"
      stroke="currentColor"
      stroke-width="1.5"
      stroke-linecap="round"
      stroke-linejoin="round"
      aria-hidden="true"
      class="shrink-0 mt-[2px] text-red-700"
    >
      <path d="M8 2.5 14 13H2L8 2.5Z" />
      <path d="M8 6.5v3M8 11.3v.2" />
    </svg>
  );
}

const DOT: Record<'A' | 'B' | 'C' | 'D' | 'G', string> = {
  A: 'w-2 h-2 rounded-full bg-emerald-600 ring-[3px] ring-emerald-100',
  B: 'w-2 h-2 rounded-full bg-amber-600 ring-[3px] ring-amber-100',
  C: 'w-2 h-2 rounded-full border-2 border-slate-500 bg-white',
  D: 'w-2 h-2 rounded-full bg-red-600 bp-rec-dot',
  G: 'w-2 h-2 rounded-full bg-blue-600 ring-[3px] ring-blue-100',
};

/** 狀態指示：顏色之外形狀也不同（實心點／空心圈／呼吸紅點／減號圓／斜線圓） */
function Indicator({ kind }: { kind: PopupState['kind'] }) {
  if (kind === 'E') return <IconCircle path="M5.5 8h5" />;
  if (kind === 'F') return <IconCircle path="M4.2 4.2l7.6 7.6" />;
  return <span aria-hidden="true" class={DOT[kind]} />;
}

/** 狀態區：左 16px 指示槽＋右文字欄 */
function StatusRow({ kind, children }: { kind: PopupState['kind']; children: ComponentChildren }) {
  return (
    <div class="flex items-start gap-2">
      <span class="w-4 h-5 shrink-0 flex items-center justify-center">
        <Indicator kind={kind} />
      </span>
      <div class="min-w-0 flex-1">{children}</div>
    </div>
  );
}

interface ActionButtonProps {
  variant: 'primary' | 'secondary';
  label: string;
  /** 實際綁定的按鍵；空字串或 undefined 就不畫 kbd、文字置中 */
  shortcut?: string;
  disabled: boolean;
  onClick(): void;
}

function ActionButton({ variant, label, shortcut, disabled, onClick }: ActionButtonProps) {
  const primary = variant === 'primary';
  const hasKey = typeof shortcut === 'string' && shortcut.length > 0;
  return (
    <button
      type="button"
      data-testid={primary ? 'popup-primary' : 'popup-secondary'}
      class={`${primary ? PRIMARY_BUTTON : SECONDARY_BUTTON} flex items-center gap-2 ${
        hasKey ? 'justify-between text-left' : 'justify-center text-center'
      }`}
      disabled={disabled}
      onClick={onClick}
    >
      <span class="min-w-0">{label}</span>
      {hasKey && (
        <kbd data-testid="popup-kbd" class={primary ? KBD_ON_PRIMARY : KBD_ON_SECONDARY}>
          {shortcut}
        </kbd>
      )}
    </button>
  );
}

function Header({ onSettings }: { onSettings(): void }) {
  return (
    <header class="flex-none flex items-center justify-between gap-2 px-4 py-2.5 border-b border-slate-200 bg-white">
      <h1 class="text-[15px] leading-[22px] font-semibold tracking-[-0.01em] text-slate-900 select-none">
        BugPack
      </h1>
      <button
        type="button"
        data-testid="popup-settings"
        class="shrink-0 inline-flex items-center gap-1.5 h-7 px-2 -mr-2 rounded bg-transparent text-slate-600 text-[13px] leading-[18px] font-medium whitespace-nowrap hover:bg-slate-100 hover:text-slate-900 active:bg-slate-200 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-blue-600 focus-visible:ring-offset-1"
        onClick={onSettings}
      >
        <IconSliders />
        {t('popupSettings')}
      </button>
    </header>
  );
}

// ── 各狀態的文字 ──

function eventCountLabel(count: number): string {
  return count === 1 ? t('popupEventsOne') : t('popupEvents', count);
}

function durationLabel(totalSec: number): string {
  const { min, secText, sec } = splitDuration(totalSec);
  return min > 0 ? t('popupDurationMinSec', [min, secText]) : t('popupDurationSec', sec);
}

/** 狀態 D 的底部列：放棄連結 ↔ 就地紅色確認列（焦點落在「繼續錄」，Esc 退回） */
function DiscardFooter({ disabled, onDiscard }: { disabled: boolean; onDiscard(): void }) {
  const [confirming, setConfirming] = useState(false);
  const cancelRef = useRef<HTMLButtonElement>(null);
  const linkRef = useRef<HTMLButtonElement>(null);
  /** 只有「從確認列退回」才把焦點還給連結；第一次畫出來不搶焦點 */
  const wasConfirming = useRef(false);

  useEffect(() => {
    if (confirming) cancelRef.current?.focus();
    else if (wasConfirming.current) linkRef.current?.focus();
    wasConfirming.current = confirming;
  }, [confirming]);

  if (!confirming) {
    return (
      <footer class={FOOTER}>
        <button
          ref={linkRef}
          type="button"
          data-testid="popup-footer-link"
          class={DANGER_LINK}
          disabled={disabled}
          onClick={() => setConfirming(true)}
        >
          {t('popupDiscardRec')}
        </button>
      </footer>
    );
  }
  return (
    <footer
      data-testid="popup-discard-confirm-row"
      role="group"
      aria-labelledby="popup-discard-question"
      class="flex-none px-4 py-3 border-t border-red-200 bg-red-50"
      onKeyDown={(event) => {
        if (event.key !== 'Escape') return;
        event.preventDefault();
        event.stopPropagation();
        setConfirming(false);
      }}
    >
      <p
        id="popup-discard-question"
        class="flex items-start gap-1.5 text-[13px] leading-[18px] font-semibold text-red-900"
      >
        <IconAlert />
        <span class="min-w-0">{t('popupDiscardRecConfirm')}</span>
      </p>
      <div class="mt-2.5 pl-5 flex items-center gap-2">
        <button
          type="button"
          data-testid="popup-discard-confirm"
          class="h-7 px-2.5 rounded bg-red-600 text-white text-[13px] leading-[18px] font-semibold whitespace-nowrap hover:bg-red-700 active:bg-red-800 disabled:opacity-60 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-red-600 focus-visible:ring-offset-1 focus-visible:ring-offset-red-50"
          disabled={disabled}
          onClick={onDiscard}
        >
          {t('popupDiscardRecYes')}
        </button>
        <button
          ref={cancelRef}
          type="button"
          data-testid="popup-discard-cancel"
          class="h-7 px-2.5 rounded border border-slate-300 bg-white text-slate-800 text-[13px] leading-[18px] font-medium whitespace-nowrap hover:bg-slate-100 hover:text-slate-900 active:bg-slate-200 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-blue-600 focus-visible:ring-offset-1 focus-visible:ring-offset-red-50"
          onClick={() => setConfirming(false)}
        >
          {t('popupDiscardRecNo')}
        </button>
      </div>
    </footer>
  );
}

// ── 主畫面 ──

type View =
  { status: 'loading' } | { status: 'error' } | { status: 'ready'; snapshot: PopupSnapshot };

export function Popup({ deps }: { deps: PopupDeps }) {
  const [view, setView] = useState<View>({ status: 'loading' });
  const [now, setNow] = useState(() => deps.now());
  const [busy, setBusy] = useState(false);
  const [reenableFailed, setReenableFailed] = useState(false);
  const alive = useRef(true);

  const reload = useCallback(async (): Promise<void> => {
    try {
      const snapshot = await loadSnapshot(deps);
      if (!alive.current) return;
      setNow(deps.now());
      setView({ status: 'ready', snapshot });
    } catch {
      if (alive.current) setView({ status: 'error' });
    }
  }, [deps]);

  useEffect(() => {
    alive.current = true;
    void reload();
    return () => {
      alive.current = false;
    };
  }, [reload]);

  // 第一個狀態畫出來後，拿掉 index.html 給載入中預留的高度（改由內容決定）
  useEffect(() => {
    if (view.status !== 'loading') document.body.classList.add('bp-ready');
  }, [view.status]);

  const snapshot = view.status === 'ready' ? view.snapshot : null;
  const kind = snapshot?.state.kind;
  const tabId = snapshot?.tab.id;

  // A 的「已保留 N 秒」與 D 的計時每秒往前走；D 順便更新事件數與開始時間（T028：錄製在別處重新開始時計時歸零），
  // 錄製被別處結束就整個重查
  useEffect(() => {
    if (tabId === undefined || (kind !== 'A' && kind !== 'D')) return;
    const timer = setInterval(() => {
      setNow(deps.now());
      if (kind !== 'D') return;
      void deps.getRec(tabId).then(
        (rec) => {
          if (!alive.current) return;
          if (!rec) {
            void reload();
            return;
          }
          setView((current) =>
            current.status === 'ready' && current.snapshot.state.kind === 'D'
              ? {
                  status: 'ready',
                  snapshot: {
                    ...current.snapshot,
                    state: {
                      ...current.snapshot.state,
                      startedAt: rec.startedAt,
                      eventCount: rec.eventCount,
                    },
                  },
                }
              : current,
          );
        },
        () => {},
      );
    }, 1_000);
    return () => clearInterval(timer);
  }, [deps, kind, tabId, reload]);

  /** 先把指令交給 SW，再關掉 Popup（訊息沒送出去就關窗會掉指令） */
  const run = (command: PopupCommandName): void => {
    if (busy || tabId === undefined) return;
    setBusy(true);
    void deps
      .sendCommand(command, tabId)
      .catch(() => {})
      .then(() => deps.close());
  };

  const openSettings = (): void => {
    deps.openOptions();
    deps.close();
  };

  const reenable = (): void => {
    if (busy || !snapshot) return;
    setBusy(true);
    setReenableFailed(false);
    const url = snapshot.tab.url;
    // T028：先讀最新設定再只改第一筆符合的停用網域，不用開 Popup 當下的舊快照覆寫（Popup 開著時設定頁可能改過）
    void deps
      .getSettings()
      .then((latest) =>
        deps.updateSettings({
          dashcamDomains: enableFirstMatchingDomain(url, latest.dashcamDomains),
        }),
      )
      .then(
        // 不關 Popup：原地重新判斷（通常轉成 B，使用者接著按「重新整理並開始記錄」）
        () => reload(),
        () => {
          if (alive.current) setReenableFailed(true);
        },
      )
      .finally(() => {
        if (alive.current) setBusy(false);
      });
  };

  const shortcutOf = (command: string): string | undefined => snapshot?.shortcuts?.[command];
  const manualKey = shortcutOf(MANUAL_REC_COMMAND);

  // 找回已打開過的跳轉打包（T028，R010 #6）：只放在狀態 A、B、C、E 的按鈕區下方；送既有的 openPending
  const reopenLink: ComponentChildren = snapshot?.reopenable ? (
    <div class="mt-2.5">
      <button
        type="button"
        data-testid="popup-reopen-pack"
        class={REOPEN_LINK}
        disabled={busy}
        onClick={() => run('openPending')}
      >
        <IconReopen />
        <span>{t('popupReopenPack')}</span>
      </button>
    </div>
  ) : null;

  let body: ComponentChildren = null;
  let footer: ComponentChildren = null;

  if (view.status === 'error') {
    body = (
      <p
        data-testid="popup-error"
        role="alert"
        class="text-[13px] leading-[19px] font-medium text-red-700"
      >
        {t('popupLoadError')}
      </p>
    );
  } else if (snapshot) {
    const { state, tab } = snapshot;
    switch (state.kind) {
      case 'A': {
        const elapsedSec = Math.max(0, Math.floor((now - snapshot.loadedAt) / 1000));
        const buffered = Math.min(BUFFER_FULL_SEC, state.bufferedSec + elapsedSec);
        body = (
          <>
            <StatusRow kind="A">
              <p data-testid="popup-status-title" class={TITLE}>
                {t('popupATitle')}
              </p>
              <p class="mt-0.5 flex items-baseline gap-1.5 min-w-0 text-[13px] leading-[18px] text-slate-600">
                {state.host && (
                  <>
                    <span data-testid="popup-host" class="truncate min-w-0" title={state.host}>
                      {state.host}
                    </span>
                    <span aria-hidden="true" class="shrink-0 text-slate-400">
                      ·
                    </span>
                  </>
                )}
                <span data-testid="popup-buffered" class="shrink-0 whitespace-nowrap tabular-nums">
                  {buffered >= BUFFER_FULL_SEC
                    ? t('popupBufferedFull')
                    : t('popupBuffered', buffered)}
                </span>
              </p>
            </StatusRow>
            <div class="mt-3.5 flex flex-col gap-2">
              <ActionButton
                variant="primary"
                label={t(buffered >= BUFFER_FULL_SEC ? 'popupCapture' : 'popupCaptureBuffered')}
                shortcut={shortcutOf(CAPTURE_COMMAND)}
                disabled={busy}
                onClick={() => run('capture')}
              />
              <ActionButton
                variant="secondary"
                label={t('popupStartManual')}
                shortcut={manualKey}
                disabled={busy}
                onClick={() => run('toggleManual')}
              />
            </div>
            {reopenLink}
          </>
        );
        break;
      }
      case 'B':
        body = (
          <>
            <StatusRow kind="B">
              <p data-testid="popup-status-title" class={TITLE}>
                {t('popupBTitle')}
              </p>
              <p class={DESCRIPTION}>{t('popupBDesc')}</p>
            </StatusRow>
            <div class="mt-3.5 flex flex-col gap-2">
              <ActionButton
                variant="primary"
                label={t('popupReload')}
                disabled={busy}
                onClick={() => run('reloadAndRecord')}
              />
              <ActionButton
                variant="secondary"
                label={t('popupUseManual')}
                shortcut={manualKey}
                disabled={busy}
                onClick={() => run('toggleManual')}
              />
            </div>
            {reopenLink}
          </>
        );
        break;
      case 'C':
      case 'E': {
        const isC = state.kind === 'C';
        let hostname = '';
        try {
          hostname = tab.url ? new URL(tab.url).hostname : '';
        } catch {
          hostname = '';
        }
        body = (
          <>
            <StatusRow kind={state.kind}>
              <p data-testid="popup-status-title" class={TITLE}>
                {t(isC ? 'popupCTitle' : 'popupETitle')}
              </p>
              <p class={DESCRIPTION}>{t(isC ? 'popupCDesc' : 'popupEDesc')}</p>
            </StatusRow>
            <div class="mt-3.5 flex flex-col gap-2">
              <ActionButton
                variant="primary"
                label={t('popupStartManual')}
                shortcut={manualKey}
                disabled={busy}
                onClick={() => run('toggleManual')}
              />
            </div>
            {reopenLink}
          </>
        );
        footer = isC ? (
          <footer class={FOOTER}>
            <button
              type="button"
              data-testid="popup-footer-link"
              class={`${TEXT_LINK} w-full justify-between gap-2 text-left`}
              disabled={busy}
              onClick={() => {
                deps.openOptionsForDomain(domainParamOf(tab.url));
                deps.close();
              }}
            >
              <span class="min-w-0 flex-1">
                {rich('popupEnableOn', [
                  <span
                    data-testid="popup-link-host"
                    class="inline-block max-w-[244px] truncate align-bottom bp-font-mono text-[13px]"
                    title={hostname}
                  >
                    {hostname}
                  </span>,
                ])}
              </span>
              <IconChevron />
            </button>
          </footer>
        ) : (
          <footer class={FOOTER}>
            <button
              type="button"
              data-testid="popup-footer-link"
              class={TEXT_LINK}
              disabled={busy}
              onClick={reenable}
            >
              {t('popupReenable')}
            </button>
            {reenableFailed && (
              <p
                data-testid="popup-reenable-error"
                role="alert"
                class="mt-1 text-[13px] leading-[18px] font-medium text-red-700"
              >
                {t('popupReenableError')}
              </p>
            )}
          </footer>
        );
        break;
      }
      case 'D':
        body = (
          <>
            <StatusRow kind="D">
              <p
                data-testid="popup-status-title"
                class="flex items-baseline flex-wrap gap-x-1.5 text-[14px] leading-[20px]"
              >
                <span class="font-semibold text-red-700 whitespace-nowrap">
                  {t('popupRecording')}
                </span>
                <span
                  data-testid="popup-clock"
                  class="font-semibold text-slate-900 tabular-nums whitespace-nowrap"
                >
                  {formatClock(now - state.startedAt)}
                </span>
                <span aria-hidden="true" class="text-slate-400">
                  ·
                </span>
                <span
                  data-testid="popup-event-count"
                  class="text-[13px] leading-[20px] font-medium text-slate-600 tabular-nums whitespace-nowrap"
                >
                  {eventCountLabel(state.eventCount)}
                </span>
              </p>
              {state.host && (
                <p data-testid="popup-host" class={`${SUBTITLE} truncate`} title={state.host}>
                  {state.host}
                </p>
              )}
            </StatusRow>
            <div class="mt-3.5 flex flex-col gap-2">
              <ActionButton
                variant="primary"
                label={t('popupStop')}
                shortcut={manualKey}
                disabled={busy}
                onClick={() => run('toggleManual')}
              />
            </div>
          </>
        );
        footer = <DiscardFooter disabled={busy} onDiscard={() => run('discardManual')} />;
        break;
      case 'F':
        body =
          state.reason === 'file' ? (
            <>
              <StatusRow kind="F">
                <p data-testid="popup-status-title" class={TITLE}>
                  {t('popupFTitle')}
                </p>
              </StatusRow>
              <p class="mt-1.5 pl-6 text-[13px] leading-[19px] text-slate-600">
                {rich('popupFFileDesc', [
                  <code class="bp-font-mono text-[13px] text-slate-700">file://</code>,
                ])}
              </p>
              <p
                data-testid="popup-file-help"
                class="mt-3 rounded-md border border-slate-200 bg-slate-50 px-3 py-2.5 text-[13px] leading-[19px] text-slate-700"
              >
                {rich('popupFFileHelp', [
                  <button
                    type="button"
                    data-testid="popup-extensions-link"
                    class="inline bp-font-mono text-[13px] font-medium text-blue-700 hover:text-blue-800 underline underline-offset-2 rounded focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-blue-600 focus-visible:ring-offset-1"
                    onClick={() => {
                      deps.openExtensionDetails();
                      deps.close();
                    }}
                  >
                    chrome://extensions
                  </button>,
                  <strong class="font-semibold text-slate-900">{t('popupFFileOption')}</strong>,
                ])}
              </p>
            </>
          ) : (
            <>
              <StatusRow kind="F">
                <p data-testid="popup-status-title" class={TITLE}>
                  {t('popupFTitle')}
                </p>
              </StatusRow>
              <p class="mt-1.5 pl-6 text-[13px] leading-[19px] text-slate-600">
                {rich('popupFDesc', [
                  <code class="bp-font-mono text-[13px] text-slate-700">chrome://</code>,
                ])}
              </p>
            </>
          );
        break;
      case 'G':
        body = (
          <>
            <StatusRow kind="G">
              <p data-testid="popup-status-title" class={TITLE}>
                {t('popupGTitle')}
              </p>
              <p class={DESCRIPTION}>
                {rich('popupGDesc', [
                  <span data-testid="popup-duration" class="tabular-nums whitespace-nowrap">
                    {durationLabel(state.durationSec)}
                  </span>,
                ])}
              </p>
            </StatusRow>
            <div class="mt-3.5 flex flex-col gap-2">
              <ActionButton
                variant="primary"
                label={t('popupOpenPack')}
                shortcut={manualKey}
                disabled={busy}
                onClick={() => run('openPending')}
              />
            </div>
          </>
        );
        footer = (
          <footer class={FOOTER}>
            <button
              type="button"
              data-testid="popup-footer-link"
              class={DANGER_LINK}
              disabled={busy}
              onClick={() => run('discardPending')}
            >
              {t('popupDiscardPack')}
            </button>
          </footer>
        );
        break;
    }
  }

  return (
    <div
      data-testid="popup-root"
      data-state={view.status === 'ready' ? view.snapshot.state.kind : view.status}
      class="w-[320px] min-h-[168px] max-h-[520px] overflow-y-auto flex flex-col bg-white text-slate-900 bp-font-sans text-[13px] leading-[18px] antialiased"
    >
      <Header onSettings={openSettings} />
      <main class={`flex-1 px-4 ${kind === 'F' ? 'py-4' : 'py-3.5'}`}>{body}</main>
      {footer}
    </div>
  );
}
