// 兩步複製按鈕的狀態轉換（T078）：全部是純函式，計時器與剪貼簿由 Drawer.tsx 執行
// 唯一標準是 architecture 第 21.6 節的兩張表格；下面的「第 N 列」指轉換表的列號。
// 沒有圖時維持 v1.0：複製不上鎖、不提早清計時器，2 秒後回 text，不會進 image／imageCopied

export type CopyStep = 'text' | 'textCopied' | 'textFailed' | 'image' | 'imageCopied';
export type CopyOpKind = 'text' | 'image' | 'openTab';

/** 由 props 決定的部分 */
export interface CopyContext {
  /** 目前的打包；改變＝換了新打包 */
  packKey: string | undefined;
  /** 可用的圖（status 為 ok 且有 dataUrl）的 id；沒有圖為 null */
  imageId: string | null;
  markdown: string;
}

/** 一次進行中的操作；結果回來時用它判斷是不是舊的 */
export interface CopyOp {
  kind: CopyOpKind;
  packKey: string | undefined;
  round: number;
  /** 開始當下有沒有圖 */
  withImage: boolean;
  /** 開始當下的 Markdown */
  markdown: string;
}

export interface CopyState extends CopyContext {
  step: CopyStep;
  /** 上次成功複製的 Markdown */
  base: string | null;
  /** 寫入中的複製數（有圖時最多 1；沒有圖時照 v1.0 可以重疊） */
  copying: number;
  openingTab: boolean;
  /**
   * 圖片還在寫入（第 17 列）：不論換打包、移除或回到打包中，只有該次寫入結束才清除。
   * 否則這張圖會蓋掉後來複製的文字
   */
  writingImage: boolean;
  imageFailed: boolean;
  openTabFailed: boolean;
  /**
   * 這份打包的圖曾成功寫進剪貼簿，之後還沒有成功複製文字（T086）。
   * 只決定說明列；計時器、圖片失敗、移除、復原、改備註都不改它
   */
  shotCopied: boolean;
  /** 每次回到「打包中」+1 */
  round: number;
  /** 2 秒計時器：timerId 改變或 timerOn 改變時，執行端先清掉舊的，timerOn 才開新的 */
  timerId: number;
  timerOn: boolean;
}

export function initCopyState(context: CopyContext, initialStep?: 'image'): CopyState {
  const atImage = initialStep === 'image' && context.imageId !== null;
  return {
    ...context,
    step: atImage ? 'image' : 'text',
    base: atImage ? context.markdown : null,
    copying: 0,
    openingTab: false,
    writingImage: false,
    imageFailed: false,
    openTabFailed: false,
    shotCopied: false,
    round: 0,
    timerId: 0,
    timerOn: false,
  };
}

/** 回到第一步：清計時器、提示與基準；刻意不含 shotCopied（移除後圖仍在剪貼簿） */
const TO_TEXT = {
  step: 'text',
  base: null,
  imageFailed: false,
  openTabFailed: false,
  timerOn: false,
} as const;
/** 刻意不含 writingImage */
const UNLOCKED = { copying: 0, openingTab: false } as const;
/** 換新打包或回到打包中 */
const NEW_PACK = { ...TO_TEXT, ...UNLOCKED, shotCopied: false } as const;

const startTimer = (state: CopyState) => ({ timerId: state.timerId + 1, timerOn: true });

/** 第 1、2、17 列：開始複製或開分頁；上鎖中回 null（呼叫端要忽略這次點擊） */
export function startCopyOp(
  state: CopyState,
  kind: CopyOpKind,
): { state: CopyState; op: CopyOp } | null {
  if (state.writingImage && kind !== 'openTab') return null;
  const withImage = state.imageId !== null;
  if (withImage ? state.copying > 0 || state.openingTab : kind === 'openTab' && state.openingTab) {
    return null;
  }
  const next = { ...state };
  if (kind === 'openTab') {
    next.openingTab = true;
    next.openTabFailed = false;
  } else {
    next.copying += 1;
    next.writingImage = kind === 'image';
  }
  if (withImage) {
    next.timerOn = false;
    next.imageFailed = false;
    next.openTabFailed = false;
  }
  const { packKey, round, markdown } = state;
  return { state: next, op: { kind, packKey, round, withImage, markdown } };
}

/**
 * 第 3～5、7、8、10～12 列：操作結束。
 * 屬於舊打包的結果一律丟棄：圖片只清除「寫入中」（第 17 列），其他的回傳原本的 state 物件
 */
export function finishCopyOp(current: CopyState, op: CopyOp, ok: boolean): CopyState {
  const state = op.kind === 'image' ? { ...current, writingImage: false } : current;
  if (op.packKey !== state.packKey) return state;
  const sameRound = op.round === state.round;
  // 沒有圖的複製在「打包中」之後才回來，v1.0 照樣套用
  if (!sameRound && (op.kind === 'openTab' || op.withImage)) return state;

  if (op.kind === 'openTab') {
    const next = { ...state, openingTab: false };
    // 有圖時，等待期間已回到第一步就不再提示
    const relevant = !op.withImage || state.step === 'image' || state.step === 'textFailed';
    return !ok && relevant ? { ...next, openTabFailed: true } : next;
  }

  const next = { ...state, copying: sameRound ? state.copying - 1 : state.copying };
  if (op.kind === 'image') {
    if (ok) next.shotCopied = true;
    // 等待期間已回到第一步（例如移除）：步驟不變，但圖已在剪貼簿，上面照樣要記
    if (state.step !== 'image' && state.step !== 'imageCopied') return next;
    return ok
      ? { ...next, step: 'imageCopied', ...startTimer(state) }
      : { ...next, step: 'image', imageFailed: true, timerOn: false };
  }
  if (!ok) return { ...next, step: 'textFailed', base: null, timerOn: false };
  next.shotCopied = false;
  if (state.imageId !== null && op.markdown !== state.markdown) return { ...next, ...TO_TEXT };
  return { ...next, step: 'textCopied', base: op.markdown, ...startTimer(state) };
}

/** 第 6、9 列：2 秒到 */
export function copyTimeout(state: CopyState): CopyState {
  if (state.step !== 'textCopied' && state.step !== 'imageCopied') return state;
  if (state.imageId === null) return { ...state, step: 'text', base: null, timerOn: false };
  return { ...state, step: 'image', timerOn: false };
}

/** 第 13～15 列：props 改變；都沒變就回傳原本的 state 物件 */
export function syncCopyContext(state: CopyState, context: CopyContext): CopyState {
  const packChanged = context.packKey !== state.packKey;
  const imageChanged = context.imageId !== state.imageId;
  if (!packChanged && !imageChanged && context.markdown === state.markdown) return state;
  const next = { ...state, ...context };
  if (packChanged) return { ...next, ...NEW_PACK };
  if (state.step === 'text' || state.step === 'textFailed') return next;
  // 沒有圖時改備註，照 v1.0 顯示滿 2 秒
  const textChanged = context.imageId !== null && context.markdown !== state.base;
  return imageChanged || textChanged ? { ...next, ...TO_TEXT } : next;
}

/** 回到「打包中」（v1.0 的重設時機）：整組重設並解鎖（圖片寫入中除外） */
export function resetForPacking(state: CopyState): CopyState {
  return { ...state, ...NEW_PACK, round: state.round + 1 };
}
