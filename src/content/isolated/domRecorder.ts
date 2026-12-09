// DOM 操作錄製器（ISOLATED world）：Click／Input／Navigation 事件來源，暫不接線（T005 接）
// - 只聽 click、change、input、popstate、hashchange；不聽 mousemove／scroll／resize／mouseover
//   （另聽 focusin＋MutationObserver 監看 type 屬性，只用來標記敏感欄位，不產生事件）
// - 同一元素 1 秒內的輸入合併成一筆；輸入已送出後的 change 不重複記；敏感欄位在產生事件前就換成 [REDACTED_INPUT]
// - isOwnUi(event) 為真（例如 composedPath 含自己的宿主）就忽略
import { isSensitiveField } from '../../core/sensitiveInput.ts';
import { LIMITS } from '../../types/index.ts';
import type { ClickEvent, InputEvent, NavigationEvent, TimelineEvent } from '../../types/index.ts';
import { buildSelector, elementText, isInEditable } from './selector.ts';

export const REDACTED_INPUT = '[REDACTED_INPUT]';
export const EDITED_VALUE = 'edited';
/** 同一元素的輸入合併視窗（毫秒） */
export const INPUT_MERGE_MS = 1_000;

export type NavigationKind = 'pushState' | 'replaceState' | 'popstate' | 'hashchange';

export interface DomRecorderOptions {
  onEvent: (event: TimelineEvent) => void;
  isOwnUi: (event: Event) => boolean;
  now?: () => number;
}

export interface DomRecorder {
  /** 移除所有監聽，並送出尚未送出的合併中輸入 */
  stop(): void;
  /** 立即送出合併中的輸入，但不停止錄製（Dashcam 擷取前由 T005 呼叫，避免漏掉最後 1 秒的輸入） */
  flush(): void;
  /** 記一筆導航（給 T005 接 MAIN world 的 pushState／replaceState 用）；網址沒變不記 */
  recordNavigation(kind: NavigationKind, url: string): void;
}

interface PendingInput {
  event: InputEvent;
  timer: ReturnType<typeof setTimeout>;
  /** 這筆合併中的輸入是否來自 `input` 事件（select／checkbox 等只有 change 的欄位為 false） */
  fromInput: boolean;
}

let idCounter = 0;
function nextId(prefix: string, timestamp: number): string {
  idCounter = (idCounter + 1) % Number.MAX_SAFE_INTEGER;
  return `${prefix}-${timestamp.toString(36)}-${idCounter.toString(36)}`;
}

function clipValue(value: string): string {
  const chars = Array.from(value);
  return chars.length > LIMITS.inputValueChars
    ? chars.slice(0, LIMITS.inputValueChars).join('')
    : value;
}

/** 事件實際目標（穿過 open shadow root）；文字節點改用父元素 */
function targetElement(event: Event): Element | null {
  const first = typeof event.composedPath === 'function' ? event.composedPath()[0] : undefined;
  const node = (first ?? event.target) as Node | null;
  if (!node) return null;
  if (node.nodeType === 1) return node as Element;
  return node.parentElement;
}

type FormField = HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement;

function asFormField(el: Element): FormField | null {
  const tag = el.tagName.toLowerCase();
  return tag === 'input' || tag === 'textarea' || tag === 'select' ? (el as FormField) : null;
}

/**
 * 判斷過敏感的欄位：之後一律遮蔽。
 * 防「顯示密碼」切換：type 從 password 改成 text 後，name 等屬性不敏感也不能改記明文。
 * 放模組層級，recorder 停止再啟動仍記得。
 */
const knownSensitive = new WeakSet<Element>();

function isSensitiveElement(field: FormField): boolean {
  if (knownSensitive.has(field)) return true;
  const sensitive = isSensitiveField({
    type: field.getAttribute('type'),
    name: field.getAttribute('name'),
    id: field.getAttribute('id'),
    autocomplete: field.getAttribute('autocomplete'),
    ariaLabel: field.getAttribute('aria-label'),
    placeholder: field.getAttribute('placeholder'),
  });
  if (sensitive) knownSensitive.add(field);
  return sensitive;
}

/** 目前焦點元素，穿過 open shadow root 往內找 */
function deepActiveElement(): Element | null {
  let active: Element | null = document.activeElement;
  while (active?.shadowRoot?.activeElement) active = active.shadowRoot.activeElement;
  return active;
}

/** 依欄位種類算出要記錄的值；敏感欄位直接回傳 REDACTED，原值不離開這個函式 */
function readFieldValue(field: FormField): string {
  if (isSensitiveElement(field)) return REDACTED_INPUT;
  if (field.tagName.toLowerCase() === 'input') {
    const input = field as HTMLInputElement;
    const type = (input.getAttribute('type') ?? 'text').toLowerCase();
    if (type === 'checkbox' || type === 'radio') return input.checked ? 'checked' : 'unchecked';
    // 檔案路徑可能洩漏本機資訊，只記有沒有選檔
    if (type === 'file') return input.files && input.files.length > 0 ? '[file]' : '';
  }
  return clipValue(field.value);
}

export function startDomRecorder(options: DomRecorderOptions): DomRecorder {
  const { onEvent, isOwnUi } = options;
  const now = options.now ?? (() => Date.now());
  const pending = new Map<Element, PendingInput>();
  /**
   * 布林旗標：元素在集合中 = 「最後一次 input 已送出、之後沒有新的 input」。
   * 只記元素本身，不保存欄位值（避免多存一份明文）。
   * 用途：文字欄位失焦時的 change 不再重複記一筆 Input。
   * 取捨：文字欄位送出後，若網頁用程式改值（element.value = …）再只派發 change、沒有 input，
   * 這筆 change 會被當成重複而忽略（程式改值本來就不是使用者操作；要換成記錄就得保存舊值比對，
   * 會多存一份明文，所以不做）。
   */
  const inputCommitted = new WeakSet<Element>();
  let lastUrl = location.href;
  let stopped = false;

  const flushOne = (el: Element): void => {
    const item = pending.get(el);
    if (!item) return;
    clearTimeout(item.timer);
    pending.delete(el);
    // 只有 input 事件來的才立旗標；只觸發 change 的欄位（select、checkbox…）照常每次記錄
    if (item.fromInput) inputCommitted.add(el);
    else inputCommitted.delete(el);
    onEvent(item.event);
  };

  const flushAll = (): void => {
    for (const el of Array.from(pending.keys())) flushOne(el);
  };

  const onClick = (event: Event): void => {
    if (isOwnUi(event)) return;
    const el = targetElement(event);
    if (!el) return;
    // capture 階段先把 shadow root 加進 type 監看：網頁的「眼睛鈕」處理器在之後才切 type
    watchShadowOf(el);
    // 點進欄位時就先判斷一次：之後切成明文顯示也會被記住為敏感
    const clickedField = asFormField(el);
    if (clickedField) isSensitiveElement(clickedField);
    // 先送出合併中的輸入，維持「先打字、後點擊」的順序
    flushAll();
    const timestamp = now();
    const click: ClickEvent = {
      id: nextId('click', timestamp),
      type: 'click',
      timestamp,
      selector: buildSelector(el),
      text: elementText(el),
    };
    onEvent(click);
  };

  /**
   * 「顯示密碼」防線 (b)：監看 type 屬性，舊值是 password 的欄位一律記成敏感，
   * 不論焦點在哪。document 的 observer 看不到 shadow root 內部，所以遇到 shadow 內的欄位
   * （聚焦或輸入時）再把該 shadow root 加進監看。
   */
  const handleTypeMutations = (records: MutationRecord[]): void => {
    for (const record of records) {
      if (record.attributeName !== 'type') continue;
      if (record.oldValue?.trim().toLowerCase() !== 'password') continue;
      const node = record.target;
      if (node.nodeType === 1) {
        const field = asFormField(node as Element);
        if (field) knownSensitive.add(field);
      }
    }
  };
  const observer =
    typeof MutationObserver === 'function' ? new MutationObserver(handleTypeMutations) : null;
  const observedRoots = new WeakSet<Node>();
  const observeRoot = (root: Node): void => {
    if (!observer || observedRoots.has(root)) return;
    observedRoots.add(root);
    observer.observe(root, {
      attributes: true,
      attributeFilter: ['type'],
      attributeOldValue: true,
      subtree: true,
    });
  };
  /** MutationObserver 回呼是非同步的：讀值前先同步處理還沒送達的紀錄（同一個 task 內切換後馬上輸入） */
  const syncTypeMutations = (): void => {
    if (observer) handleTypeMutations(observer.takeRecords());
  };
  const watchShadowOf = (el: Element): void => {
    const root = el.getRootNode();
    if (root !== document && root.nodeType === 11) observeRoot(root);
  };

  /** 「顯示密碼」防線 (a)：聚焦時就判斷敏感並記住（涵蓋 Tab、autofocus、程式 focus） */
  const markIfSensitive = (el: Element | null): void => {
    if (!el) return;
    watchShadowOf(el);
    const field = asFormField(el);
    if (field) isSensitiveElement(field);
  };
  const onFocusIn = (event: Event): void => {
    if (isOwnUi(event)) return;
    markIfSensitive(targetElement(event));
  };

  const onInput = (event: Event): void => {
    if (isOwnUi(event)) return;
    const target = targetElement(event);
    if (!target) return;
    watchShadowOf(target);
    syncTypeMutations();
    let el: Element;
    let value: string;
    const field = asFormField(target);
    if (field) {
      el = field;
      value = readFieldValue(field);
    } else if (isInEditable(target)) {
      // contenteditable 只記「有編輯」，內容不記
      el = target.closest('[contenteditable]') as Element;
      value = EDITED_VALUE;
    } else {
      return;
    }
    const isInputEvent = event.type === 'input';
    const existing = pending.get(el);
    if (isInputEvent) {
      // 有新輸入：清掉「已送出」旗標
      inputCommitted.delete(el);
    } else if (!existing && inputCommitted.has(el)) {
      // change：沒有合併中的輸入、且最後一次輸入已送出 → 與上一筆重複，不再記
      return;
    }
    const timestamp = now();
    if (existing) {
      clearTimeout(existing.timer);
      existing.event.value = value;
      existing.event.timestamp = timestamp;
      existing.fromInput ||= isInputEvent;
      existing.timer = setTimeout(() => flushOne(el), INPUT_MERGE_MS);
      return;
    }
    const input: InputEvent = {
      id: nextId('input', timestamp),
      type: 'input',
      timestamp,
      selector: buildSelector(el),
      value,
    };
    pending.set(el, {
      event: input,
      timer: setTimeout(() => flushOne(el), INPUT_MERGE_MS),
      fromInput: isInputEvent,
    });
  };

  const recordNavigation = (_kind: NavigationKind, url: string): void => {
    if (stopped) return;
    let to = url;
    try {
      to = new URL(url, lastUrl).href;
    } catch {
      // 解析不了就照原字串記
    }
    if (to === lastUrl) return;
    flushAll();
    const timestamp = now();
    const nav: NavigationEvent = {
      id: nextId('nav', timestamp),
      type: 'navigation',
      timestamp,
      from: lastUrl,
      to,
    };
    lastUrl = to;
    onEvent(nav);
  };

  const onPopState = (): void => recordNavigation('popstate', location.href);
  const onHashChange = (): void => recordNavigation('hashchange', location.href);

  // capture 階段監聽，網頁 stopPropagation 也攔不掉
  const listenOptions: AddEventListenerOptions = { capture: true, passive: true };
  window.addEventListener('click', onClick, listenOptions);
  window.addEventListener('input', onInput, listenOptions);
  window.addEventListener('change', onInput, listenOptions);
  window.addEventListener('popstate', onPopState, listenOptions);
  window.addEventListener('hashchange', onHashChange, listenOptions);
  window.addEventListener('focusin', onFocusIn, listenOptions);
  observeRoot(document);
  // autofocus 或啟動前就已聚焦的欄位不會再觸發 focusin，啟動時補判斷一次
  markIfSensitive(deepActiveElement());

  return {
    stop() {
      if (stopped) return;
      window.removeEventListener('click', onClick, listenOptions);
      window.removeEventListener('input', onInput, listenOptions);
      window.removeEventListener('change', onInput, listenOptions);
      window.removeEventListener('popstate', onPopState, listenOptions);
      window.removeEventListener('hashchange', onHashChange, listenOptions);
      window.removeEventListener('focusin', onFocusIn, listenOptions);
      // disconnect 會丟掉還沒送達的紀錄，先同步處理，WeakSet 才不會漏記
      syncTypeMutations();
      observer?.disconnect();
      // 先標記停止再送出：onEvent 回呼裡若再呼叫 stop／recordNavigation 不會重入
      stopped = true;
      flushAll();
    },
    flush() {
      flushAll();
    },
    recordNavigation,
  };
}
