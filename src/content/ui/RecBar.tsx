// 懸浮錄製條（T017，screens.md S3、美術指示 R009）：手動錄製時顯示在網頁四角之一
// (紅點) REC mm:ss │ N events   [Stop & pack]  ×
// - 掛在自己的 <bugpack-recbar> 宿主（mountRoot(RECBAR_TAG)），與抽屜互不影響
// - 不監聽任何鍵盤事件（不吃 Esc，不誤停）；keyGuard 也不綁這個宿主
// - 動態定位只用 style={{}}（CSSOM），字級一律 px、最小 13px（architecture 第 2 節、陷阱 10、11）
// - 附帶條（打包失敗／被較新擷取取代／300 筆／首次提示）同時最多 1 條，往視窗內側長：主列按鈕座標不動
// - T028「被取代」資訊條：打包中 → 打包結束、沒有錯誤、錄製條仍掛著 ＝ 這次打包被較新的擷取取代（架構師假設 3），
//   顯示 8 秒自動收起（美術 R013 第 2 節）
import { useEffect, useLayoutEffect, useRef, useState } from 'preact/hooks';
import type { RecBarCorner } from '../../services/storage.ts';
import { t } from '../../shared/i18n.ts';
import { LIMITS } from '../../types/index.ts';
import { ICON_BASE, IconAlert, IconClose } from './icons.tsx';

// ---------- 純函式（單元測試） ----------

export interface Size {
  width: number;
  height: number;
}

export interface Rect extends Size {
  left: number;
  top: number;
}

export interface Point {
  left: number;
  top: number;
}

/** 達到 300 筆上限：buffer 總數到頂，或已經有事件因分類配額被丟掉 */
export function isCapReached(count: number, droppedQuota: number): boolean {
  return count >= LIMITS.bufferTotal || droppedQuota > 0;
}

/** 距角落邊距：視窗寬 < 480px 用 8px，否則 16px */
export function cornerMargin(viewportWidth: number): number {
  return viewportWidth < 480 ? 8 : 16;
}

/** 放開時吸附的角落：以錄製條中心點對視窗中線判斷（剛好在中線上算右／下） */
export function nearestCorner(rect: Rect, viewport: Size): RecBarCorner {
  const cx = rect.left + rect.width / 2;
  const cy = rect.top + rect.height / 2;
  const vertical = cy >= viewport.height / 2 ? 'b' : 't';
  const horizontal = cx >= viewport.width / 2 ? 'r' : 'l';
  return `${vertical}${horizontal}` as RecBarCorner;
}

/** 抽屜寬（px）：必須與 Drawer.tsx 的 w-[420px] 一致（E2E 量抽屜實際寬度把關） */
export const DRAWER_WIDTH_PX = 420;
/** 讓位時錄製條右緣與抽屜左緣的淨距：跨過抽屜 shadow-2xl 的左暈（美術 R016 第 1 節） */
export const DRAWER_GAP_PX = 24;
/** 錄製條桌面寬度：與外框 w-[360px] 一致 */
export const RECBAR_WIDTH_PX = 360;

/** 抽屜開著時右側要讓出的寬度（視窗比抽屜窄時抽屜滿版＝視窗寬）；抽屜關著為 0 */
export function drawerInset(drawerOpen: boolean, viewportWidth: number): number {
  return drawerOpen ? Math.min(DRAWER_WIDTH_PX, viewportWidth) : 0;
}

/** 錄製條實際寬度：與外框 max-w-[calc(100vw-16px)] 一致 */
export function recBarWidth(viewportWidth: number): number {
  return Math.min(RECBAR_WIDTH_PX, viewportWidth - 16);
}

/** 讓位設定：rightInset＝抽屜佔掉的右側寬度（0＝不讓位）；只影響右側角落 */
export interface DrawerAvoid {
  rightInset: number;
  viewportWidth: number;
  barWidth: number;
}

/**
 * 右側角落讓位後錄製條左緣的 x；小於 margin＝放不下（會被推出左邊界），呼叫端改貼左側 margin。
 * 1280 寬：1280 - 444 - 360 = 476；800 寬：800 - 444 - 360 = -4 < 16
 */
function avoidLeft(rightInset: number, viewportWidth: number, barWidth: number): number {
  return viewportWidth - (rightInset + DRAWER_GAP_PX) - barWidth;
}

/**
 * 停在角落時的錨點（right/bottom 等）：視窗縮放時仍貼角。
 * 帶 avoid 且 rightInset > 0 時，右側角落改貼抽屜左邊（right＝rightInset＋24）；
 * 放不下就改用左側錨點 left＝margin（只是顯示，corner 不變）。垂直邊距不變。
 */
export function cornerAnchor(
  corner: RecBarCorner,
  margin: number,
  avoid?: DrawerAvoid,
): Record<string, string> {
  const px = `${margin}px`;
  const vertical = corner[0] === 'b' ? 'bottom' : 'top';
  if (corner[1] === 'r' && avoid && avoid.rightInset > 0) {
    const fits = avoidLeft(avoid.rightInset, avoid.viewportWidth, avoid.barWidth) >= margin;
    return fits
      ? { [vertical]: px, right: `${avoid.rightInset + DRAWER_GAP_PX}px` }
      : { [vertical]: px, left: px };
  }
  return {
    [vertical]: px,
    [corner[1] === 'r' ? 'right' : 'left']: px,
  };
}

/** 某個角落換算成 left/top（吸附動畫的終點）；rightInset > 0 時右側角落算讓位後的位置（與 cornerAnchor 一致） */
export function cornerPoint(
  corner: RecBarCorner,
  size: Size,
  viewport: Size,
  margin: number,
  rightInset = 0,
): Point {
  let left: number;
  if (corner[1] === 'l') left = margin;
  else if (rightInset > 0) left = Math.max(margin, avoidLeft(rightInset, viewport.width, size.width));
  else left = viewport.width - size.width - margin;
  return {
    left,
    top: corner[0] === 't' ? margin : viewport.height - size.height - margin,
  };
}

/** 拖曳中把位置夾在視窗內（視窗比錄製條還小時貼齊左上邊距） */
export function clampPoint(point: Point, size: Size, viewport: Size, margin: number): Point {
  const clamp = (value: number, max: number) => Math.max(margin, Math.min(value, max));
  return {
    left: clamp(point.left, viewport.width - size.width - margin),
    top: clamp(point.top, viewport.height - size.height - margin),
  };
}

/** 經過時間 mm:ss；超過 1 小時分鐘繼續累加（60:00） */
export function formatElapsed(ms: number): string {
  const total = Math.max(0, Math.floor(ms / 1000));
  const minutes = Math.floor(total / 60);
  const seconds = total % 60;
  return `${String(minutes).padStart(2, '0')}:${String(seconds).padStart(2, '0')}`;
}

/** 拖曳門檻（px）：移動超過才算拖曳，避免點擊誤拖 */
export const DRAG_THRESHOLD_PX = 4;
/** 吸附動畫時長（與 styles.css 的 .bp-recbar-snap 一致） */
export const SNAP_MS = 180;
/** 「被取代」資訊條顯示多久自動收起（與 styles.css 的 .bp-superseded-strip 一致） */
export const SUPERSEDED_MS = 8_000;

// ---------- 元件 ----------

export interface RecBarStatus {
  /** manual buffer 目前的事件數 */
  count: number;
  /** 因分類配額被丟掉的筆數 */
  droppedQuota: number;
}

export interface RecBarProps {
  /** 錄製開始時間（Unix 毫秒） */
  startedAt: number;
  corner: RecBarCorner;
  /** 顯示首次提示（ui.recTipShownCount < 2 且未 dismissed，由呼叫端判斷） */
  showTip: boolean;
  /** 打包中：停止並打包按鈕停用 */
  packing: boolean;
  /** 打包失敗：顯示錯誤條，停止並打包可重試 */
  packError: boolean;
  /** 每秒讀一次事件數 */
  readStatus: () => RecBarStatus;
  onStop: () => void;
  onDiscard: () => void;
  onDismissTip: () => void;
  onCornerChange: (corner: RecBarCorner) => void;
  /** 抽屜（<bugpack-root>）開著：右側角落暫時貼到抽屜左邊（T031）；不改 corner、不寫儲存 */
  drawerOpen: boolean;
  /** 手動錄製快捷鍵（T047）：非空白時顯示在停止鈕的 title；未設定或查不到就不顯示括號 */
  stopShortcut?: string;
  /** 測試用時鐘 */
  now?: () => number;
}

const FOCUS_RING =
  'focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-blue-600 focus-visible:ring-offset-2 focus-visible:ring-offset-white';
const BUTTON_TEXT = 'text-[13px] leading-[18px] font-semibold whitespace-nowrap';
const PRIMARY_BUTTON = `inline-flex items-center h-8 px-2.5 shrink-0 rounded-md bg-blue-600 text-white hover:bg-blue-700 active:bg-blue-800 disabled:bg-blue-400 disabled:cursor-wait ${BUTTON_TEXT} ${FOCUS_RING}`;
const DANGER_BUTTON = `inline-flex items-center h-8 px-2.5 shrink-0 rounded-md bg-red-600 text-white hover:bg-red-700 active:bg-red-800 ${BUTTON_TEXT} focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-red-600 focus-visible:ring-offset-2 focus-visible:ring-offset-white`;
const SECONDARY_BUTTON = `inline-flex items-center h-8 px-2.5 shrink-0 rounded-md border border-slate-300 bg-white text-slate-800 text-[13px] leading-[18px] font-medium whitespace-nowrap hover:bg-slate-100 hover:text-slate-900 active:bg-slate-200 ${FOCUS_RING}`;
const ROW = 'flex items-center min-h-[44px] px-2 py-1.5 bg-white';

// ICON_BASE、關閉 ×、警示三角形與抽屜共用，在 icons.tsx；下面是只有錄製條在用的（錄製條的警示三角形是 14×14）

/** 資訊圓（原創幾何，R013 第 2.2 節） */
function IconInfo({ className }: { className: string }) {
  return (
    <svg {...ICON_BASE} width={14} height={14} class={`shrink-0 ${className}`}>
      <circle cx="8" cy="8" r="6" />
      <path d="M8 7.2v3.6M8 5.2h.01" />
    </svg>
  );
}

/** 6 點握把（原創幾何） */
function IconGrip() {
  return (
    <svg
      width="10"
      height="14"
      viewBox="0 0 10 14"
      fill="currentColor"
      aria-hidden="true"
      focusable="false"
      class="shrink-0 mr-1.5 text-slate-400 group-hover:text-slate-600"
    >
      <circle cx="3" cy="3" r="1" />
      <circle cx="7" cy="3" r="1" />
      <circle cx="3" cy="7" r="1" />
      <circle cx="7" cy="7" r="1" />
      <circle cx="3" cy="11" r="1" />
      <circle cx="7" cy="11" r="1" />
    </svg>
  );
}

const viewportSize = (): Size => ({
  width: document.documentElement.clientWidth || window.innerWidth,
  height: document.documentElement.clientHeight || window.innerHeight,
});

const prefersReducedMotion = (): boolean => {
  try {
    return window.matchMedia?.('(prefers-reduced-motion: reduce)').matches === true;
  } catch {
    return false;
  }
};

interface DragStart {
  pointerId: number;
  x: number;
  y: number;
  rect: Rect;
}

export function RecBar(props: RecBarProps) {
  const now = props.now ?? Date.now;
  const [clock, setClock] = useState(now);
  const [status, setStatus] = useState<RecBarStatus>(() => props.readStatus());
  const [confirming, setConfirming] = useState(false);
  const [viewport, setViewport] = useState<Size>(viewportSize);
  /** 拖曳中或吸附動畫中的 left/top；null＝停在角落（用錨點定位） */
  const [point, setPoint] = useState<Point | null>(null);
  const [dragging, setDragging] = useState(false);
  const [snapping, setSnapping] = useState(false);
  /** 被較新擷取取代的資訊條；key 遞增讓 CSS 動畫從頭播 */
  const [superseded, setSuperseded] = useState(false);
  const [supersededKey, setSupersededKey] = useState(0);
  const supersededTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const prevPackingRef = useRef(props.packing);

  const barRef = useRef<HTMLDivElement>(null);
  const discardRef = useRef<HTMLButtonElement>(null);
  const continueRef = useRef<HTMLButtonElement>(null);
  /** 離開確認列時把焦點還給 × */
  const restoreFocusRef = useRef(false);
  const dragRef = useRef<DragStart | null>(null);
  const draggingRef = useRef(false);
  const cleanupDragRef = useRef<(() => void) | null>(null);
  const snapTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  /**
   * 錨點定位用的抽屜狀態（T031）：落後 props.drawerOpen 一步，
   * 讓 effect 能先量到「舊位置」當讓位動畫起點；首次掛載就等於 props（直接落在讓位後位置，不閃）
   */
  const [layoutDrawerOpen, setLayoutDrawerOpen] = useState(props.drawerOpen);
  const prevDrawerOpenRef = useRef(props.drawerOpen);
  /** 讓位過渡：起點已設好、等 layout effect 開過渡（shiftTick 遞增觸發） */
  const shiftPendingRef = useRef(false);
  const [shiftTick, setShiftTick] = useState(0);
  // 最新的 props（拖曳監聽只綁一次，透過 ref 取最新的回呼）
  const propsRef = useRef(props);
  propsRef.current = props;

  // 每秒更新計時與事件數：每次用 now()-startedAt 算經過時間，
  // 下一次排到「startedAt 起算的下一個整秒」，避免 setInterval 的相位差讓畫面慢近 1 秒
  useEffect(() => {
    let timer: ReturnType<typeof setTimeout> | null = null;
    const schedule = (): void => {
      const elapsed = Math.max(0, now() - propsRef.current.startedAt);
      // 1～1000ms；若計時器提早觸發還差幾 ms，下一輪會以極短延遲補上
      const delay = 1000 - (elapsed % 1000);
      timer = setTimeout(() => {
        setClock(now());
        setStatus(propsRef.current.readStatus());
        schedule();
      }, delay);
    };
    schedule();
    return () => {
      if (timer) clearTimeout(timer);
    };
    // now 只在測試時注入、不會變動；readStatus 走 propsRef 取最新的
  }, []);

  // 視窗縮放：邊距（8／16px）跟著變
  useEffect(() => {
    const onResize = () => setViewport(viewportSize());
    window.addEventListener('resize', onResize);
    return () => window.removeEventListener('resize', onResize);
  }, []);

  // 卸載時清掉拖曳監聽、吸附與「被取代」計時器
  useEffect(
    () => () => {
      cleanupDragRef.current?.();
      if (snapTimerRef.current) clearTimeout(snapTimerRef.current);
      if (supersededTimerRef.current) clearTimeout(supersededTimerRef.current);
    },
    [],
  );

  /** 取消還沒開始的讓位過渡與吸附計時器（連續開關抽屜、開始拖曳時以最新狀態為準） */
  const cancelSnap = (): void => {
    shiftPendingRef.current = false;
    if (snapTimerRef.current) {
      clearTimeout(snapTimerRef.current);
      snapTimerRef.current = null;
    }
  };

  // 抽屜開關（T031，美術 R016 第 2 節）：右側角落從目前位置滑到讓位後／歸位的角落（沿用 .bp-recbar-snap 180ms）
  // 用 left/top 補間，才能處理 right ↔ left 錨點切換（窄視窗）；左側角落、拖曳中不動
  useEffect(() => {
    const drawerOpen = props.drawerOpen;
    if (prevDrawerOpenRef.current === drawerOpen) return;
    prevDrawerOpenRef.current = drawerOpen;
    // 拖曳中：不搶 point，放開時 finishDrag 依最新 drawerOpen 吸附
    if (draggingRef.current || propsRef.current.corner[1] !== 'r') {
      setLayoutDrawerOpen(drawerOpen);
      return;
    }
    cancelSnap();
    const bar = barRef.current;
    if (!bar || prefersReducedMotion()) {
      setSnapping(false);
      setPoint(null);
      setLayoutDrawerOpen(drawerOpen);
      return;
    }
    // 起點：目前畫面上的位置（錨點還是舊的；吸附途中則是補間中的位置），先不帶過渡固定住；
    // 起點套進 DOM 後由下面的 layout effect 開過渡並設終點
    const rect = bar.getBoundingClientRect();
    setSnapping(false);
    setPoint({ left: rect.left, top: rect.top });
    setLayoutDrawerOpen(drawerOpen);
    shiftPendingRef.current = true;
    setShiftTick((tick) => tick + 1);
  }, [props.drawerOpen]);

  // 讓位過渡第二步：起點已在 DOM 上，強制排版讓瀏覽器記下起點，再加 .bp-recbar-snap 並設終點。
  // 不用 requestAnimationFrame：headless／沒有畫面更新時 rAF 可能不觸發，錄製條會卡在起點
  useLayoutEffect(() => {
    if (!shiftPendingRef.current) return;
    shiftPendingRef.current = false;
    const bar = barRef.current;
    if (!bar || draggingRef.current) return;
    const r = bar.getBoundingClientRect(); // 同時強制排版
    const vp = viewportSize();
    setSnapping(true);
    setPoint(
      cornerPoint(
        propsRef.current.corner,
        { width: r.width, height: r.height },
        vp,
        cornerMargin(vp.width),
        drawerInset(propsRef.current.drawerOpen, vp.width),
      ),
    );
    snapTimerRef.current = setTimeout(() => {
      snapTimerRef.current = null;
      setSnapping(false);
      setPoint(null);
    }, SNAP_MS);
  }, [shiftTick]);

  const hideSuperseded = (): void => {
    if (supersededTimerRef.current) {
      clearTimeout(supersededTimerRef.current);
      supersededTimerRef.current = null;
    }
    setSuperseded(false);
  };

  // 「被取代」偵測：packing 由 true 變 false 且沒有錯誤 → 顯示 8 秒；再打包或打包失敗 → 收起
  useEffect(() => {
    const wasPacking = prevPackingRef.current;
    prevPackingRef.current = props.packing;
    if (props.packing || props.packError) {
      hideSuperseded();
      return;
    }
    if (!wasPacking) return;
    if (supersededTimerRef.current) clearTimeout(supersededTimerRef.current);
    setSuperseded(true);
    setSupersededKey((key) => key + 1);
    supersededTimerRef.current = setTimeout(() => {
      supersededTimerRef.current = null;
      setSuperseded(false);
    }, SUPERSEDED_MS);
  }, [props.packing, props.packError]);

  // 進入確認列：焦點落在 [繼續錄]（避免連按 Enter 誤棄）；返回：焦點回 ×
  useEffect(() => {
    if (confirming) {
      continueRef.current?.focus();
    } else if (restoreFocusRef.current) {
      restoreFocusRef.current = false;
      discardRef.current?.focus();
    }
  }, [confirming]);

  const finishDrag = (): void => {
    cleanupDragRef.current?.();
    cleanupDragRef.current = null;
    const start = dragRef.current;
    dragRef.current = null;
    if (!draggingRef.current || !start) return;
    draggingRef.current = false;
    setDragging(false);

    const bar = barRef.current;
    const vp = viewportSize();
    const margin = cornerMargin(vp.width);
    const rect = bar?.getBoundingClientRect();
    const size = rect ? { width: rect.width, height: rect.height } : start.rect;
    const current = rect ? { left: rect.left, top: rect.top } : start.rect;
    const corner = nearestCorner({ ...current, ...size }, vp);
    propsRef.current.onCornerChange(corner);

    if (prefersReducedMotion()) {
      setPoint(null);
      return;
    }
    // 從放開的位置滑到角落（抽屜開著時是讓位後的位置），結束後改回該角的錨點
    cancelSnap();
    setSnapping(true);
    setPoint(
      cornerPoint(corner, size, vp, margin, drawerInset(propsRef.current.drawerOpen, vp.width)),
    );
    snapTimerRef.current = setTimeout(() => {
      snapTimerRef.current = null;
      setSnapping(false);
      setPoint(null);
    }, SNAP_MS);
  };

  const onPointerDown = (event: PointerEvent): void => {
    if (event.button !== 0) return;
    // 按鈕上按下不拖（點擊照常）
    if ((event.target as Element | null)?.closest?.('button')) return;
    const bar = barRef.current;
    if (!bar) return;
    cleanupDragRef.current?.();
    const r = bar.getBoundingClientRect();
    dragRef.current = {
      pointerId: event.pointerId,
      x: event.clientX,
      y: event.clientY,
      rect: { left: r.left, top: r.top, width: r.width, height: r.height },
    };

    const onMove = (move: PointerEvent): void => {
      const start = dragRef.current;
      if (!start || move.pointerId !== start.pointerId) return;
      const dx = move.clientX - start.x;
      const dy = move.clientY - start.y;
      if (!draggingRef.current) {
        if (Math.hypot(dx, dy) < DRAG_THRESHOLD_PX) return;
        draggingRef.current = true;
        setDragging(true);
        cancelSnap();
        setSnapping(false);
        try {
          bar.setPointerCapture(start.pointerId);
        } catch {
          // 指標已失效：照樣靠 window 監聽跟隨
        }
      }
      move.preventDefault();
      const vp = viewportSize();
      setPoint(
        clampPoint(
          { left: start.rect.left + dx, top: start.rect.top + dy },
          start.rect,
          vp,
          cornerMargin(vp.width),
        ),
      );
    };
    const onUp = (up: PointerEvent): void => {
      if (dragRef.current && up.pointerId !== dragRef.current.pointerId) return;
      finishDrag();
    };
    window.addEventListener('pointermove', onMove, true);
    window.addEventListener('pointerup', onUp, true);
    window.addEventListener('pointercancel', onUp, true);
    cleanupDragRef.current = () => {
      window.removeEventListener('pointermove', onMove, true);
      window.removeEventListener('pointerup', onUp, true);
      window.removeEventListener('pointercancel', onUp, true);
    };
  };

  const { corner, packing, packError, showTip } = props;
  const atBottom = corner[0] === 'b';
  const capReached = isCapReached(status.count, status.droppedQuota);
  const margin = cornerMargin(viewport.width);
  const position: Record<string, string> = point
    ? { left: `${point.left}px`, top: `${point.top}px` }
    : cornerAnchor(corner, margin, {
        rightInset: drawerInset(layoutDrawerOpen, viewport.width),
        viewportWidth: viewport.width,
        barWidth: recBarWidth(viewport.width),
      });

  const enterConfirm = (): void => {
    // 進入放棄確認就收起「被取代」：按「繼續錄」回來時不再冒出過期的通知
    hideSuperseded();
    setConfirming(true);
  };
  const stop = (): void => {
    hideSuperseded();
    props.onStop();
  };
  const leaveConfirm = (): void => {
    restoreFocusRef.current = true;
    setConfirming(false);
  };

  // 附帶條：打包失敗 ＞ 被取代 ＞ 300 筆 ＞ 首次提示；確認列時收起
  const stripBorder = atBottom ? 'border-b' : 'border-t';
  let strip = null;
  if (!confirming) {
    if (packError) {
      strip = (
        <div
          role="alert"
          data-testid="bp-recbar-error"
          class={`flex items-center justify-between gap-2 px-2.5 py-2 bg-red-50 text-red-900 border-red-200 text-[13px] leading-[18px] ${stripBorder}`}
        >
          <span class="flex items-center gap-1.5 min-w-0">
            <IconAlert size={14} className="text-red-700" />
            <span class="font-medium">{t('recbarPackFailed')}</span>
          </span>
          <button
            type="button"
            data-testid="bp-recbar-error-discard"
            class={`inline-flex items-center h-7 px-2 shrink-0 rounded border border-red-300 bg-white text-red-900 text-[13px] leading-[18px] font-medium whitespace-nowrap hover:bg-red-100 active:bg-red-200 ${FOCUS_RING}`}
            onClick={enterConfirm}
          >
            {t('recbarConfirmDiscard')}
          </button>
        </div>
      );
    } else if (superseded) {
      // 中性資訊藍（不是錯誤紅、不是警示琥珀）；不設 ×，8 秒自動收起（R013 第 2 節）
      strip = (
        <div
          key={supersededKey}
          role="status"
          data-testid="recbar-superseded"
          class={`bp-superseded-strip relative flex items-start gap-1.5 px-2.5 py-2 bg-blue-50 text-blue-900 border-blue-200 text-[13px] leading-[18px] font-medium ${stripBorder}`}
        >
          <IconInfo className="text-blue-700 mt-[2px]" />
          <span class="min-w-0">{t('recbarSuperseded')}</span>
          <span
            aria-hidden="true"
            class={`bp-superseded-bar pointer-events-none absolute inset-x-0 h-[2px] bg-blue-400/60 origin-left ${
              atBottom ? 'bottom-0' : 'top-0'
            }`}
          />
        </div>
      );
    } else if (capReached) {
      // 文案不寫固定數字（R010 #2）；可能折兩行，圖示對齊第一行
      strip = (
        <div
          role="status"
          data-testid="bp-recbar-cap"
          class={`flex items-start gap-1.5 px-2.5 py-2 bg-amber-50 text-amber-900 border-amber-200 text-[13px] leading-[18px] font-medium ${stripBorder}`}
        >
          <IconAlert size={14} className="text-amber-700 mt-[2px]" />
          <span class="min-w-0">{t('recbarCap')}</span>
        </div>
      );
    } else if (showTip) {
      // 整條仍是一顆按鈕（點哪裡都關），右側改成灰色文字「Got it／知道了」，不再用 ×（R010 #8）
      strip = (
        <button
          type="button"
          data-testid="bp-recbar-tip"
          class={`group/tip w-full flex items-center justify-between gap-2 px-2.5 py-2 text-left bg-slate-50 hover:bg-slate-100 active:bg-slate-200 text-[13px] leading-[18px] text-slate-700 border-slate-200 ${stripBorder} ${FOCUS_RING}`}
          onClick={props.onDismissTip}
        >
          <span class="min-w-0">{t('recbarTip')}</span>
          <span
            data-testid="bp-recbar-tip-dismiss"
            class="shrink-0 whitespace-nowrap px-1.5 py-0.5 -mr-1 rounded text-[13px] leading-[18px] font-medium text-slate-600 group-hover/tip:text-slate-900 group-hover/tip:bg-slate-200/70 transition-colors duration-150"
          >
            {t('recbarTipGotIt')}
          </span>
        </button>
      );
    }
  }

  const countText = status.count === 1 ? t('recbarEventsOne') : t('recbarEvents', status.count);

  // 停止鈕 title 顯示實際快捷鍵（T047，R010 #10）；純空白視同未設定，避免出現空括號
  const stopShortcut = props.stopShortcut?.trim();
  const stopTitle = stopShortcut ? t('recbarStopTitle', stopShortcut) : t('recbarStop');

  // 確認列（T047，R010 #12、美術 R023 第二節）：外層不加 gap，靜態紅點＋問句包成一組，
  // 紅點左緣與主列紅點同位置（grip 的 mr-1.5），切換時不跳動；紅點不帶 bp-rec-dot（不閃、無外暈）
  const mainRow = confirming ? (
    <div class={ROW} data-testid="bp-recbar-confirm">
      <IconGrip />
      <span class="flex items-center gap-1.5 min-w-0">
        <span
          data-testid="bp-recbar-confirm-dot"
          aria-hidden="true"
          class="w-2 h-2 rounded-full bg-red-600 shrink-0"
        />
        <span class="text-[13px] leading-[18px] font-semibold text-slate-900 whitespace-nowrap">
          {t('recbarConfirmQuestion')}
        </span>
      </span>
      <span class="ml-auto pl-1.5 flex items-center gap-1.5 shrink-0">
        <button
          type="button"
          data-testid="bp-recbar-confirm-discard"
          class={DANGER_BUTTON}
          onClick={props.onDiscard}
        >
          {t('recbarConfirmDiscard')}
        </button>
        <button
          ref={continueRef}
          type="button"
          data-testid="bp-recbar-confirm-continue"
          class={SECONDARY_BUTTON}
          onClick={leaveConfirm}
        >
          {t('recbarConfirmContinue')}
        </button>
      </span>
    </div>
  ) : (
    <div class={ROW}>
      <IconGrip />
      <span class="flex items-center gap-1.5 shrink-0">
        <span class="bp-rec-dot w-2 h-2 rounded-full bg-red-600 shrink-0" aria-hidden="true" />
        <span class="text-[13px] leading-[18px] font-bold tracking-[0.02em] text-red-700">
          {t('recbarRec')}
        </span>
        <span
          data-testid="bp-recbar-timer"
          class="min-w-[38px] text-[13px] leading-[18px] font-semibold text-slate-900 tabular-nums whitespace-nowrap"
        >
          {formatElapsed(clock - props.startedAt)}
        </span>
      </span>
      <span class="w-px h-4 bg-slate-200 mx-1.5 shrink-0" aria-hidden="true" />
      <span
        data-testid="bp-recbar-count"
        // 事件數含成功的 API 請求，和預覽「已擷取」分類計數不同，用 title 說明（R010 #11c）
        title={t('recbarEventsTitle')}
        class="text-[13px] leading-[18px] tabular-nums whitespace-nowrap shrink-0 text-slate-600 font-medium"
      >
        {countText}
      </span>
      <span class="flex-1 min-w-[6px]" />
      <button
        type="button"
        data-testid="bp-recbar-stop"
        title={stopTitle}
        class={PRIMARY_BUTTON}
        disabled={packing}
        onClick={stop}
      >
        {t('recbarStop')}
      </button>
      <button
        ref={discardRef}
        type="button"
        data-testid="bp-recbar-discard"
        aria-label={t('recbarDiscard')}
        title={t('recbarDiscard')}
        class="ml-1 inline-flex items-center justify-center w-7 h-7 shrink-0 rounded bg-transparent text-slate-500 hover:bg-red-50 hover:text-red-700 active:bg-red-100 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-blue-600 focus-visible:ring-offset-1 focus-visible:ring-offset-white"
        onClick={enterConfirm}
      >
        <IconClose />
      </button>
    </div>
  );

  return (
    <div
      ref={barRef}
      dir="ltr"
      role="region"
      aria-label={t('recbarLabel')}
      data-testid="bp-recbar"
      data-corner={corner}
      class={`group bp-font-sans pointer-events-auto fixed z-[2147483647] flex ${
        atBottom ? 'flex-col-reverse' : 'flex-col'
      } w-[360px] max-w-[calc(100vw-16px)] rounded-[10px] overflow-hidden bg-white text-slate-900 text-[13px] leading-[18px] font-normal text-left border select-none touch-none ${
        dragging
          ? 'border-blue-400 opacity-95 cursor-grabbing bp-recbar-shadow-dragging'
          : 'border-slate-300 cursor-grab bp-recbar-shadow'
      } ${snapping ? 'bp-recbar-snap' : ''}`}
      style={position}
      onPointerDown={onPointerDown}
    >
      {mainRow}
      {strip}
    </div>
  );
}
