// 兩步按鈕的狀態轉換（T078）：逐列對照 architecture 第 21.6 節的轉換表
import { describe, expect, it } from 'vitest';
import {
  copyTimeout,
  finishCopyOp,
  initCopyState,
  resetForPacking,
  startCopyOp,
  syncCopyContext,
  type CopyContext,
  type CopyOpKind,
  type CopyState,
  type CopyStep,
} from '../src/content/ui/copyStep.ts';

const WITH_IMAGE: CopyContext = { packKey: 'p1', imageId: 'a', markdown: 'M' };
const NO_IMAGE: CopyContext = { packKey: 'p1', imageId: null, markdown: 'M' };
const ALL_STEPS: CopyStep[] = ['text', 'textCopied', 'textFailed', 'image', 'imageCopied'];
const AFTER_COPY: CopyStep[] = ['textCopied', 'image', 'imageCopied'];
const KINDS: CopyOpKind[] = ['text', 'image', 'openTab'];

/** 指定步驟的狀態；基準照規則：只有複製成功過的步驟才有 */
function at(step: CopyStep, overrides: Partial<CopyState> = {}): CopyState {
  return {
    ...initCopyState(WITH_IMAGE),
    step,
    base: AFTER_COPY.includes(step) ? 'M' : null,
    ...overrides,
  };
}

function begin(state: CopyState, kind: CopyOpKind) {
  const started = startCopyOp(state, kind);
  if (!started) throw new Error('應該可以開始');
  return started;
}

const locked = (state: CopyState) => state.copying > 0 || state.openingTab;

describe('初始狀態', () => {
  it('預設 text；initialCopyStep 為 image 且有圖 → image，基準＝當下的 Markdown；沒有圖 → 忽略', () => {
    expect(initCopyState(WITH_IMAGE)).toMatchObject({ step: 'text', base: null });
    expect(initCopyState(WITH_IMAGE, 'image')).toMatchObject({ step: 'image', base: 'M' });
    expect(initCopyState(NO_IMAGE, 'image')).toMatchObject({ step: 'text', base: null });
  });
});

describe('有圖時的轉換表', () => {
  it('第 1 列：開始任何操作 → 步驟不變、清計時器與兩種失敗提示、上鎖', () => {
    for (const step of ALL_STEPS) {
      for (const kind of KINDS) {
        const before = at(step, { timerOn: true, imageFailed: true, openTabFailed: true });
        const { state } = begin(before, kind);
        expect(state).toMatchObject({
          step,
          timerOn: false,
          imageFailed: false,
          openTabFailed: false,
        });
        expect(locked(state)).toBe(true);
      }
    }
  });

  it('第 2 列：上鎖中再開始任何操作都被忽略', () => {
    for (const step of ALL_STEPS) {
      for (const first of KINDS) {
        const { state } = begin(at(step), first);
        for (const second of KINDS) expect(startCopyOp(state, second)).toBeNull();
      }
    }
  });

  it('第 3 列：文字成功且內容沒變 → textCopied、設基準、開計時器、解鎖', () => {
    for (const step of ALL_STEPS) {
      const { state, op } = begin(at(step, { base: null }), 'text');
      const next = finishCopyOp(state, op, true);
      expect(next).toMatchObject({ step: 'textCopied', base: 'M', timerOn: true });
      expect(next.timerId).not.toBe(state.timerId);
      expect(locked(next)).toBe(false);
    }
  });

  it('第 4 列：文字成功但期間 Markdown 已變 → text、不開計時器、解鎖', () => {
    for (const step of ALL_STEPS) {
      const { state, op } = begin(at(step), 'text');
      const next = finishCopyOp(
        syncCopyContext(state, { ...WITH_IMAGE, markdown: 'M2' }),
        op,
        true,
      );
      expect(next).toMatchObject({ step: 'text', base: null, timerOn: false });
      expect(locked(next)).toBe(false);
    }
  });

  it('第 5 列：文字失敗 → textFailed、解鎖', () => {
    for (const step of ALL_STEPS) {
      const { state, op } = begin(at(step), 'text');
      const next = finishCopyOp(state, op, false);
      expect(next).toMatchObject({ step: 'textFailed', timerOn: false });
      expect(locked(next)).toBe(false);
    }
  });

  it('第 6 列：textCopied 2 秒到 → image，基準保留', () => {
    expect(copyTimeout(at('textCopied', { timerOn: true }))).toMatchObject({
      step: 'image',
      base: 'M',
      timerOn: false,
    });
  });

  it('第 7 列：圖片成功 → imageCopied、開計時器、解鎖', () => {
    for (const step of ['image', 'imageCopied'] as const) {
      const { state, op } = begin(at(step), 'image');
      const next = finishCopyOp(state, op, true);
      expect(next).toMatchObject({ step: 'imageCopied', base: 'M', timerOn: true });
      expect(next.timerId).not.toBe(state.timerId);
      expect(locked(next)).toBe(false);
    }
  });

  it('第 8 列：圖片失敗 → image、顯示圖片失敗、解鎖', () => {
    for (const step of ['image', 'imageCopied'] as const) {
      const { state, op } = begin(at(step), 'image');
      const next = finishCopyOp(state, op, false);
      expect(next).toMatchObject({ step: 'image', imageFailed: true, timerOn: false });
      expect(locked(next)).toBe(false);
    }
  });

  it('第 9 列：imageCopied 2 秒到 → image', () => {
    expect(copyTimeout(at('imageCopied', { timerOn: true }))).toMatchObject({
      step: 'image',
      base: 'M',
      timerOn: false,
    });
  });

  it('第 10 列：開分頁成功 → 留在 image、沒有計時器與提示、可再按', () => {
    const { state, op } = begin(at('image'), 'openTab');
    const next = finishCopyOp(state, op, true);
    expect(next).toMatchObject({ step: 'image', openTabFailed: false, timerOn: false });
    expect(startCopyOp(next, 'openTab')).not.toBeNull();
  });

  it('第 11 列：開分頁失敗 → 留在 image、顯示開分頁失敗、解鎖', () => {
    const { state, op } = begin(at('image'), 'openTab');
    const next = finishCopyOp(state, op, false);
    expect(next).toMatchObject({ step: 'image', openTabFailed: true, imageFailed: false });
    expect(locked(next)).toBe(false);
  });

  it('第 12 列：E3 開分頁成功／失敗 → 留在 textFailed', () => {
    for (const ok of [true, false]) {
      const { state, op } = begin(at('textFailed'), 'openTab');
      const next = finishCopyOp(state, op, ok);
      expect(next).toMatchObject({ step: 'textFailed', openTabFailed: !ok });
      expect(locked(next)).toBe(false);
    }
  });

  it('第 13 列：Markdown 與基準不同 → text、清計時器、提示與基準；text／textFailed 不變', () => {
    for (const step of ALL_STEPS) {
      const before = at(step, { timerOn: true, imageFailed: true, openTabFailed: true });
      const next = syncCopyContext(before, { ...WITH_IMAGE, markdown: 'M2' });
      if (AFTER_COPY.includes(step)) {
        expect(next).toMatchObject({
          step: 'text',
          base: null,
          timerOn: false,
          imageFailed: false,
          openTabFailed: false,
        });
      } else {
        expect(next).toEqual({ ...before, markdown: 'M2' });
      }
    }
  });

  it('第 14 列：移除、復原、換一張圖 → text；text／textFailed 不變', () => {
    const changes: [string | null, string | null][] = [
      ['a', null],
      [null, 'a'],
      ['a', 'b'],
    ];
    for (const [from, to] of changes) {
      for (const step of ALL_STEPS) {
        const before = at(step, { imageId: from, timerOn: true, imageFailed: true });
        const next = syncCopyContext(before, { ...WITH_IMAGE, imageId: to });
        if (AFTER_COPY.includes(step)) {
          expect(next).toMatchObject({
            step: 'text',
            base: null,
            timerOn: false,
            imageFailed: false,
          });
        } else {
          expect(next).toEqual({ ...before, imageId: to });
        }
      }
    }
  });

  it('第 15 列：packKey 改變 → text、解鎖；舊打包的結果一律丟棄', () => {
    for (const step of ALL_STEPS) {
      for (const kind of KINDS) {
        const { state, op } = begin(at(step), kind);
        const next = syncCopyContext(state, { ...WITH_IMAGE, packKey: 'p2' });
        expect(next).toMatchObject({
          step: 'text',
          base: null,
          timerOn: false,
          imageFailed: false,
          openTabFailed: false,
        });
        expect(locked(next)).toBe(false);
        for (const ok of [true, false]) {
          const after = finishCopyOp(next, op, ok);
          // 圖片的舊結果只清除「寫入中」（第 17 列）
          if (kind === 'image') expect(after).toEqual({ ...next, writingImage: false });
          else expect(after).toBe(next);
        }
      }
    }
  });

  // 第 16 列（卸載）是執行端的事：清計時器與丟棄遲到結果由 drawer.test.tsx 驗證

  it('第 17 列：圖片寫入中，移除、換打包、回到打包中都不清除；該次寫入結束（成功或失敗）才恢復', () => {
    const leave: Record<string, (state: CopyState) => CopyState> = {
      沒離開: (state) => state,
      移除: (state) => syncCopyContext(state, NO_IMAGE),
      移除後復原: (state) => syncCopyContext(syncCopyContext(state, NO_IMAGE), WITH_IMAGE),
      改文字: (state) => syncCopyContext(state, { ...WITH_IMAGE, markdown: 'M2' }),
      換打包: (state) => syncCopyContext(state, { ...WITH_IMAGE, packKey: 'p2' }),
      換成沒有圖的打包: (state) => syncCopyContext(state, { ...NO_IMAGE, packKey: 'p2' }),
      回到打包中: resetForPacking,
    };
    for (const [name, change] of Object.entries(leave)) {
      const { state, op } = begin(at('image'), 'image');
      const changed = change(state);
      expect(startCopyOp(changed, 'text'), name).toBeNull();
      expect(startCopyOp(changed, 'image'), name).toBeNull();
      for (const ok of [true, false]) {
        const done = finishCopyOp(changed, op, ok);
        if (name !== '沒離開') expect(done.step, name).toBe('text');
        expect(done.imageFailed, name).toBe(name === '沒離開' && !ok);
        expect(startCopyOp(done, 'text'), name).not.toBeNull();
      }
    }
  });

  it('沒列到的組合：等待期間已回到 text，圖片與開分頁的結果只解鎖', () => {
    for (const kind of ['image', 'openTab'] as const) {
      for (const ok of [true, false]) {
        const { state, op } = begin(at('image'), kind);
        const back = syncCopyContext(state, { ...WITH_IMAGE, markdown: 'M2' });
        expect(locked(back)).toBe(true);
        const next = finishCopyOp(back, op, ok);
        expect(next).toMatchObject({
          step: 'text',
          imageFailed: false,
          openTabFailed: false,
          timerOn: false,
        });
        expect(locked(next)).toBe(false);
      }
    }
  });

  it('沒列到的組合：其他步驟 2 秒到、內容沒變的重新渲染，都回傳同一個物件', () => {
    for (const step of ['text', 'textFailed', 'image'] as const) {
      const state = at(step);
      expect(copyTimeout(state)).toBe(state);
    }
    for (const step of ALL_STEPS) {
      const state = at(step);
      expect(syncCopyContext(state, { ...WITH_IMAGE })).toBe(state);
    }
  });
});

describe('shotCopied（T086）', () => {
  /** 開始寫圖 → 中途改變 → 寫入結束 */
  const writeImage = (change: (state: CopyState) => CopyState, ok: boolean) => {
    const { state, op } = begin(at('image'), 'image');
    return finishCopyOp(change(state), op, ok);
  };
  const copied = (step: CopyStep, overrides: Partial<CopyState> = {}) =>
    at(step, { shotCopied: true, ...overrides });

  it('初始為假；圖片成功設為真，寫入途中移除、復原、改備註也算；失敗不算', () => {
    expect(initCopyState(WITH_IMAGE, 'image').shotCopied).toBe(false);
    const changes: ((state: CopyState) => CopyState)[] = [
      (state) => state,
      (state) => syncCopyContext(state, NO_IMAGE),
      (state) => syncCopyContext(syncCopyContext(state, NO_IMAGE), WITH_IMAGE),
      (state) => syncCopyContext(state, { ...WITH_IMAGE, markdown: 'M2' }),
    ];
    for (const change of changes) {
      expect(writeImage(change, true).shotCopied).toBe(true);
      expect(writeImage(change, false).shotCopied).toBe(false);
    }
  });

  it('舊打包或回到打包中之前的圖片遲到成功：不影響新的一份', () => {
    expect(
      writeImage((s) => syncCopyContext(s, { ...WITH_IMAGE, packKey: 'p2' }), true).shotCopied,
    ).toBe(false);
    expect(writeImage(resetForPacking, true).shotCopied).toBe(false);
  });

  it('舊打包的文字遲到成功：不會清掉新打包的 shotCopied', () => {
    const { op } = begin(at('image'), 'text');
    expect(finishCopyOp(copied('image', { packKey: 'p2' }), op, true).shotCopied).toBe(true);
  });

  it('文字成功（內容沒變、已變、沒有圖）、換新打包、回到打包中：清掉', () => {
    for (const step of ALL_STEPS) {
      const { state, op } = begin(copied(step), 'text');
      expect(state.shotCopied).toBe(true);
      expect(finishCopyOp(state, op, true).shotCopied).toBe(false);
      const changed = syncCopyContext(state, { ...WITH_IMAGE, markdown: 'M2' });
      expect(finishCopyOp(changed, op, true).shotCopied).toBe(false);
      expect(syncCopyContext(copied(step), { ...WITH_IMAGE, packKey: 'p2' }).shotCopied).toBe(
        false,
      );
      expect(resetForPacking(copied(step)).shotCopied).toBe(false);
    }
    const plain = begin(copied('text', { imageId: null }), 'text');
    expect(finishCopyOp(plain.state, plain.op, true).shotCopied).toBe(false);
  });

  it('計時器、圖片失敗、文字失敗、開分頁、移除、復原、改備註：不清掉', () => {
    for (const step of ALL_STEPS) {
      expect(copyTimeout(copied(step)).shotCopied).toBe(true);
      for (const kind of KINDS) {
        const { state, op } = begin(copied(step), kind);
        expect(finishCopyOp(state, op, false).shotCopied).toBe(true);
      }
      const removed = syncCopyContext(copied(step), NO_IMAGE);
      expect(removed.shotCopied).toBe(true);
      expect(syncCopyContext(removed, WITH_IMAGE).shotCopied).toBe(true);
      expect(syncCopyContext(copied(step), { ...WITH_IMAGE, markdown: 'M2' }).shotCopied).toBe(
        true,
      );
    }
  });
});

describe('沒有圖：與 v1.0 相同', () => {
  const plain = (step: CopyStep, overrides: Partial<CopyState> = {}) =>
    at(step, { imageId: null, ...overrides });

  it('第 6 列改為回 text', () => {
    expect(copyTimeout(plain('textCopied', { timerOn: true }))).toMatchObject({
      step: 'text',
      timerOn: false,
    });
  });

  it('第 4、13 列不適用：Markdown 改變時，已複製照樣顯示、計時器不動', () => {
    const copied = plain('textCopied', { timerOn: true, timerId: 3 });
    expect(syncCopyContext(copied, { ...NO_IMAGE, markdown: 'M2' })).toMatchObject({
      step: 'textCopied',
      timerOn: true,
      timerId: 3,
    });
    const { state, op } = begin(plain('text'), 'text');
    const changed = syncCopyContext(state, { ...NO_IMAGE, markdown: 'M2' });
    expect(finishCopyOp(changed, op, true).step).toBe('textCopied');
  });

  it('複製不上鎖、開始時不清計時器與開分頁失敗；只有開分頁自己不能重疊', () => {
    const before = plain('textCopied', { timerOn: true, timerId: 3, openTabFailed: true });
    const { state } = begin(before, 'text');
    expect(state).toMatchObject({ timerOn: true, timerId: 3, openTabFailed: true });
    expect(startCopyOp(state, 'text')).not.toBeNull();
    const tab = begin(plain('textFailed', { openTabFailed: true }), 'openTab').state;
    expect(tab.openTabFailed).toBe(false);
    expect(startCopyOp(tab, 'openTab')).toBeNull();
    expect(startCopyOp(tab, 'text')).not.toBeNull();
  });
});

describe('回到打包中（v1.0 的重設時機）', () => {
  it('整組重設並解鎖；進行中的圖片版複製與開分頁結果丟棄', () => {
    for (const kind of KINDS) {
      const { state, op } = begin(at('image'), kind);
      const next = resetForPacking(state);
      expect(next).toMatchObject({ step: 'text', base: null, timerOn: false });
      expect(locked(next)).toBe(false);
      const after = finishCopyOp(next, op, false);
      if (kind === 'image') expect(after).toEqual({ ...next, writingImage: false });
      else expect(after).toBe(next);
    }
  });

  it('沒有圖：開分頁的舊結果丟棄；複製的舊結果照 v1.0 套用，且不影響新的上鎖計數', () => {
    const plain = initCopyState(NO_IMAGE);
    const tab = begin(plain, 'openTab');
    const afterTab = resetForPacking(tab.state);
    expect(finishCopyOp(afterTab, tab.op, false)).toBe(afterTab);

    const text = begin(plain, 'text');
    const again = begin(resetForPacking(text.state), 'text').state;
    expect(finishCopyOp(again, text.op, true)).toMatchObject({ step: 'textCopied', copying: 1 });
  });
});
