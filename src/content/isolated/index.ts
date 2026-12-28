// ISOLATED world 入口（→ isolated-world.js，IIFE 單檔）：Dashcam 與手動錄製接線
// 資料流（architecture 第 4 節）：MAIN ══port══> bridge ─┐
//                                        domRecorder ──┴→ EventBuffer ─capture→ pipeline → Drawer
// 手動錄製（T010）：startManual 另開一個 manual buffer，同樣的事件來源同時餵兩邊；
//   每秒把完整快照送 SW（recSync），stopManual 時在這裡打包開抽屜
// 只在頂層 frame 跑；重複注入（安裝時補注入、擴充功能更新）時新的一份會先請舊的一份收攤
import { h } from 'preact';
import { createEventBuffer, type EventBuffer } from '../../core/eventBuffer.ts';
import {
  preparePayload,
  renderPayload,
  type PayloadMeta,
  type PreparedPayload,
} from '../../core/pipeline.ts';
import {
  DEFAULT_UI_STATE,
  getSettings,
  getUiState,
  updateSettings,
  updateUiState,
  type RecBarCorner,
  type UiState,
} from '../../services/storage.ts';
import { createIsolatedBridge } from '../../shared/bridge.ts';
import {
  DEFAULT_SETTINGS,
  LIMITS,
  type BugPackPayload,
  type PromptPreset,
  type TimelineEvent,
  type UserSettings,
} from '../../types/index.ts';
import type {
  GetShortcutsMessage,
  ManualAckResponse,
  ManualDiscardedByPageMessage,
  ManualStopFailReason,
  ManualStoppedByPageMessage,
  OpenOptionsMessage,
  OpenPreviewMessage,
  OpenPreviewResponse,
  PongMessage,
  RecMeta,
  RecSyncMessage,
  RuntimeMessage,
  ShortcutsResponse,
  TabStatusMessage,
} from '../../types/messages.ts';
import { Drawer, isCloseKey, type DrawerProps } from '../ui/Drawer.tsx';
import { installKeyGuard } from '../ui/keyGuard.ts';
import { mountRoot, RECBAR_TAG, type MountedRoot } from '../ui/mountRoot.ts';
import { RecBar } from '../ui/RecBar.tsx';
import { startDomRecorder } from './domRecorder.ts';
import { dispose as disposeShotClient, handleShotUi, takeShot } from './shotClient.ts';

/** 同一個 isolated world 裡前一份腳本留下的收攤函式（網頁看不到 isolated world 的全域） */
const HANDOVER_KEY = Symbol.for('bugpack.isolated');

/** SW 為手動錄製臨時注入前設的旗標（architecture 第 6 節）；讀完就刪，不影響之後的注入 */
const INJECT_MODE_KEY = Symbol.for('bugpack.injectMode');

/** 進行中的手動錄製 */
interface ManualSession {
  buffer: EventBuffer;
  /** SW 給的開始時間（Unix 毫秒） */
  startedAt: number;
  timer: ReturnType<typeof setInterval>;
  /** 上次同步之後有沒有新事件 */
  dirty: boolean;
}

/** 錄製條（T017）的顯示狀態；計時、事件數、確認列、拖曳由 RecBar 自己管 */
interface RecBarState {
  corner: RecBarCorner;
  showTip: boolean;
  packing: boolean;
  packError: boolean;
}

/** packAndOpen 的結果（見該函式說明） */
type PackOutcome = 'opened' | 'superseded' | 'skipped';

/** 抽屜的截圖；圖只留在這裡的記憶體，關抽屜或重新擷取就丟掉 */
type SessionShot = NonNullable<DrawerProps['shot']>;

/** 「在新分頁開啟」的步驟：文字版（E3 備援）或接著複製截圖 */
type OpenTabStep = 'text' | 'image';

/** 某一步的「在新分頁開啟」請求 */
interface OpenTabRequest {
  promise: Promise<boolean>;
  /** 成功後的冷卻期限（Unix 毫秒）；還在等 SW 回覆時是 undefined */
  cooldownUntil?: number;
}

/** 一次擷取的內容：已遮蔽、已截斷的結果固定（快取），備註／Prompt 預設可在抽屜裡改 */
interface CaptureSession {
  /** 每次打包一個新值；改備註、Prompt、移除或復原圖片都不變 */
  packKey: string;
  /** undefined＝設定關閉，抽屜整列不顯示 */
  shot: SessionShot | undefined;
  /** 縮圖列下方的首次提示 */
  showShotTip: boolean;
  /** 跟著這份打包走，所以冷卻與共用請求以「打包＋步驟」為單位，換新打包就重新開始 */
  openTabs: Map<OpenTabStep, OpenTabRequest>;
  /** 打包前的原始事件與 meta：複製失敗備援（T018）送給 SW，由 preview 以同一份設定重新打包 */
  events: TimelineEvent[];
  meta: PayloadMeta;
  /** preparePayload 的結果；改備註或 Prompt 時只重跑 renderPayload，不重新遮蔽或截斷 */
  prepared: PreparedPayload;
  note: string;
  preset: PromptPreset;
  /** 傳給 Drawer 的 payload：參照保持穩定，改備註時不重建（否則使用者打的字會被蓋掉） */
  payload: BugPackPayload;
  markdown: string;
}

(() => {
  // 只在頂層 frame 記錄（iframe 為已知限制）
  if (window.top !== window) return;

  const scope = globalThis as unknown as Record<symbol, unknown>;
  const previousDispose = scope[HANDOVER_KEY];
  if (typeof previousDispose === 'function') {
    try {
      (previousDispose as () => void)();
    } catch {
      // 舊的一份收攤失敗不影響新的一份
    }
  }

  /** 擴充功能被更新或重新載入後，舊腳本的 chrome.runtime.id 會變成 undefined */
  const isContextAlive = (): boolean => {
    try {
      return typeof chrome !== 'undefined' && !!chrome.runtime?.id;
    } catch {
      return false;
    }
  };

  // 手動錄製臨時注入（非 Dashcam 網域）：不跑 Dashcam buffer、不回報 tabStatus、不提供 Dashcam 擷取
  const manualOnly = scope[INJECT_MODE_KEY] === 'manual';
  delete scope[INJECT_MODE_KEY];

  let disposed = false;
  // 臨時注入一定在頁面載入之後：早期的請求抓不到（陷阱 14）
  let lateInjection = manualOnly;
  let manual: ManualSession | null = null;
  let root: MountedRoot | null = null;
  let session: CaptureSession | null = null;
  /** 錄製條：自己的宿主 <bugpack-recbar>，與抽屜的 root 分開掛載 */
  let recBarRoot: MountedRoot | null = null;
  let recBar: RecBarState | null = null;
  /** 手動錄製的實際快捷鍵（向 SW 查詢）；undefined＝還沒取到或查詢失敗 */
  let manualShortcut: string | undefined;

  // ── 抽屜 ──

  const closeDrawer = (): void => {
    session = null;
    if (!root) return;
    root.destroy();
    root = null;
    // 抽屜關了：錄製條回原角落（T031）；錄製條不存在時 renderRecBar 直接 return
    renderRecBar();
  };

  /** 由抽屜填入：檢視層開著就關掉它並回 true */
  const escapeRef: NonNullable<DrawerProps['escapeRef']> = { current: null };

  // 第一件事：鍵盤隔離要比網頁的監聽更早註冊（document_start），抽屜還沒開時 getHost 回傳 null、不攔任何按鍵
  // 只綁抽屜的宿主：錄製條不攔鍵盤、不吃 Esc（T017）
  const removeKeyGuard = installKeyGuard(() => root?.host, {
    onGuardedKey: (event) => {
      // 長按的重複 keydown 不算：第一下剛關掉檢視層，不可接著把抽屜也關掉
      if (!isCloseKey(event) || event.repeat) return;
      // 檢視層開著：這次 Esc 只關檢視層
      if (escapeRef.current?.()) return;
      closeDrawer();
    },
  });

  /** 自己的 UI：事件路徑含 <bugpack-root>（抽屜）或 <bugpack-recbar>（錄製條）宿主 */
  const isOwnUi = (event: Event): boolean => {
    const hosts = [root?.host, recBarRoot?.host].filter(
      (host): host is HTMLElement => host !== undefined,
    );
    if (hosts.length === 0) return false;
    try {
      const path = event.composedPath();
      return hosts.some((host) => path.includes(host));
    } catch {
      return false;
    }
  };

  // ── 事件來源 → buffer ──

  const buffer = manualOnly ? null : createEventBuffer({ mode: 'dashcam' });
  /** 同一筆事件同時餵 Dashcam buffer（若有）與進行中的手動錄製 */
  const pushEvent = (event: TimelineEvent): void => {
    buffer?.push(event);
    if (manual?.buffer.push(event)) manual.dirty = true;
  };
  const recorder = startDomRecorder({ onEvent: pushEvent, isOwnUi });
  const bridge = createIsolatedBridge({
    onEvent: (event) => {
      // MAIN 的 pushState／replaceState 交給 domRecorder：和 popstate／hashchange 共用同一份「上一個網址」
      if (event.type === 'navigation') recorder.recordNavigation('pushState', event.to);
      else pushEvent(event);
    },
  });

  // ── 打包與渲染 ──

  /** 只套備註、Prompt 與截圖說明行（不遮蔽、不截斷） */
  const render = (
    prepared: PreparedPayload,
    note: string,
    preset: PromptPreset,
    shot: SessionShot | undefined,
  ): { payload: BugPackPayload; markdown: string } =>
    renderPayload(prepared, {
      ...(note.trim() !== '' ? { userNote: note } : {}),
      promptPreset: preset,
      ...(shot?.status === 'ok' ? { screenshot: 'capture' } : {}),
    });

  // ── 抽屜的外開連結（T018）：定義在 renderDrawer 之前，renderDrawer 才不會引用到還沒初始化的 const ──

  /** 「在新分頁開啟」成功後多久內再按不重送（連點會存出多份 fallback pack，吃 storage.session 配額） */
  const OPEN_IN_TAB_COOLDOWN_MS = 1000;

  /** 請 SW 存 fallback pack 並開預覽分頁；回傳 SW 是否確認開成功（context 失效、存不進去、開不了都算失敗） */
  const requestOpenPreview = async (message: OpenPreviewMessage): Promise<boolean> => {
    if (!isContextAlive()) return false;
    try {
      const response = (await chrome.runtime.sendMessage(message)) as
        OpenPreviewResponse | undefined;
      return response?.ok === true;
    } catch {
      return false;
    }
  };

  /**
   * 請 SW 在擴充功能分頁開同一份打包：複製失敗的最後備援（T018），或網頁不能寫圖時接著複製截圖（step: 'image'）。
   * 帶原始事件與 meta（不帶已打包的 Markdown），加上目前的備註、Prompt 預設與可用的截圖。
   * 回傳是否開成功（T029：抽屜據此顯示簡短錯誤）；同一步處理中或剛開過（短暫防連點）不重送
   */
  const openInTab = (options?: { step?: 'image' }): Promise<boolean> => {
    if (!session) return Promise.resolve(false);
    const { meta, shot, openTabs } = session;
    const step: OpenTabStep = options?.step ?? 'text';
    const previous = openTabs.get(step);
    if (previous && (previous.cooldownUntil ?? Infinity) > Date.now()) return previous.promise;
    const promise = requestOpenPreview({
      type: 'openPreview',
      events: session.events,
      meta: {
        url: meta.url,
        viewport: meta.viewport,
        userAgent: meta.userAgent,
        lateInjection: meta.lateInjection,
        mode: meta.mode,
        durationSec: meta.durationSec,
        notCaptured: [...meta.notCaptured],
        dropped: { ...meta.dropped },
        note: session.note,
        preset: session.preset,
        ...(step === 'image' ? { copyStep: step } : {}),
      },
      ...(shot?.status === 'ok' && shot.dataUrl
        ? { shot: { dataUrl: shot.dataUrl, kind: shot.kind } }
        : {}),
    }).then((ok) => {
      // 失敗可以馬上重試；成功後短時間內不重送
      if (ok) request.cooldownUntil = Date.now() + OPEN_IN_TAB_COOLDOWN_MS;
      else openTabs.delete(step);
      return ok;
    });
    const request: OpenTabRequest = { promise };
    openTabs.set(step, request);
    return promise;
  };

  /** 請 SW 開設定頁並捲到指定區塊；不等回覆，context 失效時略過 */
  const openOptions = (section: OpenOptionsMessage['section']): void => {
    if (!isContextAlive()) return;
    const message: OpenOptionsMessage = { type: 'openOptions', section };
    try {
      chrome.runtime.sendMessage(message).catch(() => {});
    } catch {
      // context 剛失效
    }
  };

  const renderDrawer = (): void => {
    if (!session) return;
    const firstMount = !root;
    if (!root) root = mountRoot();
    const { shadowRoot } = root.host;
    const hadFocus = !!shadowRoot?.activeElement;
    root.render(
      h(Drawer, {
        state: 'ready',
        packKey: session.packKey,
        payload: session.payload,
        markdown: session.markdown,
        shot: session.shot,
        showShotTip: session.showShotTip,
        escapeRef,
        manualShortcut,
        onClose: closeDrawer,
        onOpenInTab: openInTab,
        onOpenOptions: () => openOptions('redaction'),
        onNoteChange: (note: string) => updateSession({ note }),
        onPresetChange: (preset: PromptPreset) => {
          updateSession({ preset });
          rememberPreset(preset);
        },
        onShotRemove: removeShot,
        onShotRestore: restoreShot,
        onShotDecodeError: failShot,
        onOpenShotSettings: openShotSettings,
      }),
    );
    // 換圖或收起提示時，正有焦點的按鈕可能消失，焦點會掉回宿主頁、Esc 失效：移回抽屜本體
    if (hadFocus && !shadowRoot.activeElement) {
      shadowRoot.querySelector('aside')?.focus({ preventScroll: true });
    }
    // 抽屜剛掛上：錄製條讓位到抽屜左邊（T031）
    if (firstMount) renderRecBar();
  };

  /** 備註、Prompt 預設或截圖狀態變更：只重算全文與 token，payload 物件沿用同一個 */
  const updateSession = (
    change: Partial<Pick<CaptureSession, 'note' | 'preset' | 'shot'>>,
  ): void => {
    if (!session) return;
    Object.assign(session, change);
    // 圖變了，剛開過的分頁內容就不對了：馬上再按要真的重開。
    // 換新的 Map 而不是清空，舊請求遲到的結果才不會動到新請求
    if ('shot' in change) session.openTabs = new Map();
    const rebuilt = render(session.prepared, session.note, session.preset, session.shot);
    session.markdown = rebuilt.markdown;
    session.payload.estimatedTokens = rebuilt.payload.estimatedTokens;
    renderDrawer();
  };

  // ── 抽屜的截圖（architecture 第 21.5 節） ──

  /** 移除：圖留在記憶體供復原，但不再進 Markdown、也不隨「在新分頁開啟」送出 */
  const removeShot = (): void => {
    const shot = session?.shot;
    if (shot?.status === 'ok') updateSession({ shot: { ...shot, status: 'removed' } });
  };

  const restoreShot = (): void => {
    const shot = session?.shot;
    if (shot?.status === 'removed') updateSession({ shot: { ...shot, status: 'ok' } });
  };

  /** 圖解不開：當作沒拍到並丟掉圖；已換成別張圖時忽略 */
  const failShot = (id: string): void => {
    const shot = session?.shot;
    if (shot?.id === id) updateSession({ shot: { id, status: 'failed', kind: shot.kind } });
  };

  /** 這一頁按過「在設定關閉」；等待中的擷取可能早就讀了 ui 狀態，要靠它才知道 */
  let shotTipDismissed = false;

  /** 首次提示的「在設定關閉」：開設定頁，之後不再提示 */
  const openShotSettings = (): void => {
    openOptions('output');
    shotTipDismissed = true;
    persistUi({ shotTipDismissed: true });
    if (!session) return;
    session.showShotTip = false;
    renderDrawer();
  };

  /**
   * 拍目前畫面；永不 reject，拍不到就是 failed，打包照常進行。
   * url 是取事件快照當下的網址：等待期間換了網址就不用這張圖，免得圖和時間軸不是同一個畫面
   */
  const shootPage = async (url: string): Promise<SessionShot> => {
    const shot: SessionShot = { id: `shot-${++shotSeq}`, status: 'failed', kind: 'capture' };
    if (location.href !== url) return shot;
    try {
      const response = await takeShot();
      if (response.status === 'ok' && location.href === url) {
        return { ...shot, status: 'ok', dataUrl: response.dataUrl };
      }
    } catch {
      // 當作沒拍到
    }
    return shot;
  };

  /** 要不要顯示首次提示（共 2 次）；讀不到就不顯示，因為也記不了次數 */
  const loadShotTip = async (): Promise<{ show: boolean; shownCount: number }> => {
    try {
      const ui = await getUiState();
      return {
        show: ui.shotTipShownCount < 2 && !ui.shotTipDismissed,
        shownCount: ui.shotTipShownCount,
      };
    } catch {
      return { show: false, shownCount: 0 };
    }
  };

  /** 抽屜改選的 Prompt 記成下次的預設（F5）；寫入失敗不影響抽屜 */
  const rememberPreset = (preset: PromptPreset): void => {
    if (!isContextAlive()) return;
    try {
      updateSettings({ defaultPromptPreset: preset }).catch(() => {});
    } catch {
      // context 剛失效
    }
  };

  /**
   * 讀設定；讀取失敗用預設值照常開抽屜。
   * 只有截圖例外：預設是開啟，但不知道使用者是不是關掉了，寧可不拍
   */
  const loadSettings = async (): Promise<UserSettings> => {
    try {
      return await getSettings();
    } catch {
      return { ...DEFAULT_SETTINGS, attachScreenshot: false };
    }
  };

  /** 每次擷取 +1：連按兩次時只採用最後一次（讀設定是非同步的） */
  let captureSeq = 0;
  /** 每次打包都要新的圖 id：短時間內重拍會拿到同一張圖，前一次的移除狀態不可沿用 */
  let shotSeq = 0;

  /** 當下的環境資訊：打包與每秒同步共用（url 為呼叫當下的網址） */
  const currentMeta = (): RecMeta => ({
    url: location.href,
    viewport: `${window.innerWidth}x${window.innerHeight}`,
    userAgent: navigator.userAgent,
    lateInjection,
  });

  const capture = async (): Promise<void> => {
    if (!buffer) throw new Error('這個分頁沒有 Dashcam');
    // 先送出合併中的輸入，再清掉超過 60 秒的事件，最後才取快照（在讀設定之前，時間點以按鍵當下為準）
    recorder.flush();
    buffer.prune();
    const snapshot = buffer.snapshot();
    const elapsedMs = Math.min(
      LIMITS.dashcamWindowMs,
      Math.max(0, Date.now() - snapshot.startedAt),
    );
    const drawerAtStart = root;
    await packAndOpen(
      snapshot.events,
      {
        ...currentMeta(),
        mode: 'dashcam',
        durationSec: Math.round(elapsedMs / 1000),
        notCaptured: [],
        dropped: snapshot.dropped,
      },
      // 抽屜開著時再擷取，等待期間使用者關掉了抽屜：這次擷取作廢，抽屜不可又跳回來
      () => drawerAtStart === null || root === drawerAtStart,
    );
  };

  /**
   * 讀設定 → 拍照（設定開啟時）→ 遮蔽、截斷（快取在 session）→ 開抽屜；Dashcam 擷取與手動停止共用。
   * 拍照前不可卸載抽屜或錄製條：沒有宿主時不等畫面更新就拍，舊畫面可能入鏡。
   * 回傳結果：'opened'＝開了抽屜；'superseded'＝被較新的一次擷取取代；'skipped'＝已收攤或 beforeOpen 回 false。
   * 打包本身出錯往外拋。beforeOpen 在開抽屜前一刻呼叫（決定還要不要開；手動停止也用來先收起錄製條）：
   * 遮蔽、截斷、render 全部算完才呼叫，打包出錯時錄製條還在、能顯示錯誤
   */
  const packAndOpen = async (
    events: TimelineEvent[],
    baseMeta: PayloadMeta,
    beforeOpen?: () => boolean,
  ): Promise<PackOutcome> => {
    const seq = ++captureSeq;
    const settings = await loadSettings();
    if (disposed) return 'skipped';
    if (seq !== captureSeq) return 'superseded';

    let shot: SessionShot | undefined;
    let tip = { show: false, shownCount: 0 };
    if (settings.attachScreenshot) {
      [shot, tip] = await Promise.all([shootPage(baseMeta.url), loadShotTip()]);
      if (disposed) return 'skipped';
      if (seq !== captureSeq) return 'superseded';
    }

    const prepared = preparePayload(events, baseMeta, settings);
    // 抽屜開著時再按一次：換成最新的事件，保留已經打的備註與選的預設；新開的抽屜用設定的預設
    const note = session?.note ?? '';
    const preset = session?.preset ?? settings.defaultPromptPreset;
    const built = render(prepared, note, preset, shot);
    if (beforeOpen && !beforeOpen()) return 'skipped';
    // 抽屜開著、提示還在時再擷取：算同一次顯示，不重複計次
    const tipOpen = session?.showShotTip === true;
    const showShotTip = shot?.status === 'ok' && !shotTipDismissed && (tipOpen || tip.show);
    if (showShotTip && !tipOpen) persistUi({ shotTipShownCount: tip.shownCount + 1 });
    session = {
      packKey: `pack-${seq}`,
      shot,
      showShotTip,
      openTabs: new Map(),
      events,
      meta: baseMeta,
      prepared,
      note,
      preset,
      payload: built.payload,
      markdown: built.markdown,
    };
    renderDrawer();
    // 使用者可能剛在 chrome://extensions/shortcuts 改過按鍵：每次擷取都重新查詢，取到新值再重繪
    refreshShortcuts();
    return 'opened';
  };

  /**
   * 向 SW 查詢實際快捷鍵（content script 不能直接呼叫 chrome.commands）。
   * 非同步、失敗一律吞掉：抽屜不等它，取不到就沿用上次的值
   */
  const refreshShortcuts = (): void => {
    if (!isContextAlive()) return;
    const request: GetShortcutsMessage = { type: 'getShortcuts' };
    try {
      chrome.runtime
        .sendMessage(request)
        .then((response: ShortcutsResponse | undefined) => {
          if (disposed || typeof response?.manualRec !== 'string') return;
          if (response.manualRec === manualShortcut) return;
          manualShortcut = response.manualRec;
          renderDrawer();
          // 錄製條停止鈕的 title 也帶快捷鍵（T047）；錄製條不存在時 renderRecBar 直接 return
          renderRecBar();
        })
        .catch(() => {});
    } catch {
      // context 剛失效
    }
  };

  // ── 手動錄製 ──

  /** 把完整快照送給 SW（冪等覆寫 rec:<tabId>）；final＝頁面正要離開的最後一批 */
  const sendRecSync = (final: boolean): void => {
    if (!manual || !isContextAlive()) return;
    const snapshot = manual.buffer.snapshot();
    manual.dirty = false;
    const message: RecSyncMessage = {
      type: 'recSync',
      startedAt: manual.startedAt,
      meta: currentMeta(),
      events: snapshot.events,
      dropped: snapshot.dropped,
      ...(final ? { final: true } : {}),
    };
    try {
      chrome.runtime.sendMessage(message).catch(() => {});
    } catch {
      // context 剛失效
    }
  };

  /** 送給 SW、不等回覆；context 失效時略過 */
  const notifySw = (message: ManualStoppedByPageMessage | ManualDiscardedByPageMessage): void => {
    if (!isContextAlive()) return;
    try {
      chrome.runtime.sendMessage(message).catch(() => {});
    } catch {
      // context 剛失效
    }
  };

  // ── 錄製條（T017） ──

  /** 寫 ui 狀態（角落、首次提示）；失敗不影響錄製 */
  const persistUi = (patch: Partial<UiState>): void => {
    if (!isContextAlive()) return;
    try {
      updateUiState(patch).catch(() => {});
    } catch {
      // context 剛失效
    }
  };

  const unmountRecBar = (): void => {
    recBar = null;
    if (!recBarRoot) return;
    recBarRoot.destroy();
    recBarRoot = null;
  };

  const renderRecBar = (): void => {
    if (!manual || !recBar || disposed) return;
    const current = manual;
    if (!recBarRoot) recBarRoot = mountRoot(RECBAR_TAG);
    recBarRoot.render(
      h(RecBar, {
        startedAt: current.startedAt,
        corner: recBar.corner,
        showTip: recBar.showTip,
        packing: recBar.packing,
        packError: recBar.packError,
        readStatus: () => {
          const snapshot = current.buffer.snapshot();
          return { count: snapshot.events.length, droppedQuota: snapshot.dropped.quota };
        },
        onStop: () => {
          void stopFromBar();
        },
        onDiscard: discardFromBar,
        onDismissTip: () => {
          updateRecBar({ showTip: false });
          persistUi({ recTipDismissed: true });
        },
        onCornerChange: (corner: RecBarCorner) => {
          updateRecBar({ corner });
          persistUi({ recBarCorner: corner });
        },
        drawerOpen: root !== null,
        stopShortcut: manualShortcut,
      }),
    );
  };

  const updateRecBar = (patch: Partial<RecBarState>): void => {
    if (!recBar) return;
    recBar = { ...recBar, ...patch };
    renderRecBar();
  };

  /** 讀 ui 狀態（角落、首次提示）後掛上錄製條；讀不到用預設值 */
  const showRecBar = async (current: ManualSession): Promise<void> => {
    // 使用者可能剛改過快捷鍵：開錄時重新查詢，取到新值會重繪錄製條（T047）
    refreshShortcuts();
    let ui: UiState = { ...DEFAULT_UI_STATE };
    if (isContextAlive()) {
      try {
        ui = await getUiState();
      } catch {
        // 讀取失敗：預設右下角、顯示首次提示
      }
    }
    // 等待期間已停止、放棄或重新開始：不掛
    if (disposed || manual !== current) return;
    const showTip = ui.recTipShownCount < 2 && !ui.recTipDismissed;
    recBar = { corner: ui.recBarCorner, showTip, packing: false, packError: false };
    renderRecBar();
    // 首次提示：每次顯示 +1，顯示滿 2 次後不再出現
    if (showTip) persistUi({ recTipShownCount: ui.recTipShownCount + 1 });
  };

  /** 錄製條的「停止並打包」：走本地停止流程，成功後告訴 SW（刪 rec:、恢復徽章） */
  const stopFromBar = async (): Promise<void> => {
    if ((await stopManual()).ok) notifySw({ type: 'manualStoppedByPage' });
  };

  /** 錄製條的「放棄」：結束錄製、收起錄製條，告訴 SW */
  const discardFromBar = (): void => {
    if (!manual) return;
    endManual();
    notifySw({ type: 'manualDiscardedByPage' });
  };

  // ── 手動錄製的開始／結束 ──

  /** 結束手動錄製（停止或放棄）：停掉同步計時器、丟掉 buffer、收起錄製條 */
  const endManual = (): void => {
    unmountRecBar();
    if (!manual) return;
    clearInterval(manual.timer);
    manual = null;
  };

  const startManual = (startedAt: number): void => {
    // 開始前還在合併中的輸入屬於錄製之前：先送出（只進 Dashcam buffer）
    recorder.flush();
    endManual();
    const current: ManualSession = {
      buffer: createEventBuffer({ mode: 'manual' }),
      startedAt,
      dirty: false,
      // 每秒：有新事件才同步
      timer: setInterval(() => {
        if (manual?.dirty) sendRecSync(false);
      }, LIMITS.manualSyncMs),
    };
    manual = current;
    // 馬上同步一次：讓 SW 存的 meta 換成頁面的實際值
    sendRecSync(false);
    void showRecBar(current);
  };

  /** 進行中的停止：SW 的 stopManual 與錄製條的按鈕同時來時共用同一次打包 */
  let stopping: { session: ManualSession; promise: Promise<ManualAckResponse> } | null = null;

  const stopFailed = (reason: ManualStopFailReason): ManualAckResponse => ({ ok: false, reason });

  /**
   * 停止並打包開抽屜，回傳是否真的開了抽屜（ok）；沒開時帶原因（T029，SW 據此決定要不要把 rec: 轉成待取回打包）：
   * 沒有進行中的錄製（例如頁面重新載入過）→ notRecording；被較新的擷取取代、等待期間被放棄 → superseded；打包失敗 → error。
   * 打包失敗時錄製照常繼續、buffer 不丟（SW 也保留 rec:，兩邊一致），錄製條顯示錯誤，
   * 使用者可以按「停止並打包」重試或按「放棄」脫身，事件不會無聲消失
   */
  const stopManual = (): Promise<ManualAckResponse> => {
    if (!manual) return Promise.resolve(stopFailed('notRecording'));
    if (stopping?.session === manual) return stopping.promise;
    const current = manual;
    const promise = packManual(current).finally(() => {
      if (stopping?.promise === promise) stopping = null;
    });
    stopping = { session: current, promise };
    return promise;
  };

  const packManual = async (current: ManualSession): Promise<ManualAckResponse> => {
    recorder.flush();
    const snapshot = current.buffer.snapshot();
    updateRecBar({ packing: true, packError: false });
    let outcome: PackOutcome | 'error';
    try {
      outcome = await packAndOpen(
        snapshot.events,
        {
          ...currentMeta(),
          mode: 'manual',
          durationSec: Math.max(0, Math.round((Date.now() - current.startedAt) / 1000)),
          notCaptured: [],
          // 300 筆分類配額滿了丟掉的筆數照實帶進輸出
          dropped: snapshot.dropped,
        },
        // 開抽屜前一刻：等待期間被放棄或重新開始就不開；否則先收起錄製條（不與抽屜同時顯示）
        () => {
          if (manual !== current) return false;
          unmountRecBar();
          return true;
        },
      );
    } catch {
      outcome = 'error';
    }
    if (outcome !== 'opened') {
      // 錄製還在（同一輪）才更新錄製條；錄製條已被收起就不重掛。
      // 只有真的打包出錯才顯示錯誤；被較新的擷取取代（例如錄製中按 Dashcam、抽屜已開）
      // 不是失敗：維持錄製、不顯示錯誤，使用者稍後再按「停止並打包」即可
      if (manual === current) {
        updateRecBar({ packing: false, packError: outcome === 'error' });
      }
      // 'skipped'（已收攤、等待中被放棄或重新開始）與 'superseded' 對 SW 都是「這次沒打包，但不是頁面不見了」
      return stopFailed(outcome === 'error' ? 'error' : 'superseded');
    }
    if (manual === current) endManual();
    return { ok: true };
  };

  /**
   * 頁面要離開（跳轉、關閉、進 bfcache）：把最後一批送給 SW，然後結束這一頁的錄製。
   * 之後就算從 bfcache 回到這一頁也不再同步（final 之後的內容由 SW／T011 接手）
   */
  const onPageHide = (): void => {
    if (!manual) return;
    recorder.flush();
    sendRecSync(true);
    endManual();
  };

  // ── runtime 訊息 ──

  const ack = (ok: boolean): ManualAckResponse => ({ ok });

  const onRuntimeMessage = (
    message: RuntimeMessage,
    sender: chrome.runtime.MessageSender,
    sendResponse: (response?: unknown) => void,
  ): boolean | undefined => {
    if (disposed || sender.id !== chrome.runtime.id) return undefined;
    switch (message?.type) {
      case 'capture':
        // 手動錄製臨時注入的實例不提供 Dashcam（非白名單網站）
        if (manualOnly) {
          sendResponse({ ok: false });
          return;
        }
        // 讀設定是非同步：回傳 true 讓 Chrome 保留 sendResponse，抽屜畫出來後才回覆
        capture().then(
          () => sendResponse({ ok: true }),
          () => sendResponse({ ok: false }),
        );
        return true;
      case 'lateInjection':
        lateInjection = true;
        sendResponse({ ok: true });
        return;
      case 'ping': {
        const pong: PongMessage = {
          type: 'pong',
          lateInjection,
          dashcam: !manualOnly,
          // 這份文件有沒有進行中的手動錄製（T029：SW 用來分辨整頁跳轉與 SPA 的 pushState）
          recording: manual !== null,
        };
        // Popup 的 ping（withBuffer）才附上 Dashcam 已保留的秒數；算法與 capture() 的 durationSec 同一把尺
        if (message.withBuffer === true && buffer) {
          const elapsedMs = Date.now() - buffer.snapshot().startedAt;
          pong.bufferedSec = Math.floor(
            Math.min(LIMITS.dashcamWindowMs, Math.max(0, elapsedMs)) / 1000,
          );
        }
        sendResponse(pong);
        return;
      }
      case 'startManual': {
        if (typeof message.startedAt !== 'number') {
          sendResponse(ack(false));
          return;
        }
        startManual(message.startedAt);
        sendResponse(ack(true));
        return;
      }
      case 'stopManual':
        // 打包要讀設定（非同步）：抽屜畫出來後才回覆
        stopManual().then(
          (result) => sendResponse(result),
          () => sendResponse(stopFailed('error')),
        );
        return true;
      case 'discardManual':
        endManual();
        sendResponse(ack(true));
        return;
      case 'shotUi':
        // 隱藏要等畫面更新後才回覆
        handleShotUi(message).then(sendResponse, () => sendResponse({ ok: false }));
        return true;
      default:
        return;
    }
  };

  /** 告訴 SW 這個分頁正在記錄（設綠點）；每分頁徽章在整頁跳轉後會被 Chrome 清掉，所以每次載入都送 */
  const reportStatus = (): void => {
    if (!isContextAlive()) return;
    const status: TabStatusMessage = { type: 'tabStatus', recording: true };
    try {
      chrome.runtime.sendMessage(status).catch(() => {});
    } catch {
      // context 剛失效
    }
  };

  /** 從 bfcache 回來不會重跑腳本，徽章要重新回報 */
  const onPageShow = (event: PageTransitionEvent): void => {
    if (event.persisted) reportStatus();
  };

  // ── 收攤 ──

  const dispose = (): void => {
    if (disposed) return;
    disposed = true;
    clearInterval(sweepTimer);
    endManual();
    window.removeEventListener('pageshow', onPageShow);
    window.removeEventListener('pagehide', onPageHide);
    recorder.stop();
    bridge.dispose();
    removeKeyGuard();
    closeDrawer();
    disposeShotClient();
    try {
      chrome.runtime.onMessage.removeListener(onRuntimeMessage);
    } catch {
      // context 已失效時 chrome.runtime 的方法會丟錯
    }
    if (scope[HANDOVER_KEY] === dispose) delete scope[HANDOVER_KEY];
  };

  // 每 5 秒：清掉超過 60 秒的事件；順便檢查 context，失效就停止所有監聽
  const sweepTimer = setInterval(() => {
    if (!isContextAlive()) {
      dispose();
      return;
    }
    buffer?.prune();
  }, LIMITS.dashcamSweepMs);

  scope[HANDOVER_KEY] = dispose;

  if (!isContextAlive()) {
    dispose();
    return;
  }
  chrome.runtime.onMessage.addListener(onRuntimeMessage);
  window.addEventListener('pagehide', onPageHide);
  // bridge 建立時已送出握手（hello）；MAIN 不回覆確認，所以握手送出即視為開始記錄
  // 手動錄製臨時注入的實例不亮綠點
  if (!manualOnly) {
    window.addEventListener('pageshow', onPageShow);
    reportStatus();
  }
  // 先查一次，第一次開抽屜時提示就有按鍵可顯示
  refreshShortcuts();
})();
