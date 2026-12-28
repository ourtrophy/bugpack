// 抽屜的畫面截圖：縮圖列、放大檢視層（T077；architecture 第 21.4 節、美術 R030 T077）
// 安全：
// - 圖一律畫在 closed shadow root 裡的 <canvas>。抽屜是 open shadow root，網頁腳本走得進來，
//   直接放 canvas 會讓網頁讀到截圖像素（可能含跨來源 iframe 的內容）
// - dataUrl 不寫進任何屬性、console 或錯誤訊息
import type { RefObject } from 'preact';
import { useLayoutEffect, useRef, useState } from 'preact/hooks';
import { t } from '../../shared/i18n.ts';
import type { DrawerProps } from './Drawer.tsx';
import {
  IconAlert,
  IconClose,
  IconExternal,
  IconImageOff,
  IconTrash,
  IconZoomIn,
} from './icons.tsx';
import { FOCUS_RING, SECONDARY_BUTTON } from './sharedClasses.tsx';
import { decodeShot } from './shotImage.ts';

type Shot = NonNullable<DrawerProps['shot']>;

/** 縮圖的版面尺寸（CSS px） */
const THUMB_WIDTH = 96;
const THUMB_HEIGHT = 60;

// ---------- 畫布 ----------

/** 縮圖：完整顯示不裁切（角落的機密也要看得到），四周補淺灰，圖緣描一圈細線 */
function paintThumb(canvas: HTMLCanvasElement, bitmap: ImageBitmap): void {
  const dpr = window.devicePixelRatio || 1;
  const cw = Math.round(THUMB_WIDTH * dpr);
  const ch = Math.round(THUMB_HEIGHT * dpr);
  canvas.width = cw;
  canvas.height = ch;
  const ctx = canvas.getContext('2d');
  if (!ctx) throw new Error('canvas 2d unavailable');
  ctx.fillStyle = '#e2e8f0';
  ctx.fillRect(0, 0, cw, ch);
  const scale = Math.min(cw / bitmap.width, ch / bitmap.height);
  // 極端長寬比時短邊至少留 2px，不會整張消失
  const w = Math.max(2 * dpr, bitmap.width * scale);
  const h = Math.max(2 * dpr, bitmap.height * scale);
  const x = (cw - w) / 2;
  const y = (ch - h) / 2;
  ctx.imageSmoothingQuality = 'high';
  ctx.drawImage(bitmap, x, y, w, h);
  ctx.strokeStyle = 'rgba(15, 23, 42, 0.14)';
  ctx.lineWidth = dpr;
  ctx.strokeRect(x + dpr / 2, y + dpr / 2, w - dpr, h - dpr);
}

/** 檢視層：原始像素，縮放交給 CSS */
function paintFull(canvas: HTMLCanvasElement, bitmap: ImageBitmap): void {
  canvas.width = bitmap.width;
  canvas.height = bitmap.height;
  const ctx = canvas.getContext('2d');
  if (!ctx) throw new Error('canvas 2d unavailable');
  ctx.drawImage(bitmap, 0, 0);
}

interface ShotCanvasProps {
  shot: Shot;
  mode: 'thumb' | 'full';
  class?: string;
  style?: { width: string; height: string };
  onReady?: (width: number, height: number) => void;
  onDecodeError: (id: string) => void;
}

/**
 * 把截圖畫在巢狀 closed shadow root 裡。Preact 只管外層容器，宿主由 effect 自己建。
 * 宿主用一般 <div>，不可用自訂元素名稱：網頁可以先註冊同名元素拿到 closed root
 */
export function ShotCanvas(props: ShotCanvasProps) {
  const { shot, mode } = props;
  const { id, dataUrl = '' } = shot;
  const containerRef = useRef<HTMLDivElement>(null);
  const latest = useRef(props);
  latest.current = props;

  useLayoutEffect(() => {
    const container = containerRef.current;
    if (!container) return;

    // 順序固定：建立 → attachShadow → 才插入 DOM，全程同步。
    // 先插入的話網頁可以用 MutationObserver 搶先 attachShadow，拿到 root
    const host = document.createElement('div');
    let root: ShadowRoot | null = null;
    try {
      root = host.attachShadow({ mode: 'closed' });
    } catch {
      // 當成解碼失敗；不可退回讀 host.shadowRoot：那可能是網頁建的
    }
    host.dataset.testid = 'bp-shot-canvas';
    host.style.display = 'block';
    host.style.width = '100%';
    host.style.height = '100%';
    if (root) container.appendChild(host);

    let cancelled = false;
    // 失敗一律走非同步回報：擁有者會重新渲染，不可在這次 commit 裡面觸發
    void (root ? decodeShot(dataUrl) : Promise.resolve(null)).then((bitmap) => {
      try {
        // 已卸載或已換圖：結果丟掉，不回報
        if (cancelled) return;
        if (!bitmap || !root) throw new Error('screenshot decode failed');
        const canvas = document.createElement('canvas');
        canvas.style.display = 'block';
        canvas.style.width = '100%';
        canvas.style.height = '100%';
        (mode === 'thumb' ? paintThumb : paintFull)(canvas, bitmap);
        root.appendChild(canvas);
        host.dataset.shotWidth = String(bitmap.width);
        host.dataset.shotHeight = String(bitmap.height);
        host.dataset.shotReady = 'true';
        latest.current.onReady?.(bitmap.width, bitmap.height);
      } catch {
        latest.current.onDecodeError(id);
      } finally {
        // 畫完就不再需要點陣圖，馬上釋放（不等卸載）
        bitmap?.close();
      }
    });

    return () => {
      cancelled = true;
      host.remove();
    };
  }, [id, dataUrl, mode]);

  return <div ref={containerRef} class={props.class} style={props.style} />;
}

// ---------- 狀態 ----------

interface ShotPanelOptions {
  shot: Shot | undefined;
  /** 縮圖列看得到時才為 true（打包中、全文模式為 false） */
  enabled: boolean;
  /** 縮圖列的按鈕都不在時，焦點移到這裡（抽屜本體），免得掉回宿主頁讓 Esc 失效 */
  fallbackFocusRef: RefObject<HTMLElement | null>;
  escapeRef: DrawerProps['escapeRef'];
  onRemove: (() => void) | undefined;
  onRestore: (() => void) | undefined;
  onDecodeError: ((id: string) => void) | undefined;
}

export type ShotPanelController = ReturnType<typeof useShotPanel>;

/** 檢視層開關、焦點去向、解碼失敗去重。「有沒有圖」只看 shot.status，這裡不另存 */
export function useShotPanel(options: ShotPanelOptions) {
  const { shot, enabled, fallbackFocusRef, escapeRef, onRemove, onRestore } = options;
  /** 正在檢視哪一張；換圖或狀態不再是 ok 時，下面的 viewerOpen 立刻變 false */
  const [viewerId, setViewerId] = useState<string | null>(null);
  const viewerOpen = enabled && viewerId !== null && shot?.status === 'ok' && shot.id === viewerId;

  /** 即時旗標：closeViewer 要在重新渲染前就知道已經關了 */
  const openRef = useRef(false);
  const wasOpen = useRef(false);
  const thumbRef = useRef<HTMLButtonElement>(null);
  const removeRef = useRef<HTMLButtonElement>(null);
  const restoreRef = useRef<HTMLButtonElement>(null);
  const cardRef = useRef<HTMLDivElement>(null);
  /** 按了移除／復原後，焦點要移到取代它的那顆按鈕（被按的那顆會卸載） */
  const pendingFocus = useRef<{ id: string; target: 'remove' | 'restore' } | null>(null);
  /** 移除前的卡片高度：已移除時沿用，切換不跳動 */
  const measured = useRef<{ id: string; height: number } | null>(null);
  const reportedId = useRef<string | null>(null);

  // 回傳是否真的關了；連續呼叫兩次，第二次回 false（不等重新渲染）
  const closeViewer = (): boolean => {
    if (!openRef.current) return false;
    openRef.current = false;
    setViewerId(null);
    return true;
  };

  // 檢視層由開變關（Esc、關閉鈕、移除、換圖、解碼失敗都走這裡）：
  // 焦點回縮圖；已移除就給「復原」
  useLayoutEffect(() => {
    openRef.current = viewerOpen;
    if (wasOpen.current && !viewerOpen) {
      // 換圖或狀態改變造成的關閉也要清掉，之後同一張圖復原時才不會自己又打開
      setViewerId(null);
      const target = restoreRef.current ?? thumbRef.current ?? fallbackFocusRef.current;
      target?.focus({ preventScroll: true });
    }
    wasOpen.current = viewerOpen;
  }, [viewerOpen]);

  // 移除／復原：擁有者改了 status、對應按鈕出現後才移焦點
  useLayoutEffect(() => {
    const pending = pendingFocus.current;
    if (!pending) return;
    if (pending.id !== shot?.id) {
      pendingFocus.current = null;
      return;
    }
    const el = pending.target === 'restore' ? restoreRef.current : removeRef.current;
    if (!el) return;
    pendingFocus.current = null;
    el.focus({ preventScroll: true });
  }, [shot?.id, shot?.status]);

  useLayoutEffect(() => {
    if (!escapeRef) return;
    escapeRef.current = closeViewer;
    return () => {
      escapeRef.current = null;
    };
  }, [escapeRef]);

  const remove = () => {
    if (!shot) return;
    if (cardRef.current) {
      measured.current = { id: shot.id, height: cardRef.current.offsetHeight };
    }
    pendingFocus.current = { id: shot.id, target: 'restore' };
    closeViewer();
    onRemove?.();
  };
  const restore = () => {
    if (!shot) return;
    pendingFocus.current = { id: shot.id, target: 'remove' };
    onRestore?.();
  };
  /** 縮圖與檢視層各自解碼，同一張圖只往上回報一次 */
  const reportDecodeError = (id: string) => {
    if (reportedId.current === id) return;
    reportedId.current = id;
    options.onDecodeError?.(id);
  };

  return {
    viewerOpen,
    openViewer: () => setViewerId(shot?.id ?? null),
    closeViewer,
    remove,
    restore,
    reportDecodeError,
    thumbRef,
    removeRef,
    restoreRef,
    cardRef,
    removedMinHeight:
      measured.current && measured.current.id === shot?.id ? measured.current.height : undefined,
  };
}

// ---------- 縮圖列 ----------

function shotTitle(shot: Shot): string {
  return t(shot.kind === 'afterNavigation' ? 'drawerShotTitleAfterNavigation' : 'drawerShotTitle');
}

export function ShotRow({
  shot,
  panel,
  showTip,
  onOpenSettings,
}: {
  shot: Shot;
  panel: ShotPanelController;
  showTip: boolean;
  onOpenSettings: (() => void) | undefined;
}) {
  if (shot.status === 'failed' || shot.status === 'otherSite') {
    return (
      <div
        data-testid="bp-shot"
        data-status={shot.status}
        class="rounded-md border border-slate-200 bg-slate-50 px-3 py-2.5"
      >
        <p class="flex items-start gap-2 text-[13px] leading-[18px] text-slate-600">
          <IconImageOff className="text-slate-500 shrink-0 mt-[1px]" />
          <span>{t(shot.status === 'failed' ? 'drawerShotFailed' : 'drawerShotOtherSite')}</span>
        </p>
      </div>
    );
  }

  if (shot.status === 'removed') {
    return (
      <div
        data-testid="bp-shot"
        data-status="removed"
        class="rounded-md border border-dashed border-slate-300 bg-slate-50 p-3"
        style={panel.removedMinHeight ? { minHeight: `${panel.removedMinHeight}px` } : undefined}
      >
        <div class="flex items-center justify-between gap-3 min-h-[68px]">
          <div class="flex items-center gap-2 min-w-0 text-[13px] leading-[18px] font-medium text-slate-600">
            <IconImageOff className="text-slate-500 shrink-0" />
            <span>{t('drawerShotRemoved')}</span>
          </div>
          <button
            ref={panel.restoreRef}
            type="button"
            data-testid="bp-shot-restore"
            class={`${SECONDARY_BUTTON} shrink-0`}
            onClick={panel.restore}
          >
            {t('drawerShotUndo')}
          </button>
        </div>
      </div>
    );
  }

  return (
    <div>
      <div
        ref={panel.cardRef}
        data-testid="bp-shot"
        data-status="ok"
        class="rounded-md border border-slate-200 bg-slate-50 p-3"
      >
        <div class="flex items-start gap-3 min-h-[68px]">
          <button
            ref={panel.thumbRef}
            type="button"
            data-testid="bp-shot-thumb"
            aria-label={t('drawerShotEnlarge')}
            title={t('drawerShotEnlarge')}
            onClick={panel.openViewer}
            class={`group relative w-24 h-[60px] shrink-0 rounded overflow-hidden bg-slate-200 border border-slate-500 shadow-[0_1px_2px_rgba(15,23,42,0.10)] hover:border-blue-600 transition-colors duration-150 cursor-zoom-in ${FOCUS_RING} focus-visible:ring-offset-slate-50`}
          >
            <ShotCanvas
              shot={shot}
              mode="thumb"
              class="w-full h-full"
              onDecodeError={panel.reportDecodeError}
            />
            <span class="pointer-events-none absolute bottom-1 right-1 w-5 h-5 rounded bg-slate-900/80 text-white ring-1 ring-white/25 flex items-center justify-center group-hover:bg-blue-600 transition-colors duration-150">
              <IconZoomIn />
            </span>
          </button>
          <div class="min-w-0 flex-1">
            <div class="flex items-start justify-between gap-2 min-h-7">
              <h3 class="pt-[4px] text-[14px] leading-[20px] font-semibold text-slate-800">
                {shotTitle(shot)}
              </h3>
              <button
                ref={panel.removeRef}
                type="button"
                data-testid="bp-shot-remove"
                class={`${SECONDARY_BUTTON} shrink-0 self-start`}
                onClick={panel.remove}
              >
                {t('drawerShotRemove')}
              </button>
            </div>
            <p class="mt-1 flex items-start gap-1.5 text-[13px] leading-[18px] text-amber-800">
              <IconAlert size={14} className="text-amber-700 mt-[2px]" />
              <span>{t('drawerShotPrivacy')}</span>
            </p>
          </div>
        </div>
      </div>
      {/* 首次提示放在卡片外面：放進去會把卡片撐高，和「已移除」不等高 */}
      {showTip && (
        <div
          data-testid="bp-shot-tip"
          class="mt-1.5 px-0.5 flex flex-wrap items-center gap-x-1.5 gap-y-0.5 text-[13px] leading-[18px] text-slate-600"
        >
          <span>{t('drawerShotTip')}</span>
          {onOpenSettings && (
            <button
              type="button"
              data-testid="bp-shot-settings"
              onClick={onOpenSettings}
              class="inline-flex items-center gap-1 rounded bg-transparent text-[13px] leading-[18px] font-medium text-blue-700 underline decoration-blue-300 underline-offset-2 hover:text-blue-800 hover:decoration-blue-800 active:text-blue-900 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-blue-600 focus-visible:ring-offset-1 focus-visible:ring-offset-white"
            >
              <span>{t('drawerShotTipLink')}</span>
              <IconExternal className="shrink-0 text-blue-600/80" />
            </button>
          )}
        </div>
      )}
    </div>
  );
}

// ---------- 放大檢視層 ----------

const VIEWER_FOCUS =
  'focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-blue-400 focus-visible:ring-offset-2 focus-visible:ring-offset-slate-900';

export function ShotViewer({
  shot,
  panel,
  onKeyDown,
}: {
  shot: Shot;
  panel: ShotPanelController;
  /** 沒裝 keyGuard 時的 Esc（檢視層在 <aside> 外面，冒泡不會經過抽屜） */
  onKeyDown: (event: KeyboardEvent) => void;
}) {
  const [zoom, setZoom] = useState<'fit' | 'full'>('fit');
  const [size, setSize] = useState<{ width: number; height: number } | null>(null);
  const [available, setAvailable] = useState<{ width: number; height: number } | null>(null);
  const stageRef = useRef<HTMLDivElement>(null);
  const removeRef = useRef<HTMLButtonElement>(null);
  const closeRef = useRef<HTMLButtonElement>(null);
  const imageRef = useRef<HTMLButtonElement>(null);

  useLayoutEffect(() => {
    closeRef.current?.focus({ preventScroll: true });
    const measure = () => {
      const stage = stageRef.current;
      if (!stage) return;
      const style = getComputedStyle(stage);
      const px = (value: string) => Number.parseFloat(value) || 0;
      // 用 offset 尺寸：不受 100% 時出現的捲軸影響
      setAvailable({
        width: stage.offsetWidth - px(style.paddingLeft) - px(style.paddingRight),
        height: stage.offsetHeight - px(style.paddingTop) - px(style.paddingBottom),
      });
    };
    measure();
    window.addEventListener('resize', measure);
    return () => window.removeEventListener('resize', measure);
  }, []);

  const isFull = zoom === 'full';
  // 符合視窗時只縮小、不放大，小圖不會糊掉
  const scale =
    size && available && !isFull
      ? Math.max(0, Math.min(1, available.width / size.width, available.height / size.height))
      : 1;
  const canvasStyle = {
    width: `${(size?.width ?? 0) * scale}px`,
    height: `${(size?.height ?? 0) * scale}px`,
  };

  // 焦點困在層內靠前後兩個哨兵，不靠 keydown：keyGuard 會在 window 攔下 keydown，這裡收不到 Tab
  const sentinel = (target: RefObject<HTMLButtonElement | null>) => (
    <div
      tabIndex={0}
      aria-hidden="true"
      data-testid="bp-shot-sentinel"
      class="fixed top-0 left-0 w-0 h-0 outline-none"
      onFocus={() => target.current?.focus({ preventScroll: true })}
    />
  );

  return (
    <>
      {sentinel(imageRef)}
      {/* tabIndex -1：點到工具列空白處時焦點留在層內，Esc 才有效 */}
      <div
        role="dialog"
        aria-modal="true"
        aria-label={shotTitle(shot)}
        tabIndex={-1}
        data-testid="bp-shot-viewer"
        data-shot-zoom={zoom}
        onKeyDown={onKeyDown}
        class="outline-none bp-viewer-in bp-font-sans pointer-events-auto fixed inset-0 z-[2147483647] flex flex-col bg-slate-950/85 backdrop-blur-[2px] text-white text-left"
      >
        <div class="flex-none h-12 px-3 sm:px-4 bg-slate-900/95 border-b border-slate-700/80 flex items-center justify-between gap-2 sm:gap-3">
          <div class="flex items-center gap-2 min-w-0">
            <span class="text-[14px] leading-[20px] font-semibold text-white truncate">
              {shotTitle(shot)}
            </span>
            <span class="shrink-0 hidden min-[360px]:inline-flex items-center h-6 px-2 rounded bg-slate-800 border border-slate-600 text-[12px] leading-[16px] font-medium text-slate-100 tabular-nums">
              {isFull ? '100%' : t('drawerShotZoomFit')}
            </span>
            <span
              aria-live="polite"
              class="hidden sm:inline text-[12px] leading-[16px] text-slate-300 truncate"
            >
              {t(isFull ? 'drawerShotZoomHintFit' : 'drawerShotZoomHintFull')}
            </span>
          </div>
          <div class="flex items-center gap-2 shrink-0">
            <button
              ref={removeRef}
              type="button"
              data-testid="bp-shot-viewer-remove"
              onClick={panel.remove}
              class={`inline-flex items-center gap-1.5 h-8 px-2.5 sm:px-3 rounded-md border border-red-400 bg-red-950/60 text-red-100 text-[13px] leading-[18px] font-medium whitespace-nowrap hover:bg-red-900/80 active:bg-red-900 transition-colors duration-150 ${VIEWER_FOCUS}`}
            >
              <IconTrash />
              {t('drawerShotRemove')}
            </button>
            <button
              ref={closeRef}
              type="button"
              data-testid="bp-shot-viewer-close"
              aria-label={t('drawerShotClose')}
              title={t('drawerShotClose')}
              onClick={panel.closeViewer}
              class={`inline-flex items-center justify-center w-8 h-8 rounded-md border border-slate-500 bg-slate-800 text-slate-100 hover:bg-slate-700 hover:text-white active:bg-slate-600 transition-colors duration-150 ${VIEWER_FOCUS}`}
            >
              <IconClose size={16} />
            </button>
          </div>
        </div>
        {/* 不可用 items-center／justify-center：100% 溢出時上緣與左緣會捲不到，置中交給內層 m-auto */}
        <div
          ref={stageRef}
          data-testid="bp-shot-stage"
          class="flex-1 min-h-0 overflow-auto overscroll-contain p-3 sm:p-6 flex"
          onClick={(event) => {
            if (event.target === event.currentTarget) panel.closeViewer();
          }}
        >
          <button
            ref={imageRef}
            type="button"
            data-testid="bp-shot-viewer-image"
            aria-label={t(isFull ? 'drawerShotZoomToFit' : 'drawerShotZoomToFull')}
            onClick={() => setZoom(isFull ? 'fit' : 'full')}
            class={`m-auto shrink-0 block p-0 rounded-sm bg-slate-900 ring-1 ring-white/20 shadow-2xl focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-blue-400 focus-visible:ring-offset-4 focus-visible:ring-offset-slate-950 ${
              isFull ? 'cursor-zoom-out' : 'cursor-zoom-in'
            }`}
          >
            <ShotCanvas
              shot={shot}
              mode="full"
              class="max-w-none max-h-none"
              style={canvasStyle}
              onReady={(width, height) => setSize({ width, height })}
              onDecodeError={panel.reportDecodeError}
            />
          </button>
        </div>
      </div>
      {sentinel(removeRef)}
    </>
  );
}
