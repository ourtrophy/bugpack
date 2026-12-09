// 預覽抽屜（S4）：掛在 <bugpack-root> 的 Shadow DOM 內
// 美術依據：docs/reviews/R001-T006美術指示-Gemini.md（技術長裁決見任務單 T006）
// 安全：所有內容都以文字節點渲染（不用 innerHTML），宿主頁的字串原樣顯示
import type { ComponentChildren, RefObject } from 'preact';
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'preact/hooks';
import type { BugPackPayload, PromptPreset, TimelineEvent } from '../../types/index.ts';
import type { RedactionKind } from '../../core/redactionRules.ts';
import { splitRedactionTags } from '../../core/redactionSpans.ts';
import { t } from '../../shared/i18n.ts';
import { copyText, downloadMarkdown } from './clipboard.ts';
import { ICON_BASE, IconAlert, IconClose } from './icons.tsx';

/** 「打包中」超過這個時間才顯示，避免一閃而過 */
export const PACKING_DELAY_MS = 300;
/** 「已複製」至少維持的時間 */
export const COPIED_FEEDBACK_MS = 2000;
export type DrawerVariant = 'drawer' | 'page';
export interface DrawerProps {
  state: 'packing' | 'ready';
  payload?: BugPackPayload;
  markdown?: string;
  /**
   * 手動錄製的實際快捷鍵（由 SW 的 chrome.commands.getAll() 取得）。
   * 空字串＝使用者未設定（顯示「未設定」）；undefined＝還沒取到或查詢失敗（不顯示按鍵提示）
   */
  manualShortcut?: string;
  /**
   * drawer（預設）：浮在宿主頁右側的抽屜；page（T011 預覽分頁）：不 fixed、不滑入、置中最寬 720px、
   * 吃滿外層剩餘高度，關閉鈕語意為「關閉分頁」，Esc 不關分頁
   */
  variant?: DrawerVariant;
  onClose: () => void;
  onPresetChange: (preset: PromptPreset) => void;
  onNoteChange: (note: string) => void;
  /**
   * 複製失敗（E3）的「Open in new tab」（T018）：沒傳就不顯示（preview 分頁本身不傳）。
   * 回傳 Promise 時（T029）：等待期間按鈕暫時停用；結果為 false（存不進去、開不了分頁）就在 E3 盒顯示簡短錯誤
   */
  onOpenInTab?: () => void | Promise<boolean>;
  /** 全文底部「到設定頁加入自訂黑名單」（T018）：沒傳就整列不顯示 */
  onOpenOptions?: () => void;
}

type CopyFeedback = 'idle' | 'copied' | 'failed';

/** 是否為關閉抽屜的按鍵：Esc，且不是輸入法組字中（組字時 Esc 是取消組字） */
export function isCloseKey(event: KeyboardEvent): boolean {
  return event.key === 'Escape' && !event.isComposing;
}

// ---------- 圖示（自繪 16×16 線條，stroke 1.5、currentColor） ----------
// ICON_BASE、關閉 ×、警示三角形與錄製條共用，在 icons.tsx；下面是只有抽屜在用的

function IconShield() {
  return (
    <svg {...ICON_BASE} class="shrink-0">
      <path d="M8 2L3 4v4.2c0 3.1 2.1 5.4 5 6.3 2.9-.9 5-3.2 5-6.3V4L8 2z" />
    </svg>
  );
}

function IconCopy() {
  return (
    <svg {...ICON_BASE}>
      <rect x="5.5" y="5.5" width="8" height="8" rx="1.5" />
      <path d="M10.5 5.5V3.5a1 1 0 0 0-1-1h-6a1 1 0 0 0-1 1v6a1 1 0 0 0 1 1h2" />
    </svg>
  );
}

function IconCheck() {
  return (
    <svg {...ICON_BASE} stroke-width={1.75}>
      <path d="M3.5 8.5l3 3 6-6.5" />
    </svg>
  );
}

function IconDownload() {
  return (
    <svg {...ICON_BASE}>
      <path d="M8 2.5v8M5 7.5l3 3 3-3M3 13.5h10" />
    </svg>
  );
}

/** 14×14 外開新分頁圖示（沿用設定頁 ExternalIcon 的幾何路徑，R012 第 3.1 節） */
function IconExternal({ className }: { className?: string }) {
  return (
    <svg {...ICON_BASE} width={14} height={14} class={className}>
      <path d="M6.5 3.5H4a1.5 1.5 0 0 0-1.5 1.5v7A1.5 1.5 0 0 0 4 13.5h7a1.5 1.5 0 0 0 1.5-1.5V9.5" />
      <path d="M9.5 2.5h4v4M13.5 2.5L7.5 8.5" />
    </svg>
  );
}

function IconChevron({ className }: { className?: string }) {
  return (
    <svg {...ICON_BASE} width={14} height={14} class={className}>
      <path d="M6 4l4 4-4 4" />
    </svg>
  );
}

function IconSpinner() {
  return (
    <svg
      {...ICON_BASE}
      width={20}
      height={20}
      stroke-width={1.75}
      class="animate-spin text-blue-600"
    >
      <circle cx="8" cy="8" r="6" stroke-opacity="0.25" />
      <path d="M14 8a6 6 0 0 0-6-6" />
    </svg>
  );
}

// ---------- 計算 ----------

interface Counts {
  consoleErrors: number;
  repeatedErrors: number;
  failedApis: number;
  /** 疑似業務錯誤（HTTP 2xx 但回應內容像錯誤）；已算進 failedApis 的不重複計（T061） */
  suspectedBusinessErrors: number;
  userActions: number;
}

function countEvents(events: TimelineEvent[]): Counts {
  const counts: Counts = {
    consoleErrors: 0,
    repeatedErrors: 0,
    failedApis: 0,
    suspectedBusinessErrors: 0,
    userActions: 0,
  };
  for (const event of events) {
    switch (event.type) {
      case 'console':
        if (event.level === 'error') {
          counts.consoleErrors += 1;
          if (event.count > 1) counts.repeatedErrors += 1;
        }
        break;
      case 'network':
        if (event.isFailed && !event.aborted) counts.failedApis += 1;
        else if (event.suspectedBusinessError === true && !event.isFailed && !event.aborted) {
          counts.suspectedBusinessErrors += 1;
        }
        break;
      default:
        counts.userActions += 1;
    }
  }
  return counts;
}

function hostOf(url: string): string {
  try {
    return new URL(url).host || url;
  } catch {
    return url;
  }
}

function formatNumber(n: number): string {
  return n.toLocaleString('en-US');
}

// 全文切片與摘要同一口徑（已知種類、不含備註行）：共用 core/redactionSpans.ts
export { splitRedactionTags };

/**
 * 上一處／下一處的循環：current 為 -1（尚未定位）時，下一處 → 0、上一處 → 最後一處
 */
export function stepRedaction(current: number, total: number, dir: 1 | -1): number {
  if (total <= 0) return -1;
  if (dir === 1) return current < 0 || current >= total - 1 ? 0 : current + 1;
  return current <= 0 ? total - 1 : current - 1;
}

/** 只捲動 <pre> 本身，把目標垂直置中並夾在可捲範圍內（scrollIntoView 可能帶動宿主頁） */
function scrollMarkIntoPre(pre: HTMLElement, mark: HTMLElement): void {
  const preRect = pre.getBoundingClientRect();
  const markRect = mark.getBoundingClientRect();
  const rawTop =
    pre.scrollTop + (markRect.top - preRect.top) - (pre.clientHeight - markRect.height) / 2;
  const top = Math.max(0, Math.min(rawTop, pre.scrollHeight - pre.clientHeight));
  let reduced = false;
  try {
    reduced = window.matchMedia?.('(prefers-reduced-motion: reduce)').matches ?? false;
  } catch {
    reduced = false;
  }
  if (typeof pre.scrollTo === 'function') {
    pre.scrollTo({ top, behavior: reduced ? 'instant' : 'smooth' });
  } else {
    pre.scrollTop = top;
  }
}

function makeFilename(payload: BugPackPayload | undefined): string {
  const host = payload ? hostOf(payload.url).replace(/[^a-zA-Z0-9.-]+/g, '-') : 'page';
  const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
  return `bugpack-${host || 'page'}-${stamp}.md`;
}

// ---------- 共用樣式 ----------

const FOCUS_RING =
  'focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-blue-600 focus-visible:ring-offset-2';
const SECONDARY_BUTTON = `inline-flex items-center gap-1.5 h-7 px-2.5 rounded border border-slate-300 bg-white text-slate-800 text-[13px] leading-[18px] font-medium hover:bg-slate-100 hover:text-slate-900 active:bg-slate-200 ${FOCUS_RING}`;
/** E3 紅盒內的備援次按鈕（Download .md、Open in new tab 共用，R012 第 2.2 節） */
const E3_BUTTON = `inline-flex items-center gap-1.5 h-[34px] px-3 rounded border border-red-300 bg-white text-red-900 text-[13px] leading-[18px] font-medium whitespace-nowrap transition-colors duration-150 hover:bg-red-100 hover:border-red-400 active:bg-red-200 disabled:opacity-60 disabled:cursor-wait ${FOCUS_RING} focus-visible:ring-offset-red-50`;
const CARD = 'rounded-md border p-3';
const FIELD = `block w-full h-9 px-3 py-1.5 rounded-md border border-slate-400 bg-white text-slate-900 text-[13px] leading-[20px] focus:border-blue-600 ${FOCUS_RING}`;
const LABEL = 'block mb-1.5 text-[13px] leading-[18px] font-semibold text-slate-700';
/** 上一處／下一處：次按鈕系統，h-7、px-2（R002 第 1.2 節） */
const NAV_BUTTON = `inline-flex items-center gap-1 h-7 px-2 rounded border border-slate-300 bg-white text-slate-800 text-[13px] leading-[18px] font-medium whitespace-nowrap hover:bg-slate-100 hover:text-slate-900 active:bg-slate-200 ${FOCUS_RING}`;
/**
 * 遮蔽標籤 <mark>：兩態共用 inline、內距、字重，只換顏色（R002 第 2.3 節）。
 * 禁止 inline-block／border／切換字重：切換目前這處時行高與換行點不可變
 */
const MARK_BASE =
  'inline box-decoration-clone rounded-[3px] px-[3px] py-[1px] font-semibold transition-colors duration-100';
const MARK_DEFAULT = `${MARK_BASE} bg-emerald-100 text-emerald-900 ring-1 ring-inset ring-emerald-300`;
const MARK_ACTIVE = `${MARK_BASE} bg-emerald-700 text-white ring-1 ring-emerald-900`;

// ---------- 元件 ----------

export function Drawer(props: DrawerProps) {
  const {
    state,
    payload,
    markdown = '',
    manualShortcut,
    variant = 'drawer',
    onClose,
    onPresetChange,
    onNoteChange,
    onOpenInTab,
    onOpenOptions,
  } = props;

  const [showPacking, setShowPacking] = useState(false);
  const [fullText, setFullText] = useState(false);
  const [feedback, setFeedback] = useState<CopyFeedback>('idle');
  const [limitsOpen, setLimitsOpen] = useState(false);
  /** 每次複製失敗 +1，讓重複失敗時也會重新選取全文 */
  const [failCount, setFailCount] = useState(0);
  /** 「在新分頁開啟」處理中（等 SW 回覆）：按鈕暫時停用，連點不會存出多份 */
  const [openTabBusy, setOpenTabBusy] = useState(false);
  /** 「在新分頁開啟」失敗：E3 盒按鈕列下方顯示一行錯誤 */
  const [openTabFailed, setOpenTabFailed] = useState(false);
  /** 與 openTabBusy 同步的即時旗標：同一輪事件裡連點兩下，第二下看到的 state 還是舊的 */
  const openTabPending = useRef(false);
  /** 換新打包時 +1：上一份打包還沒回來的「在新分頁開啟」結果不再套到新打包上 */
  const openTabGen = useRef(0);
  const [note, setNote] = useState(payload?.userNote ?? '');
  const [preset, setPreset] = useState<PromptPreset>(payload?.promptPreset ?? 'generic');
  /** 全文導覽目前這處（-1＝尚未定位，計數顯示 0 / N） */
  const [activeIndex, setActiveIndex] = useState(-1);
  /** 每按一次上／下一處 +1：同一處（只有 1 處時）再按也要重新捲動 */
  const [navTick, setNavTick] = useState(0);
  const preRef = useRef<HTMLPreElement>(null);
  const asideRef = useRef<HTMLElement>(null);
  const backRef = useRef<HTMLButtonElement>(null);
  const fullTextButtonRef = useRef<HTMLButtonElement>(null);
  /** 使用者主動切換全文／摘要後要把焦點移到哪裡（E3 自動切全文時為 null，焦點留在 <pre>） */
  const pendingFocus = useRef<'back' | 'fulltext' | null>(null);
  /** 已經聚焦並全選過的 failCount（每次複製失敗只處理一次） */
  const handledFailCount = useRef(0);
  const copiedTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  /** 卸載後 copyText 才回來時，不再 setState */
  const unmounted = useRef(false);

  // 打包中：超過 PACKING_DELAY_MS 才顯示；回到打包中（重新打包）時重設複製相關狀態
  useEffect(() => {
    if (state !== 'packing') {
      setShowPacking(false);
      return;
    }
    clearTimeout(copiedTimer.current);
    setFeedback('idle');
    setFullText(false);
    setFailCount(0);
    // 「在新分頁開啟」也整組重設：處理中的請求屬於上一份打包，新打包的按鈕要馬上能按
    setOpenTabFailed(false);
    setOpenTabBusy(false);
    openTabPending.current = false;
    openTabGen.current += 1;
    handledFailCount.current = 0;
    const timer = setTimeout(() => setShowPacking(true), PACKING_DELAY_MS);
    return () => clearTimeout(timer);
  }, [state]);

  // 備註／預設值真的變了才同步（payload 換成內容相同的新物件時，不蓋掉使用者正在打的字）
  const initialNote = payload?.userNote ?? '';
  const initialPreset = payload?.promptPreset ?? 'generic';
  useEffect(() => {
    setNote(initialNote);
  }, [initialNote]);
  useEffect(() => {
    setPreset(initialPreset);
  }, [initialPreset]);

  useEffect(() => {
    unmounted.current = false;
    return () => {
      unmounted.current = true;
      clearTimeout(copiedTimer.current);
    };
  }, []);

  // 抽屜顯示時把焦點移進來（否則焦點留在宿主頁，Esc 關不掉）；已在抽屜內（例如 E3 的 pre）就不動
  const visible = state === 'ready' || showPacking;
  useEffect(() => {
    if (!visible) return;
    const aside = asideRef.current;
    if (!aside) return;
    const rootNode = aside.getRootNode() as Document | ShadowRoot;
    const active = rootNode.activeElement;
    if (active && aside.contains(active)) return;
    aside.focus({ preventScroll: true });
  }, [visible]);

  // E3：切到全文後選取 <pre> 全部內容，讓使用者直接 Ctrl+C。
  // 只處理「新的」複製失敗：E3 後 Back 再主動點 View full text 時，焦點要給 Back，不可被 <pre> 搶走（第 1 輪退件第 4 點）
  useEffect(() => {
    if (failCount === 0 || !fullText) return;
    if (failCount === handledFailCount.current) return;
    const pre = preRef.current;
    if (!pre) return;
    handledFailCount.current = failCount;
    pre.focus({ preventScroll: true });
    const selection = window.getSelection();
    selection?.selectAllChildren(pre);
  }, [failCount, fullText]);

  // 焦點修正：被點的按鈕切換後會卸載，焦點要移到另一個模式對應的按鈕，不然會掉回宿主頁（Esc 失效）。
  // 用 layout effect：DOM 一換完就移，不留「焦點不在抽屜」的空窗
  useLayoutEffect(() => {
    const target = pendingFocus.current;
    if (!target) return;
    pendingFocus.current = null;
    const el = target === 'back' ? backRef.current : (fullTextButtonRef.current ?? asideRef.current);
    el?.focus({ preventScroll: true });
  }, [fullText]);

  // 進出全文或全文內容換了（重新擷取）：導覽回到「尚未定位」
  useEffect(() => {
    setActiveIndex(-1);
  }, [fullText, markdown]);

  // 上／下一處：把目前這處捲進 <pre> 可視範圍
  useEffect(() => {
    if (navTick === 0 || activeIndex < 0) return;
    const pre = preRef.current;
    const mark = pre?.querySelector<HTMLElement>(`[data-bp-mark="${activeIndex}"]`);
    if (pre && mark) scrollMarkIntoPre(pre, mark);
  }, [navTick, activeIndex]);

  const segments = useMemo(() => splitRedactionTags(markdown), [markdown]);
  const tagTotal = (segments.length - 1) / 2;

  const openFullText = () => {
    pendingFocus.current = 'back';
    setFullText(true);
  };
  const backToSummary = () => {
    pendingFocus.current = 'fulltext';
    setFullText(false);
  };
  const stepNav = (dir: 1 | -1) => {
    setActiveIndex((current) => stepRedaction(current, tagTotal, dir));
    setNavTick((n) => n + 1);
  };

  const handleKeyDown = (event: KeyboardEvent) => {
    // 沒裝 keyGuard 時的 Esc；裝了 keyGuard 時由 onGuardedKey 轉交（見 keyGuard.ts）
    // page（獨立分頁）：Esc 不關整張分頁，只能按「關閉分頁」
    if (variant === 'page') return;
    if (isCloseKey(event)) onClose();
  };

  if (state === 'packing') {
    if (!showPacking) return null;
    return (
      <Shell dataState="packing" onKeyDown={handleKeyDown} asideRef={asideRef} variant={variant}>
        <Header onClose={onClose} variant={variant} />
        <div class="flex-1 min-h-0 flex flex-col items-center justify-center gap-3 p-6">
          <IconSpinner />
          <p class="text-[14px] leading-[20px] font-medium text-slate-700" role="status">
            {t('drawerPacking')}
          </p>
        </div>
      </Shell>
    );
  }

  const events = payload?.events ?? [];
  const counts = countEvents(events);
  const isE2 = events.length === 0;
  // 有疑似業務錯誤時不算「沒抓到錯誤」（T061）
  const isE1 =
    !isE2 &&
    counts.consoleErrors === 0 &&
    counts.failedApis === 0 &&
    counts.suspectedBusinessErrors === 0;
  const isE3 = feedback === 'failed';
  const canCopy = !isE2 && markdown.length > 0;
  const dataState = isE3 ? 'e3' : fullText ? 'fulltext' : isE2 ? 'e2' : isE1 ? 'e1' : 'ready';

  const handleCopy = async () => {
    if (!canCopy) return;
    const result = await copyText(markdown);
    if (unmounted.current) return;
    clearTimeout(copiedTimer.current);
    if (result === 'ok') {
      setFeedback('copied');
      copiedTimer.current = setTimeout(() => setFeedback('idle'), COPIED_FEEDBACK_MS);
    } else {
      setFeedback('failed');
      setFailCount((n) => n + 1);
      setFullText(true);
    }
  };

  /**
   * 「在新分頁開啟」：處理中再按不重送；重新按就清掉上次的錯誤。
   * 呼叫端回傳 Promise 才有「處理中」與失敗提示；回傳 undefined（不等結果）就維持按了即走
   */
  const handleOpenInTab = async () => {
    if (!onOpenInTab || openTabPending.current) return;
    setOpenTabFailed(false);
    const result = onOpenInTab();
    if (!(result instanceof Promise)) return;
    const gen = openTabGen.current;
    openTabPending.current = true;
    setOpenTabBusy(true);
    let ok = false;
    try {
      ok = (await result) !== false;
    } catch {
      ok = false;
    }
    // 等待期間換了新打包：狀態已在重新打包時重設，舊結果直接丟掉
    if (gen !== openTabGen.current) return;
    openTabPending.current = false;
    if (unmounted.current) return;
    setOpenTabBusy(false);
    if (!ok) setOpenTabFailed(true);
  };

  const subtitle = payload
    ? [
        payload.mode === 'manual' ? t('drawerModeManual') : t('drawerModeDashcam'),
        // 手動錄製顯示「共 N 秒」；Dashcam 才是「最近 N 秒」（R010 #3c）
        payload.mode === 'manual'
          ? payload.durationSec === 1
            ? t('drawerManualOneSecond')
            : t('drawerManualDuration', formatNumber(payload.durationSec))
          : payload.durationSec === 1
            ? t('drawerLastOneSecond')
            : t('drawerLastSeconds', formatNumber(payload.durationSec)),
        hostOf(payload.url),
      ].join(' · ')
    : undefined;

  return (
    <Shell dataState={dataState} onKeyDown={handleKeyDown} asideRef={asideRef} variant={variant}>
      <Header onClose={onClose} subtitle={subtitle} variant={variant} />

      {fullText ? (
        <div
          class={`flex-1 min-h-0 flex flex-col px-4 pt-4 ${onOpenOptions ? 'pb-3' : 'pb-4'}`}
        >
          {/* 三列由上而下：返回列 → 遮蔽導覽列 → 全文（R002 第 1.1 節，不可併列） */}
          <div class="flex-none mb-2 flex flex-wrap items-center justify-between gap-x-2 gap-y-1">
            <button
              ref={backRef}
              type="button"
              class={SECONDARY_BUTTON}
              data-testid="bp-back"
              onClick={backToSummary}
            >
              <IconChevron className="rotate-180" />
              {t('drawerBackToSummary')}
            </button>
            <span class="text-[13px] leading-[18px] text-slate-600 truncate min-w-0">
              {t('drawerFullTextLabel')}
            </span>
          </div>
          <RedactionNav total={tagTotal} activeIndex={activeIndex} onStep={stepNav} />
          <pre
            ref={preRef}
            tabIndex={0}
            data-testid="bp-pre"
            aria-label={t('drawerFullTextLabel')}
            class={`bp-font-mono flex-1 min-h-0 w-full p-3 rounded-md border border-slate-300 bg-slate-50 text-slate-800 text-[13px] leading-[20px] overflow-y-auto overflow-x-hidden whitespace-pre-wrap break-words select-text ${FOCUS_RING}`}
          >
            {/* 一律 JSX 文字節點，不用 innerHTML；標籤前後不加任何字元 */}
            {segments.map((segment, i) => {
              if (i % 2 === 0) return segment;
              const index = (i - 1) / 2;
              const active = index === activeIndex;
              return (
                <mark
                  key={i}
                  data-testid="bp-mark"
                  data-bp-mark={index}
                  data-active={active ? 'true' : undefined}
                  class={active ? MARK_ACTIVE : MARK_DEFAULT}
                >
                  {segment}
                </mark>
              );
            })}
          </pre>
          {/* 第 4 列（T018）：不可放進 <pre>（E3 全選會帶進剪貼簿）或 <footer>（摘要模式不該出現） */}
          {onOpenOptions && (
            <div class="flex-none mt-2.5 flex flex-wrap items-center gap-x-1 gap-y-0.5 text-[13px] leading-[18px] text-slate-600">
              <span>{t('drawerMissedRedactionPrefix')}</span>
              <button
                type="button"
                data-testid="bp-open-options"
                onClick={onOpenOptions}
                class="group inline-flex items-center gap-1 min-h-[24px] rounded bg-transparent text-left text-[13px] leading-[18px] font-medium text-blue-700 underline decoration-blue-300 underline-offset-2 transition-colors duration-150 hover:text-blue-800 hover:decoration-blue-800 active:text-blue-900 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-blue-600 focus-visible:ring-offset-1 focus-visible:ring-offset-white"
              >
                <span>{t('drawerOpenBlacklistLink')}</span>
                <IconExternal className="shrink-0 text-blue-600/80 group-hover:text-blue-800" />
              </button>
            </div>
          )}
        </div>
      ) : (
        <div class="flex-1 min-h-0 overflow-y-auto overflow-x-hidden p-4 flex flex-col gap-3">
          <RedactionCard
            payload={payload}
            onViewFullText={markdown.length > 0 ? openFullText : undefined}
            buttonRef={fullTextButtonRef}
          />
          {isE2 && <E2Card shortcut={manualShortcut} />}
          {isE1 && <E1Card shortcut={manualShortcut} />}
          {!isE2 && <SummaryCard counts={counts} tokens={payload?.estimatedTokens ?? 0} />}
          <div>
            <label class={LABEL} for="bp-note">
              {t('drawerNoteLabel')}
            </label>
            <input
              id="bp-note"
              type="text"
              class={`${FIELD} placeholder:text-slate-500`}
              value={note}
              placeholder={t('drawerNotePlaceholder')}
              data-testid="bp-note"
              onInput={(e) => {
                const value = e.currentTarget.value;
                setNote(value);
                onNoteChange(value);
              }}
            />
          </div>
          <div>
            <label class={LABEL} for="bp-preset">
              {t('drawerPresetLabel')}
            </label>
            <select
              id="bp-preset"
              class={FIELD}
              value={preset}
              data-testid="bp-preset"
              onChange={(e) => {
                const value = e.currentTarget.value as PromptPreset;
                setPreset(value);
                onPresetChange(value);
              }}
            >
              <option value="generic">{t('drawerPresetGeneric')}</option>
              <option value="react-next">{t('drawerPresetReactNext')}</option>
              <option value="backend">{t('drawerPresetBackend')}</option>
            </select>
          </div>
          <KnownLimitations
            open={limitsOpen}
            onToggle={() => setLimitsOpen((v) => !v)}
            payload={payload}
          />
        </div>
      )}

      <footer class="flex-none px-4 py-3 border-t border-slate-200 bg-white">
        {isE3 && (
          <div
            class="mb-2.5 p-3 rounded-md border border-red-200 bg-red-50 text-red-900"
            role="alert"
            data-testid="bp-copy-failed"
          >
            <div class="flex items-center gap-2 text-[14px] leading-[20px] font-semibold">
              <IconAlert />
              {t('drawerCopyFailedTitle')}
            </div>
            {/* 「全文已選取」只在全文模式成立；回到摘要時隱藏，保留標題與 Download */}
            {fullText && (
              <p class="mt-0.5 pl-6 text-[13px] leading-[18px] text-red-800">
                {t('drawerCopyFailedBody')}
              </p>
            )}
            <div class="mt-2 pl-6 flex flex-wrap items-center gap-2">
              <button
                type="button"
                data-testid="bp-download"
                class={E3_BUTTON}
                onClick={() => downloadMarkdown(markdown, makeFilename(payload))}
              >
                <IconDownload />
                {t('drawerDownloadMd')}
              </button>
              {onOpenInTab && (
                <button
                  type="button"
                  data-testid="bp-open-tab"
                  class={E3_BUTTON}
                  disabled={openTabBusy}
                  onClick={handleOpenInTab}
                >
                  <span>{t('drawerOpenInNewTab')}</span>
                  <IconExternal className="shrink-0 text-red-700" />
                </button>
              )}
            </div>
            {/* 外層紅盒已是 role="alert"；這行用 status（polite），失敗時只唸這一句、不重唸整盒 */}
            {openTabFailed && (
              <p
                role="status"
                data-testid="bp-open-tab-error"
                class="mt-2 pl-6 text-[13px] leading-[18px] font-medium text-red-700"
              >
                {t('drawerOpenTabFailed')}
              </p>
            )}
          </div>
        )}
        <button
          type="button"
          data-testid="bp-copy"
          disabled={!canCopy}
          onClick={handleCopy}
          class={`w-full h-10 px-4 rounded-md flex items-center justify-center gap-2 text-[14px] leading-[20px] font-semibold text-white transition-colors duration-150 ${
            feedback === 'copied'
              ? 'bg-emerald-700'
              : 'bg-blue-600 hover:bg-blue-700 active:bg-blue-800'
          } disabled:bg-slate-200 disabled:text-slate-500 disabled:cursor-not-allowed ${FOCUS_RING}`}
        >
          {feedback === 'copied' ? <IconCheck /> : <IconCopy />}
          <span class="truncate min-w-0" aria-live="polite">
            {feedback === 'copied' ? t('drawerCopied') : t('drawerCopy')}
          </span>
        </button>
        <p class="mt-1.5 text-center text-[13px] leading-[18px] text-slate-600 truncate">
          {t('drawerCopyHelper')}
        </p>
      </footer>
    </Shell>
  );
}

const SHELL_DRAWER =
  'outline-none bp-drawer-in bp-font-sans pointer-events-auto fixed top-0 right-0 bottom-0 z-[2147483647] flex flex-col w-[420px] max-w-[100vw] h-screen bg-white text-slate-900 text-[13px] leading-[18px] font-normal text-left border-l border-slate-200 shadow-2xl';
/** page（預覽分頁，R008 第 1 節）：不 fixed、不滑入、無陰影；吃滿外層剩餘高度（不可 h-screen，會出外層捲軸） */
const SHELL_PAGE =
  'outline-none bp-font-sans relative flex flex-col flex-1 min-h-0 w-full max-w-[720px] mx-auto bg-white text-slate-900 text-[13px] leading-[18px] font-normal text-left sm:rounded-lg sm:border sm:border-slate-200 overflow-hidden';

function Shell(props: {
  dataState: string;
  onKeyDown: (event: KeyboardEvent) => void;
  asideRef: RefObject<HTMLElement | null>;
  variant: DrawerVariant;
  children: ComponentChildren;
}) {
  return (
    <aside
      ref={props.asideRef}
      tabIndex={-1}
      data-testid="bp-state"
      data-state={props.dataState}
      data-variant={props.variant === 'page' ? 'page' : undefined}
      aria-label={t('drawerTitle')}
      onKeyDown={props.onKeyDown}
      class={props.variant === 'page' ? SHELL_PAGE : SHELL_DRAWER}
    >
      {props.children}
    </aside>
  );
}

function Header({
  onClose,
  subtitle,
  variant,
}: {
  onClose: () => void;
  subtitle?: string;
  variant: DrawerVariant;
}) {
  return (
    <header class="flex-none px-4 py-3 border-b border-slate-200 bg-white">
      <div class="flex items-center justify-between gap-2">
        <h2 class="text-[15px] leading-[22px] font-semibold text-slate-900 truncate min-w-0">
          {t('drawerTitle')}
        </h2>
        {variant === 'page' ? (
          // 獨立分頁：幽靈按鈕「× 關閉分頁」，語意清楚（R008 第 1 節）
          <button
            type="button"
            data-testid="bp-close"
            aria-label={t('previewCloseTab')}
            title={t('previewCloseTab')}
            onClick={onClose}
            class="shrink-0 inline-flex items-center gap-1.5 h-7 px-2 rounded bg-transparent text-slate-600 text-[13px] leading-[18px] font-medium whitespace-nowrap hover:bg-slate-100 hover:text-slate-900 active:bg-slate-200 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-blue-600 focus-visible:ring-offset-1"
          >
            <IconClose />
            {t('previewCloseTab')}
          </button>
        ) : (
          <button
            type="button"
            data-testid="bp-close"
            aria-label={t('drawerClose')}
            title={t('drawerClose')}
            onClick={onClose}
            class="shrink-0 w-7 h-7 inline-flex items-center justify-center rounded bg-transparent text-slate-500 hover:bg-slate-100 hover:text-slate-900 active:bg-slate-200 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-blue-600 focus-visible:ring-offset-1"
          >
            <IconClose />
          </button>
        )}
      </div>
      {subtitle && (
        <p class="mt-0.5 text-[13px] leading-[18px] text-slate-600 truncate min-w-0">{subtitle}</p>
      )}
    </header>
  );
}

/** 遮蔽種類代碼 → 語系鍵（R005 #6）；只影響摘要顯示，全文 `[REDACTED_*]` 與 Markdown 不變 */
const REDACTION_KIND_LABEL_KEYS: Record<RedactionKind, string> = {
  JWT: 'drawerKindJwt',
  TOKEN: 'drawerKindToken',
  API_KEY: 'drawerKindApiKey',
  AWS_KEY: 'drawerKindAwsKey',
  GH_TOKEN: 'drawerKindGhToken',
  HEADER: 'drawerKindHeader',
  PARAM: 'drawerKindParam',
  FIELD: 'drawerKindField',
  EMAIL: 'drawerKindEmail',
  CARD: 'drawerKindCard',
  CUSTOM: 'drawerKindCustom',
  INPUT: 'drawerKindInput',
};

/** 白話種類標籤；未知種類照舊顯示原代碼，計數不丟 */
function redactionKindLabel(kind: string): string {
  const key = Object.prototype.hasOwnProperty.call(REDACTION_KIND_LABEL_KEYS, kind)
    ? REDACTION_KIND_LABEL_KEYS[kind as RedactionKind]
    : undefined;
  return key ? t(key) : kind;
}

function RedactionCard({
  payload,
  onViewFullText,
  buttonRef,
}: {
  payload?: BugPackPayload;
  /** 沒有全文（E2）時不傳，按鈕隱藏 */
  onViewFullText?: () => void;
  /** 從全文返回時焦點移回這顆按鈕 */
  buttonRef?: RefObject<HTMLButtonElement | null>;
}) {
  const summary = payload?.redactionSummary ?? { totalRedacted: 0, breakdown: {} };
  const redacted = summary.totalRedacted > 0;
  const breakdown = Object.entries(summary.breakdown)
    .filter(([, n]) => n > 0)
    .map(([kind, n]) => `${redactionKindLabel(kind)} ${formatNumber(n)}`)
    .join(' · ');
  const title = !redacted
    ? t('drawerNoSensitive')
    : summary.totalRedacted === 1
      ? t('drawerRedactedOne')
      : t('drawerRedactedCount', formatNumber(summary.totalRedacted));
  return (
    <section
      data-testid="bp-redaction"
      class={`${CARD} ${
        redacted ? 'bg-emerald-50 border-emerald-200' : 'bg-slate-50 border-slate-200'
      }`}
    >
      <div class="flex flex-wrap items-center justify-between gap-2">
        <div
          class={`flex items-center gap-2 min-w-0 text-[14px] leading-[20px] font-semibold ${
            redacted ? 'text-emerald-800' : 'text-slate-800'
          }`}
        >
          <IconShield />
          <span>{title}</span>
        </div>
        {onViewFullText && (
          <button
            ref={buttonRef}
            type="button"
            data-testid="bp-fulltext"
            class={`${SECONDARY_BUTTON} shrink-0`}
            onClick={onViewFullText}
          >
            {t('drawerViewFullText')}
          </button>
        )}
      </div>
      {redacted && breakdown && (
        <p class="mt-1 pl-6 text-[13px] leading-[18px] text-emerald-700 break-words">{breakdown}</p>
      )}
      <p
        class={`mt-1 pl-6 text-[13px] leading-[18px] ${
          redacted ? 'text-emerald-700' : 'text-slate-600'
        }`}
      >
        {t('drawerReviewWarning')}
      </p>
    </section>
  );
}

function NoticeCard({ title, children }: { title: string; children: ComponentChildren }) {
  return (
    <section class={`${CARD} bg-amber-50 border-amber-200`} data-testid="bp-notice" role="status">
      <div class="flex items-center gap-2 text-[14px] leading-[20px] font-semibold text-amber-900">
        <IconAlert />
        <span>{title}</span>
      </div>
      <div class="mt-1 pl-6 space-y-1 text-[13px] leading-[18px] text-amber-800">{children}</div>
    </section>
  );
}

/**
 * 手動錄製提示那一行：undefined（未知）不顯示；空字串（未指派）整句換成「快捷鍵尚未設定」；
 * 其他代入實際按鍵
 */
function ManualHint({ shortcut, hintKey }: { shortcut: string | undefined; hintKey: string }) {
  if (shortcut === undefined) return null;
  const text = shortcut === '' ? t('drawerShortcutUnsetHint') : t(hintKey, shortcut);
  return <p data-testid="bp-manual-hint">{text}</p>;
}

function E1Card({ shortcut }: { shortcut: string | undefined }) {
  return (
    <NoticeCard title={t('drawerE1Title')}>
      <ul class="list-disc pl-4 space-y-1">
        <li>{t('drawerE1Reason1')}</li>
        <li>{t('drawerE1Reason2')}</li>
      </ul>
      <ManualHint shortcut={shortcut} hintKey="drawerE1Hint" />
    </NoticeCard>
  );
}

function E2Card({ shortcut }: { shortcut: string | undefined }) {
  return (
    <NoticeCard title={t('drawerE2Title')}>
      <p>{t('drawerE2Body')}</p>
      <ManualHint shortcut={shortcut} hintKey="drawerE2Hint" />
    </NoticeCard>
  );
}

/**
 * 全文頂部的遮蔽導覽列（R002 第 1 節）：N > 0 顯示「遮蔽 N 處」＋上一處／下一處＋計數；
 * N = 0 只顯示「未偵測到敏感資料」，不渲染按鈕與 0 / 0
 */
function RedactionNav({
  total,
  activeIndex,
  onStep,
}: {
  total: number;
  activeIndex: number;
  onStep: (dir: 1 | -1) => void;
}) {
  if (total === 0) {
    return (
      <div
        data-testid="bp-nav"
        data-total="0"
        class="flex-none mb-2.5 px-2.5 py-2 rounded-md border border-slate-200 bg-slate-50 flex items-center gap-1.5 text-[13px] leading-[18px] font-medium text-slate-700"
      >
        <span class="text-slate-600 inline-flex">
          <IconShield />
        </span>
        <span data-testid="bp-nav-status">{t('drawerNavNone')}</span>
      </div>
    );
  }
  const status =
    total === 1 ? t('drawerNavOne') : t('drawerNavCount', formatNumber(total));
  return (
    <div
      data-testid="bp-nav"
      data-total={total}
      class="flex-none mb-2.5 px-2.5 py-1.5 rounded-md border border-emerald-200 bg-emerald-50 flex flex-wrap items-center justify-between gap-x-2 gap-y-1.5"
    >
      <div class="flex items-center gap-1.5 min-w-0 text-[13px] leading-[18px] font-semibold text-emerald-800 whitespace-nowrap">
        <IconShield />
        <span data-testid="bp-nav-status">{status}</span>
      </div>
      <div class="flex flex-wrap items-center gap-1.5 shrink-0">
        {/* 計數放在「上一處」左邊（R005 #10、R022）：未定位顯示「– / N」（en dash U+2013），
            避免「0 / N」被讀成找到 0 個；兩態同為 min-w＋text-right＋font-medium，切換時按鈕不位移 */}
        <span
          data-testid="bp-nav-count"
          aria-live="polite"
          class={`min-w-[44px] mr-0.5 text-right text-[13px] leading-[18px] font-medium tabular-nums whitespace-nowrap transition-colors duration-100 ${
            activeIndex < 0 ? 'text-emerald-700' : 'text-emerald-800'
          }`}
        >
          {activeIndex < 0 ? `– / ${total}` : `${activeIndex + 1} / ${total}`}
        </span>
        <button
          type="button"
          data-testid="bp-nav-prev"
          aria-label={t('drawerNavPrevLabel')}
          class={NAV_BUTTON}
          onClick={() => onStep(-1)}
        >
          <IconChevron className="-rotate-90 shrink-0" />
          {t('drawerNavPrev')}
        </button>
        <button
          type="button"
          data-testid="bp-nav-next"
          aria-label={t('drawerNavNextLabel')}
          class={NAV_BUTTON}
          onClick={() => onStep(1)}
        >
          <IconChevron className="rotate-90 shrink-0" />
          {t('drawerNavNext')}
        </button>
      </div>
    </div>
  );
}

function SummaryRow({ label, value }: { label: string; value: string }) {
  // 數值用無襯線＋tabular-nums：繁中用正常黑體、數字仍等寬右齊（T016 審查追加）
  return (
    <div class="flex items-baseline justify-between gap-3 min-h-5">
      <span class="text-[13px] leading-[20px] text-slate-700">{label}</span>
      <span class="text-[13px] leading-[20px] font-semibold text-slate-900 tabular-nums text-right">
        {value}
      </span>
    </div>
  );
}

function SummaryCard({ counts, tokens }: { counts: Counts; tokens: number }) {
  const errors =
    counts.repeatedErrors > 0
      ? `${formatNumber(counts.consoleErrors)} (${t('drawerRepeated', formatNumber(counts.repeatedErrors))})`
      : formatNumber(counts.consoleErrors);
  return (
    <section class={`${CARD} bg-slate-50 border-slate-200`} data-testid="bp-summary">
      <h3 class="mb-2 text-[13px] leading-[18px] font-semibold text-slate-700">
        {t('drawerCaptured')}
      </h3>
      <div class="space-y-1.5">
        <SummaryRow label={t('drawerConsoleErrors')} value={errors} />
        <SummaryRow label={t('drawerFailedApis')} value={formatNumber(counts.failedApis)} />
        {/* 疑似業務錯誤列：> 0 才渲染，0 時完全不出 DOM，既有截圖零差異（R025） */}
        {counts.suspectedBusinessErrors > 0 && (
          <div
            data-testid="bp-summary-suspected"
            class="-mx-2 px-2 py-1 rounded bg-amber-50 ring-1 ring-inset ring-amber-200 flex items-start justify-between gap-3 min-h-5"
          >
            <span class="flex items-start gap-1.5 min-w-0 text-[13px] leading-[20px] font-medium text-amber-900">
              <IconAlert size={14} className="text-amber-700 mt-[3px]" />
              <span>{t('drawerSuspectedBusinessErrors')}</span>
            </span>
            <span class="shrink-0 text-[13px] leading-[20px] font-semibold text-amber-900 tabular-nums text-right">
              {formatNumber(counts.suspectedBusinessErrors)}
            </span>
          </div>
        )}
        <SummaryRow label={t('drawerUserActions')} value={formatNumber(counts.userActions)} />
      </div>
      <div class="mt-2 pt-2 border-t border-slate-200">
        <SummaryRow
          label={t('drawerEstimatedTokens')}
          value={t('drawerTokensValue', formatNumber(tokens))}
        />
      </div>
    </section>
  );
}

function KnownLimitations({
  open,
  onToggle,
  payload,
}: {
  open: boolean;
  onToggle: () => void;
  payload?: BugPackPayload;
}) {
  const notCaptured = payload?.notCaptured ?? [];
  const limits = [
    t('drawerLimit1'),
    t('drawerLimit2'),
    t('drawerLimit3'),
    t('drawerLimit4'),
    t('drawerLimit5'),
    t('drawerLimit6'),
  ];
  return (
    <section>
      <button
        type="button"
        aria-expanded={open}
        data-testid="bp-limits-toggle"
        onClick={onToggle}
        class={`flex items-center gap-1.5 w-full h-8 py-1.5 rounded text-left text-[13px] leading-[18px] text-slate-600 hover:text-slate-900 ${FOCUS_RING}`}
      >
        <IconChevron
          className={`shrink-0 transition-transform duration-150 ${open ? 'rotate-90' : ''}`}
        />
        {t('drawerLimitsToggle')}
      </button>
      {open && (
        <ul class="mt-1.5 p-2.5 rounded-md bg-slate-50 border border-slate-200 space-y-1 text-[13px] leading-[18px] text-slate-600">
          {notCaptured.length > 0 && (
            <li class="font-semibold text-amber-900 break-words">
              {t('drawerNotCaptured', notCaptured.join(', '))}
            </li>
          )}
          {payload?.lateInjection && (
            <li class="font-semibold text-amber-900">{t('drawerLateInjection')}</li>
          )}
          {limits.map((text) => (
            <li key={text}>{text}</li>
          ))}
        </ul>
      )}
    </section>
  );
}
