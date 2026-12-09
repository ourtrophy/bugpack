// 剪貼簿與下載備援（architecture 第 7 節「剪貼簿失敗（R8）」）
// 順序：navigator.clipboard.writeText → document.body 暫掛 textarea＋execCommand('copy') → 'failed'
// textarea 掛在宿主 document.body（Shadow DOM 內的選取在 Chrome 不可靠），finally 一定移除

export type CopyResult = 'ok' | 'failed';

/** 找出真正有焦點的元素（穿進 open shadow root），複製完要還原焦點 */
function deepActiveElement(): Element | null {
  let active: Element | null = document.activeElement;
  while (active?.shadowRoot?.activeElement) {
    active = active.shadowRoot.activeElement;
  }
  return active;
}

function copyWithExecCommand(text: string): boolean {
  const body = document.body;
  if (!body) return false;
  const previousFocus = deepActiveElement();
  const textarea = document.createElement('textarea');
  textarea.value = text;
  textarea.setAttribute('readonly', '');
  textarea.setAttribute('aria-hidden', 'true');
  textarea.tabIndex = -1;
  // 用 CSSOM 設樣式（不受宿主 CSP style-src 限制，也不寫字串 style）
  const s = textarea.style;
  s.position = 'fixed';
  s.top = '0';
  s.left = '0';
  s.width = '1px';
  s.height = '1px';
  s.opacity = '0';
  s.pointerEvents = 'none';
  try {
    body.appendChild(textarea);
    textarea.focus({ preventScroll: true });
    textarea.select();
    textarea.setSelectionRange(0, text.length);
    return document.execCommand('copy') === true;
  } catch {
    return false;
  } finally {
    textarea.remove();
    if (previousFocus instanceof HTMLElement) {
      try {
        previousFocus.focus({ preventScroll: true });
      } catch {
        // 還原焦點失敗不影響結果
      }
    }
  }
}

export async function copyText(text: string): Promise<CopyResult> {
  try {
    const clipboard = navigator.clipboard;
    if (clipboard && typeof clipboard.writeText === 'function') {
      await clipboard.writeText(text);
      return 'ok';
    }
  } catch {
    // 權限被拒、文件沒有焦點、非安全來源…改走 execCommand
  }
  return copyWithExecCommand(text) ? 'ok' : 'failed';
}

/** 下載為 .md 檔；object URL 在點擊後釋放 */
export function downloadMarkdown(text: string, filename: string): void {
  const blob = new Blob([text], { type: 'text/markdown;charset=utf-8' });
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement('a');
  anchor.href = url;
  anchor.download = filename;
  anchor.rel = 'noopener';
  anchor.style.display = 'none';
  try {
    (document.body ?? document.documentElement).appendChild(anchor);
    anchor.click();
  } finally {
    anchor.remove();
    // 立即 revoke 可能讓部分瀏覽器來不及開始下載，稍後再釋放
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  }
}
