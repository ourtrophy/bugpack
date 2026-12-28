// 預覽分頁（S5，T011）：取回整頁跳轉前的待取回打包，在擴充功能自己的分頁打包、預覽、複製
// - 讀 storage.session 的 pending:<packId>（?pack=<id>），以 getSettings()＋pipeline 打包（mode: 'manual'），渲染 Drawer variant="page"
// - 讀取後不刪：重新整理仍可看；按「丟掉這次打包」（就地二段確認）才刪——請 SW 刪（discardPack），等它回覆才切到空狀態
// - 不 import SW 目錄底下任何模組（T029）：SW 的程式不該被打進這一頁
// - 美術依據：docs/reviews/R008-T011美術指示-Gemini.md、R014-T029美術指示-Gemini.md（技術長裁決見任務單）
import { render } from 'preact';
import { useEffect, useRef, useState } from 'preact/hooks';
import './preview.css';
import { preparePayload, renderPayload, type PreparedPayload } from '../core/pipeline.ts';
import { Drawer, isCloseKey, type DrawerProps } from '../content/ui/Drawer.tsx';
import {
  getPending,
  getSettings,
  getShot,
  removePending,
  setShot,
  updateSettings,
  type PendingPack,
  type ShotRecord,
} from '../services/storage.ts';
import { t } from '../shared/i18n.ts';
import { isExpired } from '../shared/pendingTtl.ts';
import { DEFAULT_SETTINGS, type BugPackPayload, type PromptPreset } from '../types/index.ts';
import type { DiscardPackMessage, DiscardPackResponse } from '../types/messages.ts';

/** 網址參數 ?pack=<packId>；沒有或空白回 null */
export function readPackParam(search: string): string | null {
  const value = new URLSearchParams(search).get('pack')?.trim();
  return value ? value : null;
}

function hostOf(url: string): string {
  try {
    return new URL(url).host;
  } catch {
    return '';
  }
}

/** 取不到語系鍵（不在擴充功能環境）時回 null */
function previewHtmlLang(): string | null {
  const lang = t('previewHtmlLang');
  return lang && lang !== 'previewHtmlLang' ? lang : null;
}

/** 關閉這個分頁：先用 chrome.tabs（擴充功能頁一定關得掉），失敗再退回 window.close() */
function closeTab(): void {
  try {
    void chrome.tabs
      .getCurrent()
      .then((tab) => (tab?.id !== undefined ? chrome.tabs.remove(tab.id) : window.close()))
      .catch(() => window.close());
  } catch {
    window.close();
  }
}

/** 打包秒數：錄製開始到跳轉（收到最後一批）之間 */
function durationOf(pack: PendingPack): number {
  return Math.max(0, Math.round((pack.meta.endedAt - pack.meta.startedAt) / 1000));
}

interface Session {
  pack: PendingPack;
  prepared: PreparedPayload;
  note: string;
  preset: PromptPreset;
  /** 截圖；移除後圖仍留在這裡供復原（storage 裡的已刪）。undefined＝整列不顯示 */
  shot: ShotRecord | undefined;
  /** 傳給 Drawer 的 payload：參照保持穩定，改備註時不重建（否則使用者打的字會被蓋掉） */
  payload: BugPackPayload;
  markdown: string;
}

/** 空狀態的原因：expired＝直接開網址遇到不存在或過期的打包；discarded＝使用者剛按了「確定丟掉」 */
export type EmptyReason = 'expired' | 'discarded';

type ViewState =
  | { kind: 'loading' }
  | { kind: 'empty'; reason: EmptyReason }
  | { kind: 'ready'; session: Session };

/** 請 SW 丟掉這筆打包（只帶 packId）；回傳 SW 是否確認刪除 */
export async function requestDiscard(packId: string): Promise<boolean> {
  const message: DiscardPackMessage = { type: 'discardPack', packId };
  try {
    const response = (await chrome.runtime.sendMessage(message)) as DiscardPackResponse | undefined;
    return response?.ok === true;
  } catch {
    return false;
  }
}

function build(
  prepared: PreparedPayload,
  note: string,
  preset: PromptPreset,
  shot: ShotRecord | undefined,
) {
  return renderPayload(prepared, {
    ...(note.trim() !== '' ? { userNote: note } : {}),
    promptPreset: preset,
    ...(shot?.status === 'ok' ? { screenshot: shot.kind } : {}),
  });
}

/** 讀截圖；移除過的圖已經刪掉、不能復原，所以整列不顯示 */
async function loadShot(packId: string): Promise<ShotRecord | undefined> {
  const shot = await getShot(packId).catch(() => undefined);
  return shot?.status === 'removed' ? undefined : shot;
}

/** 讀 pending 與截圖並打包；不存在、格式壞掉或過期回 null（過期的順便清掉） */
export async function loadPack(packId: string | null): Promise<Session | null> {
  if (!packId) return null;
  const pack = await getPending(packId).catch(() => undefined);
  if (!pack) return null;
  if (isExpired(pack)) {
    await removePending(packId).catch(() => {});
    return null;
  }
  const [settings, shot] = await Promise.all([
    getSettings().catch(() => DEFAULT_SETTINGS),
    loadShot(packId),
  ]);
  const prepared = preparePayload(
    pack.events,
    {
      url: pack.meta.url,
      viewport: pack.meta.viewport,
      userAgent: pack.meta.userAgent,
      // navigation 一定是手動錄製；fallback（T018）帶抽屜當時的模式與未擷取項目，輸出才會和抽屜一致
      mode: pack.meta.mode ?? 'manual',
      durationSec: durationOf(pack),
      lateInjection: pack.meta.lateInjection,
      notCaptured: pack.meta.notCaptured ?? [],
      dropped: pack.meta.dropped,
    },
    settings,
  );
  const note = pack.meta.note ?? '';
  const preset = pack.meta.preset ?? settings.defaultPromptPreset;
  const built = build(prepared, note, preset, shot);
  return { pack, prepared, note, preset, shot, payload: built.payload, markdown: built.markdown };
}

// ---------- 圖示（自繪 16×16 線條，stroke 1.5、currentColor） ----------

function IconInfo() {
  return (
    <svg
      width="16"
      height="16"
      viewBox="0 0 16 16"
      fill="none"
      stroke="currentColor"
      stroke-width="1.5"
      stroke-linecap="round"
      stroke-linejoin="round"
      aria-hidden="true"
      class="shrink-0 mt-[1px] text-blue-700"
    >
      <circle cx="8" cy="8" r="6" />
      <path d="M8 7.2v3.6M8 5.2h.01" />
    </svg>
  );
}

function IconAlert() {
  return (
    <svg
      width="16"
      height="16"
      viewBox="0 0 16 16"
      fill="none"
      stroke="currentColor"
      stroke-width="1.5"
      stroke-linecap="round"
      stroke-linejoin="round"
      aria-hidden="true"
      class="shrink-0 mt-[1px] text-red-700"
    >
      <path d="M8 2.5L1.8 13.5h12.4L8 2.5z" />
      <path d="M8 6.5v3.5M8 11.8h.01" />
    </svg>
  );
}

/** 20×20 勾號（與抽屜 IconCheck 同一條幾何路徑、stroke 1.75）：已丟掉空狀態用 */
function IconCheck() {
  return (
    <svg
      width="20"
      height="20"
      viewBox="0 0 16 16"
      fill="none"
      stroke="currentColor"
      stroke-width="1.75"
      stroke-linecap="round"
      stroke-linejoin="round"
      aria-hidden="true"
    >
      <path d="M3.5 8.5l3 3 6-6.5" />
    </svg>
  );
}

function IconDocument() {
  return (
    <svg
      width="20"
      height="20"
      viewBox="0 0 16 16"
      fill="none"
      stroke="currentColor"
      stroke-width="1.5"
      stroke-linecap="round"
      stroke-linejoin="round"
      aria-hidden="true"
    >
      <path d="M4 2.5h5.2L12.5 5.8V13.5H4a1 1 0 0 1-1-1v-9a1 1 0 0 1 1-1Z" />
      <path d="M9 2.5V6h3.5" />
      <path d="M5.5 9.5h5" />
    </svg>
  );
}

// ---------- 樣式（R008 第 2 節；R014 第 1.2 節） ----------

const FOCUS_RING_SM =
  'focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-blue-600 focus-visible:ring-offset-1';
/**
 * 「丟掉這次打包」：中性灰無框文字按鈕，hover／active 才顯紅（R010 #7：不和「關閉分頁」搶眼）。
 * 橫幅底是 blue-50：文字一定用 slate-600（6.84:1），焦點環的間隔色也跟著橫幅底
 */
const DISCARD_BUTTON = `shrink-0 inline-flex items-center justify-center h-7 px-2 rounded bg-transparent text-slate-600 text-[13px] leading-[18px] font-medium whitespace-nowrap transition-colors duration-150 hover:bg-red-100/70 hover:text-red-700 active:bg-red-100 active:text-red-800 ${FOCUS_RING_SM} focus-visible:ring-offset-blue-50`;
// 確認態的兩顆：橫幅底轉成 red-50，焦點環的間隔色跟著換（不冒白邊）
const CONFIRM_BUTTON = `inline-flex items-center justify-center h-7 px-2.5 rounded bg-red-600 text-white text-[13px] leading-[18px] font-semibold whitespace-nowrap hover:bg-red-700 active:bg-red-800 ${FOCUS_RING_SM} focus-visible:ring-offset-red-50`;
const CANCEL_BUTTON = `inline-flex items-center justify-center h-7 px-2.5 rounded border border-slate-300 bg-white text-slate-800 text-[13px] leading-[18px] font-medium whitespace-nowrap hover:bg-slate-100 hover:text-slate-900 active:bg-slate-200 ${FOCUS_RING_SM} focus-visible:ring-offset-red-50`;
const BANNER_BASE =
  'flex-none w-full max-w-[720px] mx-auto px-3.5 py-2.5 sm:rounded-lg border-b sm:border flex flex-wrap items-center justify-between gap-x-3 gap-y-2';

// ---------- 元件 ----------

/**
 * 跳轉提示橫幅＋「丟掉這次打包」就地二段確認（Esc 只取消確認，不冒泡）。
 * 橫幅只說明「錄製已結束、跳轉前的內容都在下面」，不寫秒數（秒數由下方標題列顯示，T029）
 * 丟掉失敗（T032）：確認態且 error 時在按鈕區塊後顯示一行錯誤（role="alert"）；按取消或 Esc 離開確認態時呼叫 onDismissError
 * 進入確認態時呼叫 onEnterConfirm（T035，上層清掉舊錯誤的第二道防線）
 * escapeRef 由 Drawer 填入：截圖檢視層開著時，Esc 先關檢視層，不取消確認
 */
export function NavigationBanner({
  onDiscard,
  error = false,
  onDismissError,
  onEnterConfirm,
  escapeRef,
}: {
  onDiscard: () => void;
  error?: boolean;
  onDismissError?: () => void;
  /** 進入確認態時呼叫（T035）：上層據此清掉舊錯誤，避免帶出上一次的失敗 */
  onEnterConfirm?: () => void;
  escapeRef?: DrawerProps['escapeRef'];
}) {
  const [confirming, setConfirming] = useState(false);
  /** Esc 監聽只在掛載時裝一次，透過 ref 取最新的 onDismissError */
  const dismissErrorRef = useRef(onDismissError);
  dismissErrorRef.current = onDismissError;
  const discardRef = useRef<HTMLButtonElement>(null);
  const cancelRef = useRef<HTMLButtonElement>(null);
  /** 退出確認態後焦點要回到「丟掉這次打包」 */
  const restoreFocus = useRef(false);

  useEffect(() => {
    if (confirming) {
      // 焦點落在「取消」而不是「確定丟掉」：連按 Enter 不會誤刪
      cancelRef.current?.focus();
    } else if (restoreFocus.current) {
      restoreFocus.current = false;
      discardRef.current?.focus();
    }
  }, [confirming]);

  const cancel = () => {
    restoreFocus.current = true;
    setConfirming(false);
    dismissErrorRef.current?.();
  };

  // 確認態按 Esc：只取消確認（焦點不一定在橫幅內，所以掛在 document；capture 階段攔下不再往下傳）。
  // 監聽在掛載時就裝好、以 ref 判斷是否在確認態：不依賴每次切換後 effect 的執行時機（背景分頁的 effect 會延後）
  const confirmingRef = useRef(false);
  confirmingRef.current = confirming;
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      // 長按的重複 keydown 不算：第一下剛關掉檢視層，不可接著取消確認
      if (!isCloseKey(event) || event.repeat) return;
      const closedViewer = escapeRef?.current?.() === true;
      if (!closedViewer && !confirmingRef.current) return;
      event.preventDefault();
      event.stopPropagation();
      if (closedViewer) return;
      confirmingRef.current = false;
      restoreFocus.current = true;
      setConfirming(false);
      dismissErrorRef.current?.();
    };
    document.addEventListener('keydown', onKey, true);
    return () => document.removeEventListener('keydown', onKey, true);
  }, [escapeRef]);

  return (
    <div
      role="status"
      data-testid="preview-banner"
      data-confirming={confirming ? 'true' : undefined}
      class={`${BANNER_BASE} ${
        confirming
          ? 'border-red-200 bg-red-50 text-red-900'
          : 'border-blue-200 bg-blue-50 text-blue-900'
      }`}
    >
      <div class="flex items-start gap-2 min-w-0 flex-1 text-[13px] leading-[18px]">
        {confirming ? <IconAlert /> : <IconInfo />}
        <span data-testid="preview-banner-text">
          {confirming ? t('previewDiscardConfirmText') : t('previewNavBanner')}
        </span>
      </div>
      {confirming ? (
        <div class="flex items-center gap-2 shrink-0">
          <button
            type="button"
            data-testid="preview-discard-confirm"
            class={CONFIRM_BUTTON}
            onClick={onDiscard}
          >
            {t('previewDiscardConfirm')}
          </button>
          <button
            ref={cancelRef}
            type="button"
            data-testid="preview-discard-cancel"
            class={CANCEL_BUTTON}
            onClick={cancel}
          >
            {t('previewDiscardCancel')}
          </button>
        </div>
      ) : (
        <button
          ref={discardRef}
          type="button"
          data-testid="preview-discard"
          class={DISCARD_BUTTON}
          onClick={() => {
            onEnterConfirm?.();
            setConfirming(true);
          }}
        >
          {t('previewDiscard')}
        </button>
      )}
      {/* 丟掉失敗（R017）：獨佔一列、pl-6 對齊上方圖示後的文字；不加第二顆圖示、不做動畫 */}
      {confirming && error && (
        <p
          role="alert"
          data-testid="preview-discard-error"
          class="basis-full min-w-0 pl-6 text-[13px] leading-[18px] font-medium text-red-700 break-words"
        >
          {t('previewDiscardFailed')}
        </p>
      )}
    </div>
  );
}

export function EmptyState({ reason = 'expired' }: { reason?: EmptyReason }) {
  const discarded = reason === 'discarded';
  return (
    <main class="mx-auto w-full max-w-[768px] min-h-screen px-4 sm:px-6 pt-12 sm:pt-20 pb-12 flex flex-col items-center">
      <section
        role="status"
        data-testid="preview-empty"
        data-reason={reason}
        class="w-full max-w-[460px] rounded-lg border border-slate-200 bg-white px-6 py-8 text-center"
      >
        {/* 兩種都用中性灰：不是錯誤（不用紅）、也不和遮蔽的綠混淆 */}
        <div
          class={`mx-auto mb-4 w-10 h-10 rounded-full bg-slate-100 border border-slate-200 flex items-center justify-center ${
            discarded ? 'text-slate-600' : 'text-slate-500'
          }`}
        >
          {discarded ? <IconCheck /> : <IconDocument />}
        </div>
        <h1
          data-testid="preview-empty-title"
          class="text-[16px] leading-[24px] font-semibold text-slate-900"
        >
          {discarded ? t('previewDiscardedTitle') : t('previewEmptyTitle')}
        </h1>
        <p class="mt-2 text-[13px] leading-[20px] text-slate-600">{t('previewEmptyBody')}</p>
        <p
          data-testid="preview-empty-next"
          class="mt-2 text-[13px] leading-[20px] font-medium text-slate-700"
        >
          {t('previewEmptyNext')}
        </p>
        <button
          type="button"
          data-testid="preview-empty-close"
          onClick={closeTab}
          class="mt-6 inline-flex items-center justify-center gap-1.5 h-9 px-4 rounded-md border border-slate-300 bg-white text-slate-800 text-[13px] leading-[18px] font-medium hover:bg-slate-100 hover:text-slate-900 active:bg-slate-200 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-blue-600 focus-visible:ring-offset-2"
        >
          {t('previewCloseTab')}
        </button>
      </section>
    </main>
  );
}

/** 依狀態設定分頁標題 */
function updateTitle(view: ViewState): void {
  if (view.kind === 'loading') return;
  if (view.kind === 'empty') {
    document.title =
      view.reason === 'discarded' ? t('previewDocTitleDiscarded') : t('previewDocTitleExpired');
    return;
  }
  const host = hostOf(view.session.pack.meta.url);
  document.title = host ? t('previewDocTitle', host) : t('previewDocTitleNoHost');
}

export function PreviewApp({ packId }: { packId: string | null }) {
  const [view, setView] = useState<ViewState>({ kind: 'loading' });
  /** 改備註／Prompt 時重繪用（session 物件就地更新，payload 參照不變） */
  const [, setTick] = useState(0);

  useEffect(() => {
    let cancelled = false;
    void loadPack(packId)
      .catch(() => null)
      .then((session) => {
        if (cancelled) return;
        setView(session ? { kind: 'ready', session } : { kind: 'empty', reason: 'expired' });
      });
    return () => {
      cancelled = true;
    };
  }, [packId]);

  useEffect(() => updateTitle(view), [view]);

  /** 丟掉的請求送出後、SW 還沒回覆：再按不重送 */
  const discarding = useRef(false);
  /** 上一次「確定丟掉」沒成功（T032）：橫幅確認態顯示錯誤提示 */
  const [discardError, setDiscardError] = useState(false);
  /** 丟掉請求的序號（T035）：離開確認態時 +1，讓遲到的失敗回覆認得出自己已過期 */
  const discardSeqRef = useRef(0);
  /**
   * 進行中請求的「認領序號」（T038）：送出時設為目前序號；請求進行中再按「確定」就更新成目前序號。
   * 失敗回覆只在認領序號仍等於目前序號時顯示錯誤
   */
  const discardOwnerSeqRef = useRef(0);
  /** 由 Drawer 填入：檢視層開著就關掉它並回 true */
  const escapeRef = useRef<(() => boolean) | null>(null);

  if (view.kind === 'loading') return null;
  if (view.kind === 'empty') return <EmptyState reason={view.reason} />;

  const { session } = view;
  const { packId: sessionPackId } = session.pack;
  /** 備註、Prompt 預設或截圖狀態變更：只重算全文與 token，payload 物件沿用同一個 */
  const update = (change: Partial<Pick<Session, 'note' | 'preset' | 'shot'>>) => {
    Object.assign(session, change);
    const rebuilt = build(session.prepared, session.note, session.preset, session.shot);
    session.markdown = rebuilt.markdown;
    session.payload.estimatedTokens = rebuilt.payload.estimatedTokens;
    setTick((n) => n + 1);
  };

  // 截圖：畫面只看記憶體裡的 session.shot。寫回 storage 不等結果（setShot 永不 reject），
  // 它只決定重新整理後看到什麼
  /** 移除：馬上刪掉 storage 裡的圖；記憶體留著供復原 */
  const removeShot = () => {
    if (session.shot?.status !== 'ok') return;
    const shot: ShotRecord = { ...session.shot, status: 'removed' };
    update({ shot });
    // 不是 ok 的紀錄，setShot 不會寫入 dataUrl
    void setShot(shot);
  };
  const restoreShot = () => {
    if (session.shot?.status !== 'removed') return;
    const shot: ShotRecord = { ...session.shot, status: 'ok' };
    update({ shot });
    void setShot(shot);
  };
  /** 圖解不開：當作沒拍到，壞圖從記憶體與 storage 都丟掉 */
  const failShot = (id: string) => {
    if (!session.shot || id !== sessionPackId) return;
    const { packId: shotPackId, createdAt, kind } = session.shot;
    const shot: ShotRecord = { packId: shotPackId, createdAt, kind, status: 'failed' };
    update({ shot });
    void setShot(shot);
  };

  /**
   * 「確定丟掉」：SW 確認刪除後才切到空狀態；沒刪成（SW 回失敗或沒回應）就留在確認態並顯示錯誤，可以再按一次。
   * 不設 disabled（會掉焦點），靠 discarding ref 防連點；送出時先清掉上一次的錯誤。
   * 請求進行中再按「確定」（例如送出→取消→再進確認態→確定，T038）：不重送，改為「認領」進行中的請求——
   * 把認領序號更新成目前序號，讓它的失敗回覆仍會顯示錯誤
   */
  const discard = async () => {
    if (discarding.current) {
      discardOwnerSeqRef.current = discardSeqRef.current;
      return;
    }
    discarding.current = true;
    setDiscardError(false);
    discardOwnerSeqRef.current = discardSeqRef.current;
    try {
      if (await requestDiscard(session.pack.packId)) {
        // 就算使用者已取消確認，SW 端打包確實已刪：畫面照實切到空狀態
        setView({ kind: 'empty', reason: 'discarded' });
      } else if (discardOwnerSeqRef.current === discardSeqRef.current) {
        setDiscardError(true);
      }
      // 認領序號已過期（送出後按了取消／Esc，之後也沒再按「確定」認領）的失敗：忽略，不留下遲到的錯誤（T035、T038）
    } finally {
      discarding.current = false;
    }
  };

  /** 按取消或 Esc 離開確認態：序號 +1，讓進行中請求的認領失效（之後再按「確定」可重新認領，T038），並清掉錯誤 */
  const dismissConfirm = () => {
    discardSeqRef.current += 1;
    setDiscardError(false);
  };

  return (
    <main class="mx-auto w-full max-w-[768px] h-screen min-h-[480px] px-0 sm:px-6 py-0 sm:py-6 flex flex-col gap-0 sm:gap-3">
      {session.pack.kind === 'navigation' && (
        <NavigationBanner
          onDiscard={() => void discard()}
          error={discardError}
          onDismissError={dismissConfirm}
          onEnterConfirm={() => setDiscardError(false)}
          escapeRef={escapeRef}
        />
      )}
      <Drawer
        variant="page"
        state="ready"
        packKey={sessionPackId}
        payload={session.payload}
        markdown={session.markdown}
        shot={
          session.shot && {
            id: sessionPackId,
            status: session.shot.status,
            kind: session.shot.kind,
            dataUrl: session.shot.dataUrl,
          }
        }
        initialCopyStep={session.pack.meta.copyStep}
        escapeRef={escapeRef}
        onShotRemove={removeShot}
        onShotRestore={restoreShot}
        onShotDecodeError={failShot}
        onClose={closeTab}
        onNoteChange={(note) => update({ note })}
        onPresetChange={(preset) => {
          update({ preset });
          // 改選的 Prompt 記成下次的預設（F5），與抽屜一致；寫入失敗不影響預覽
          updateSettings({ defaultPromptPreset: preset }).catch(() => {});
        }}
      />
    </main>
  );
}

const app = document.getElementById('app');
if (app) {
  // 取不到時維持 index.html 的 lang
  const lang = previewHtmlLang();
  if (lang) document.documentElement.lang = lang;
  render(<PreviewApp packId={readPackParam(location.search)} />, app);
}
