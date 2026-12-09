// 共用圖示（T029）：從 Drawer.tsx／RecBar.tsx 搬到 icons.tsx 後，輸出的 SVG 要和搬移前逐字相同
// T030：屬性名直接比 DOM 上的真實名稱（筆畫屬性必須是 kebab-case）
import { render } from 'preact';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { ICON_BASE, IconAlert, IconClose } from '../src/content/ui/icons.tsx';

let host: HTMLDivElement;

beforeEach(() => {
  host = document.createElement('div');
  document.body.appendChild(host);
});

afterEach(() => {
  render(null, host);
  host.remove();
});

/** 渲染後取 <svg> 的屬性與子節點 */
function svgOf(node: preact.ComponentChild) {
  render(node, host);
  const svg = host.querySelector('svg')!;
  // T030：直接比 DOM 上的真實屬性名，不做任何正規化。
  // 以前把 camelCase 轉成 kebab-case 再比，結果 strokeWidth 原樣寫進 DOM（瀏覽器不認）也照樣通過
  const attrs = Object.fromEntries([...svg.attributes].map((attr) => [attr.name, attr.value] as const));
  const paths = [...svg.querySelectorAll('path')].map((path) => path.getAttribute('d'));
  return { attrs, paths };
}

/** 搬移前兩邊共同的屬性（Drawer.tsx／RecBar.tsx 原本各自的 ICON_BASE） */
const BASE_ATTRS = {
  'aria-hidden': 'true',
  fill: 'none',
  focusable: 'false',
  stroke: 'currentColor',
  'stroke-linecap': 'round',
  'stroke-linejoin': 'round',
  'stroke-width': '1.5',
  viewBox: '0 0 16 16',
};

describe('共用圖示：與搬移前逐字相同', () => {
  it('ICON_BASE：16×16、viewBox 0 0 16 16、stroke 1.5、currentColor、不可聚焦', () => {
    expect(ICON_BASE).toEqual({
      width: 16,
      height: 16,
      viewBox: '0 0 16 16',
      fill: 'none',
      stroke: 'currentColor',
      'stroke-width': 1.5,
      'stroke-linecap': 'round',
      'stroke-linejoin': 'round',
      'aria-hidden': 'true',
      focusable: 'false',
    });
  });

  it('IconClose 渲染後：瀏覽器認得的 stroke-width 1.5、圓端圓角，DOM 上沒有 camelCase 屬性', () => {
    render(<IconClose />, host);
    const svg = host.querySelector('svg')!;
    expect(svg.getAttribute('stroke-width')).toBe('1.5');
    expect(svg.getAttribute('stroke-linecap')).toBe('round');
    expect(svg.getAttribute('stroke-linejoin')).toBe('round');
    for (const name of ['strokeWidth', 'strokeLinecap', 'strokeLinejoin']) {
      expect(svg.hasAttribute(name)).toBe(false);
    }
  });

  it('IconClose：16×16、沒有 class（抽屜與錄製條相同）', () => {
    expect(svgOf(<IconClose />)).toEqual({
      attrs: { ...BASE_ATTRS, width: '16', height: '16' },
      paths: ['M4 4l8 8M12 4l-8 8'],
    });
  });

  it('IconAlert 預設（抽屜）：16×16、class 只有 shrink-0（不會拼出 "shrink-0 undefined"）', () => {
    expect(svgOf(<IconAlert />)).toEqual({
      attrs: { ...BASE_ATTRS, width: '16', height: '16', class: 'shrink-0' },
      paths: ['M8 2.5L1.8 13.5h12.4L8 2.5z', 'M8 6.5v3.5M8 11.8h.01'],
    });
  });

  // T047（技術長裁決）：14px 改用專用座標，舊期望「viewBox 0 0 16 16、stroke-width 1.5、16×16 路徑」改為新規格（美術 R023 第三節）
  it.each([['text-red-700'], ['text-amber-700 mt-[2px]']])(
    'IconAlert size 14（錄製條，%s）：14×14、viewBox 0 0 14 14、stroke-width 1.3、專用路徑、class 接在 shrink-0 後面',
    (className) => {
      expect(svgOf(<IconAlert size={14} className={className} />)).toEqual({
        attrs: {
          ...BASE_ATTRS,
          viewBox: '0 0 14 14',
          'stroke-width': '1.3',
          width: '14',
          height: '14',
          class: `shrink-0 ${className}`,
        },
        paths: ['M7 1.5L1.2 12.5h11.6L7 1.5z', 'M7 5.2v2.3M7 10.4h.01'],
      });
    },
  );
});

describe('T047：14px IconAlert 拉開驚嘆號間距，16px 不變', () => {
  const OLD_16_PATHS = ['M8 2.5L1.8 13.5h12.4L8 2.5z', 'M8 6.5v3.5M8 11.8h.01'];

  it('size 16 明確傳入：與預設相同、與改動前逐字相同', () => {
    expect(svgOf(<IconAlert size={16} className="text-red-700" />)).toEqual({
      attrs: { ...BASE_ATTRS, width: '16', height: '16', class: 'shrink-0 text-red-700' },
      paths: OLD_16_PATHS,
    });
  });

  it('14px 與 16px 的 path 不同；14px 豎線底端與底點之間至少 1.5 單位（扣掉圓端後仍有白縫）', () => {
    const small = svgOf(<IconAlert size={14} />).paths;
    const large = svgOf(<IconAlert size={16} />).paths;
    expect(small).not.toEqual(large);
    expect(large).toEqual(OLD_16_PATHS);
    // 'M7 5.2v2.3M7 10.4h.01'：豎線 5.2→7.5，底點 y 10.4；圓端半徑 0.65 → 淨白 10.4 - 7.5 - 1.3 = 1.6
    const match = /^M7 ([\d.]+)v([\d.]+)M7 ([\d.]+)h\.01$/.exec(small[1]!)!;
    expect(match).not.toBeNull();
    const [, top, len, dotY] = match.map(Number);
    expect(dotY! - (top! + len!) - 1.3).toBeGreaterThanOrEqual(1.5);
  });

  it('14px 筆畫屬性是 kebab-case（DOM 上沒有 strokeWidth）', () => {
    render(<IconAlert size={14} />, host);
    const svg = host.querySelector('svg')!;
    expect(svg.getAttribute('stroke-width')).toBe('1.3');
    expect(svg.hasAttribute('strokeWidth')).toBe(false);
  });
});
