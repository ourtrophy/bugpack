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

/** tag：宿主元素的標籤名，預設是抽屜的 <bugpack-root>；錄製條用 RECBAR_TAG */
export function mountRoot(tag: string = ROOT_TAG): MountedRoot {
  const host = document.createElement(tag);
  const shadowRoot = host.attachShadow({ mode: 'open' });

  const sheet = new CSSStyleSheet();
  sheet.replaceSync(cssText);
  shadowRoot.adoptedStyleSheets = [sheet];

  document.documentElement.appendChild(host);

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
      render(null, shadowRoot);
      host.remove();
    },
  };
}
