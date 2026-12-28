// 網頁內 UI 的根節點：<html> 下建 <bugpack-root>（抽屜）或 <bugpack-recbar>（錄製條），open shadow root，樣式走 adoptedStyleSheets
// 理由（architecture 第 2 節、第 7 節陷阱 10、11）：
// - adoptedStyleSheets＋CSSOM 不受宿主 CSP style-src 限制（不用 <style> 標籤、不寫字串 style）
// - open shadow root 才能 E2E；:host { all: initial } 擋掉宿主繼承下來的樣式
// - 掛在 documentElement 而非 body：避免宿主重繪 body 時把抽屜一起清掉
import { render, type ComponentChild } from 'preact';
import cssText from './styles.css?inline';

export const ROOT_TAG = 'bugpack-root';
/** 錄製條（T017）用自己的宿主與 shadow root，與抽屜互不影響：關抽屜不卸載錄製條，反之亦然 */
export const RECBAR_TAG = 'bugpack-recbar';

export interface MountedRoot {
  host: HTMLElement;
  shadowRoot: ShadowRoot;
  render(vnode: ComponentChild): void;
  destroy(): void;
}

/** 拍照瞬間藏起自己的 UI（architecture 第 21.2 節）；規則在 styles.css，不可改用宿主 inline 樣式 */
const SHOT_HIDDEN_ATTR = 'data-bp-shot-hidden';

/** 還沒 destroy 的宿主 */
const liveHosts = new Set<HTMLElement>();
/** 目前有幾個呼叫端要求隱藏；大於 0 時全部宿主都帶隱藏屬性 */
let hideCount = 0;
/** 累計掛載次數 */
let mountSeq = 0;

function applyHidden(host: HTMLElement): void {
  host.toggleAttribute(SHOT_HIDDEN_ATTR, hideCount > 0);
}

/** 藏起全部自己的 UI（不影響焦點）；回傳的 release 重複呼叫只算一次，全部釋放後才還原 */
export function hideOwnUi(): () => void {
  let released = false;
  hideCount += 1;
  liveHosts.forEach(applyHidden);
  return () => {
    if (released) return;
    released = true;
    hideCount -= 1;
    liveHosts.forEach(applyHidden);
  };
}

/** 目前有沒有掛載中的宿主 */
export function hasOwnUi(): boolean {
  return liveHosts.size > 0;
}

/** 累計掛載次數；等待畫面更新前後比對，可得知期間有沒有新的宿主掛載 */
export function ownUiMountSeq(): number {
  return mountSeq;
}

/** tag：宿主元素的標籤名，預設是抽屜的 <bugpack-root>；錄製條用 RECBAR_TAG */
export function mountRoot(tag: string = ROOT_TAG): MountedRoot {
  const host = document.createElement(tag);
  const shadowRoot = host.attachShadow({ mode: 'open' });

  const sheet = new CSSStyleSheet();
  sheet.replaceSync(cssText);
  shadowRoot.adoptedStyleSheets = [sheet];

  // 拍照期間才掛載的宿主，要在插入 DOM 之前就藏好
  applyHidden(host);
  document.documentElement.appendChild(host);
  liveHosts.add(host);
  mountSeq += 1;

  let destroyed = false;
  return {
    host,
    shadowRoot,
    render(vnode) {
      if (destroyed) return;
      render(vnode, shadowRoot);
    },
    destroy() {
      if (destroyed) return;
      destroyed = true;
      liveHosts.delete(host);
      render(null, shadowRoot);
      host.remove();
    },
  };
}
