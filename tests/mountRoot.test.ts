// mountRoot 的拍照隱藏：參考計數、release 冪等、插入 DOM 前就帶屬性（真實像素由 tests/e2e/shot-hide.spec.ts 驗證）
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  hasOwnUi,
  hideOwnUi,
  mountRoot,
  ownUiMountSeq,
  RECBAR_TAG,
  type MountedRoot,
} from '../src/content/ui/mountRoot.ts';

const ATTR = 'data-bp-shot-hidden';
const roots: MountedRoot[] = [];
const releases: (() => void)[] = [];

function mount(tag?: string): MountedRoot {
  const root = mountRoot(tag);
  roots.push(root);
  return root;
}

function hide(): () => void {
  const release = hideOwnUi();
  releases.push(release);
  return release;
}

const hiddenStates = (): boolean[] => roots.map(({ host }) => host.hasAttribute(ATTR));

afterEach(() => {
  vi.restoreAllMocks();
  for (const release of releases.splice(0)) release();
  for (const root of roots.splice(0)) root.destroy();
});

describe('hideOwnUi', () => {
  it('兩個隱藏重疊：先釋放一個仍全部隱藏，兩個都釋放才還原', () => {
    mount();
    mount(RECBAR_TAG);
    expect(hiddenStates()).toEqual([false, false]);
    const first = hide();
    const second = hide();
    expect(hiddenStates()).toEqual([true, true]);
    first();
    expect(hiddenStates()).toEqual([true, true]);
    second();
    expect(hiddenStates()).toEqual([false, false]);
  });

  it('同一個 release 呼叫兩次，不影響另一個隱藏，也不影響之後的隱藏', () => {
    mount();
    const first = hide();
    const second = hide();
    first();
    first();
    expect(hiddenStates()).toEqual([true]);
    second();
    second();
    expect(hiddenStates()).toEqual([false]);
    const third = hide();
    expect(hiddenStates()).toEqual([true]);
    third();
    expect(hiddenStates()).toEqual([false]);
  });

  it('隱藏期間掛載：插入 DOM 的當下就帶屬性，歸零後一併還原', () => {
    mount();
    const release = hide();
    const append = document.documentElement.appendChild.bind(document.documentElement);
    const atInsert: boolean[] = [];
    vi.spyOn(document.documentElement, 'appendChild').mockImplementation((node) => {
      atInsert.push((node as unknown as HTMLElement).hasAttribute(ATTR));
      return append(node);
    });
    mount(RECBAR_TAG);
    expect(atInsert).toEqual([true]);
    expect(hiddenStates()).toEqual([true, true]);
    release();
    expect(hiddenStates()).toEqual([false, false]);
  });

  it('沒有隱藏時掛載的宿主不帶屬性', () => {
    mount();
    expect(hiddenStates()).toEqual([false]);
  });
});

describe('hasOwnUi／ownUiMountSeq', () => {
  it('反映存活的宿主；destroy 後移出清單，重複 destroy 沒有副作用', () => {
    expect(hasOwnUi()).toBe(false);
    const drawer = mount();
    const bar = mount(RECBAR_TAG);
    drawer.destroy();
    drawer.destroy();
    expect(hasOwnUi()).toBe(true);
    bar.destroy();
    expect(hasOwnUi()).toBe(false);
    hide();
    expect(drawer.host.hasAttribute(ATTR)).toBe(false);
  });

  it('只有掛載會改變次數', () => {
    const before = ownUiMountSeq();
    const root = mount();
    expect(ownUiMountSeq()).toBe(before + 1);
    root.destroy();
    expect(ownUiMountSeq()).toBe(before + 1);
  });
});
