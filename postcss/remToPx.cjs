// 本地 PostCSS 外掛：把 src/content/ui/ 下 CSS 的 rem 換成 px（1rem = 16px）
// 理由：網頁內 UI 掛在宿主頁面，宿主若設 html{font-size:62.5%} 會讓 rem 縮小
// 只比對 rem，不得改到 em
'use strict';

const REM_PATTERN = /(\d*\.?\d+)rem\b/g;
const PX_PER_REM = 16;

/** 判斷是否為網頁內 UI 的 CSS（相容 Windows 反斜線路徑） */
function isContentUiFile(file) {
  if (!file) return false;
  return file.replace(/\\/g, '/').includes('src/content/ui/');
}

function convert(value) {
  return value.replace(REM_PATTERN, (_match, num) => {
    const px = Number.parseFloat(num) * PX_PER_REM;
    // 避免浮點誤差（例如 0.1rem → 1.6px）
    return `${Number(px.toFixed(4))}px`;
  });
}

/** @type {import('postcss').PluginCreator<void>} */
const remToPx = () => ({
  postcssPlugin: 'bugpack-rem-to-px',
  OnceExit(root) {
    if (!isContentUiFile(root.source && root.source.input && root.source.input.file)) return;
    root.walkDecls((decl) => {
      if (decl.value.includes('rem')) decl.value = convert(decl.value);
    });
    root.walkAtRules((rule) => {
      if (rule.params.includes('rem')) rule.params = convert(rule.params);
    });
  },
});
remToPx.postcss = true;

module.exports = remToPx;
