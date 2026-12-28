// 抽屜 playground（npm run dev:ui）：用假 payload 渲染各狀態，不進 dist/
// ?state=normal|e1|e2|e3|full|full-none|packing|suspected（full-none：全文沒有任何遮蔽標籤；
//   suspected：只有 1 筆 HTTP 200 疑似業務錯誤，沒有 Console 錯誤與失敗的 API，T061）
// ?lang=en|zh_TW|zh-TW（預設 en）：切換介面語言，例如 ?state=normal&lang=zh_TW
// ?openTab=fail：E3 的「在新分頁開啟」回失敗，看簡短錯誤（T029；搭配 ?state=e3）
// ?shortcut=…：手動錄製快捷鍵（預設 Ctrl+Shift+E；給空字串 `?shortcut=` 看「未設定」提示）
// ?shot=ok|nav|removed|failed|other-site|broken|wide|tall：畫面截圖列（T077；broken＝壞圖，會降為 failed）
// ?tip=1：截圖列的首次提示；?variant=page：預覽分頁版面
// ?copyStep=image：直接從「再複製截圖」開始（T078；要搭配 ?shot=ok）
// ?clipboard=none：沒有 navigator.clipboard（模擬 http:// 網站）；?clipboard=image-fail：只有圖片複製會失敗
// ?openTab=slow-fail：開分頁 600ms 後才回失敗，看處理中的樣子
import { Drawer, isCloseKey, type DrawerProps } from '../content/ui/Drawer.tsx';
import { installKeyGuard } from '../content/ui/keyGuard.ts';
import { mountRoot } from '../content/ui/mountRoot.ts';
import type { BugPackPayload, TimelineEvent } from '../types/index.ts';
import { installI18nShim, normalizeShimLocale } from './i18nShim.ts';

type PlaygroundState =
  | 'normal'
  | 'e1'
  | 'e2'
  | 'e3'
  | 'full'
  | 'full-none'
  | 'packing'
  | 'suspected';

const STATES: PlaygroundState[] = [
  'normal',
  'e1',
  'e2',
  'e3',
  'full',
  'full-none',
  'packing',
  'suspected',
];

const BASE_TIME = Date.UTC(2026, 10, 30, 3, 0, 0);

const ACTION_EVENTS: TimelineEvent[] = [
  { id: 'n1', type: 'navigation', timestamp: BASE_TIME, from: '/', to: '/settings/profile' },
  {
    id: 'c1',
    type: 'click',
    timestamp: BASE_TIME + 1200,
    selector: 'button#edit',
    text: 'Edit profile',
  },
  {
    id: 'i1',
    type: 'input',
    timestamp: BASE_TIME + 2600,
    selector: 'input[name="displayName"]',
    value: 'Ada',
  },
  {
    id: 'i2',
    type: 'input',
    timestamp: BASE_TIME + 3100,
    selector: 'input[name="email"]',
    value: '[REDACTED_EMAIL]',
  },
  {
    id: 'c2',
    type: 'click',
    timestamp: BASE_TIME + 4800,
    selector: 'button[type="submit"]',
    text: 'Save',
  },
];

const ERROR_EVENTS: TimelineEvent[] = [
  {
    id: 'e1',
    type: 'console',
    timestamp: BASE_TIME + 5100,
    level: 'error',
    message: "TypeError: Cannot read properties of undefined (reading 'id')",
    stack:
      'at ProfileForm (ProfileForm.tsx:42:17)\nat renderWithHooks (react-dom.development.js:16305:18)',
    count: 3,
  },
  {
    id: 'e2',
    type: 'console',
    timestamp: BASE_TIME + 5300,
    level: 'error',
    message: 'Uncaught (in promise) Error: Save failed <img src=x onerror=alert(1)>',
    count: 1,
  },
  {
    id: 'f1',
    type: 'network',
    timestamp: BASE_TIME + 5000,
    method: 'POST',
    url: 'http://localhost:3000/api/profile/save?token=[REDACTED_PARAM]',
    status: 401,
    durationMs: 184,
    isFailed: true,
    failureKind: 'http',
    requestHeaders: { Authorization: '[REDACTED_HEADER]' },
    responseBody: '{"error":"invalid_token"}',
  },
];

/** T061：HTTP 200 但回應內容是業務錯誤（isFailed 仍為 false） */
const SUSPECTED_EVENT: TimelineEvent = {
  id: 's1',
  type: 'network',
  timestamp: BASE_TIME + 5000,
  method: 'POST',
  url: 'http://localhost:3000/api/profile/save',
  status: 200,
  durationMs: 96,
  isFailed: false,
  suspectedBusinessError: true,
  businessCode: 'E1001',
  businessMessage: 'Display name already taken',
};

function makePayload(
  events: TimelineEvent[],
  overrides: Partial<BugPackPayload> = {},
): BugPackPayload {
  return {
    url: 'http://localhost:3000/settings/profile',
    viewport: '1440x900',
    userAgent: 'Mozilla/5.0 (playground)',
    mode: 'dashcam',
    durationSec: 15,
    promptPreset: 'react-next',
    events,
    // 與 MARKDOWN 內的標籤一致：EMAIL、PARAM、HEADER 各 1
    redactionSummary: { totalRedacted: 3, breakdown: { EMAIL: 1, PARAM: 1, HEADER: 1 } },
    estimatedTokens: 1850,
    lateInjection: false,
    notCaptured: [],
    dropped: { quota: 0, expired: 0 },
    ...overrides,
  };
}

const LONG_URL =
  'http://localhost:3000/api/profile/save?token=[REDACTED_PARAM]&trace=' +
  'a1b2c3d4e5'.repeat(16);

const MARKDOWN = [
  '## Bug Report',
  '',
  'URL: http://localhost:3000/settings/profile',
  'Mode: Dashcam (last 15 seconds) · Viewport: 1440x900',
  'Note: The page goes blank after clicking Save',
  '',
  '### Timeline',
  '[00:00] NAVIGATE / -> /settings/profile',
  '[00:01] CLICK button#edit "Edit profile"',
  '[00:02] INPUT input[name="displayName"] = "Ada"',
  '[00:03] INPUT input[name="email"] = "[REDACTED_EMAIL]"',
  '[00:04] CLICK button[type="submit"] "Save"',
  `[00:05] API FAIL 401 POST ${LONG_URL} (184ms)`,
  '  Authorization: [REDACTED_HEADER]',
  '  response: {"error":"invalid_token"}',
  "[00:05] CONSOLE ERROR TypeError: Cannot read properties of undefined (reading 'id') (x3)",
  '  at ProfileForm (ProfileForm.tsx:42:17)',
  '  at renderWithHooks (react-dom.development.js:16305:18)',
  '[00:05] CONSOLE ERROR Uncaught (in promise) Error: Save failed <img src=x onerror=alert(1)>',
  '',
  '### Redaction',
  'Auto-redacted 3 items (EMAIL 1, PARAM 1, HEADER 1). Best effort.',
  '',
  'Not captured: none',
].join('\n');

type PlaygroundShot = NonNullable<DrawerProps['shot']>;

/** 程式產生的假截圖（白底網頁，含格線與四角色塊，方便看有沒有被裁切） */
function makeFakeShot(width: number, height: number): string {
  const canvas = document.createElement('canvas');
  canvas.width = width;
  canvas.height = height;
  const ctx = canvas.getContext('2d')!;
  ctx.fillStyle = '#ffffff';
  ctx.fillRect(0, 0, width, height);
  ctx.fillStyle = '#1e3a5f';
  ctx.fillRect(0, 0, width, height * 0.08);
  ctx.fillStyle = '#e5e7eb';
  ctx.fillRect(0, height * 0.08, width * 0.2, height);
  ctx.fillStyle = '#334155';
  ctx.font = '28px sans-serif';
  ctx.fillText('Profile settings (fake)', width * 0.24, height * 0.18);
  ctx.font = '18px sans-serif';
  for (let i = 0; i < 12; i++) {
    ctx.fillText(`Row ${i + 1}: user${i}@example.com`, width * 0.24, height * (0.26 + i * 0.055));
  }
  ctx.fillStyle = '#dc2626';
  const mark = Math.max(6, Math.min(width, height) * 0.03);
  for (const [x, y] of [
    [0, 0],
    [width - mark, 0],
    [0, height - mark],
    [width - mark, height - mark],
  ] as const) {
    ctx.fillRect(x, y, mark, mark);
  }
  return canvas.toDataURL('image/jpeg', 0.85);
}

/** 截圖列的各種狀態；沒給 ?shot 就不傳（與 v1.0 相同） */
function makeShot(name: string | null): PlaygroundShot | undefined {
  const base = { id: 'shot-1', kind: 'capture', status: 'ok' } as const;
  switch (name) {
    case 'ok':
      return { ...base, dataUrl: makeFakeShot(1920, 1200) };
    case 'nav':
      return { ...base, kind: 'afterNavigation', dataUrl: makeFakeShot(1920, 1200) };
    case 'removed':
      return { ...base, status: 'removed', dataUrl: makeFakeShot(1920, 1200) };
    case 'failed':
      return { ...base, status: 'failed' };
    case 'other-site':
      return { ...base, status: 'otherSite', kind: 'afterNavigation' };
    case 'broken':
      return { ...base, dataUrl: `data:image/jpeg;base64,${btoa('not a jpeg')}` };
    case 'wide':
      return { ...base, dataUrl: makeFakeShot(2560, 300) };
    case 'tall':
      return { ...base, dataUrl: makeFakeShot(400, 2400) };
    default:
      return undefined;
  }
}

function readState(): PlaygroundState {
  const value = new URLSearchParams(location.search).get('state') as PlaygroundState | null;
  return value && STATES.includes(value) ? value : 'normal';
}

/** E3 示範用：讓兩種複製方式都失敗 */
function breakClipboard(): void {
  if (navigator.clipboard) {
    Object.defineProperty(navigator.clipboard, 'writeText', {
      configurable: true,
      value: () => Promise.reject(new Error('playground: writeText blocked')),
    });
  }
  document.execCommand = () => false;
}

/** 兩步按鈕示範用（T078）：見檔頭 ?clipboard */
function applyClipboardMode(mode: string | null): void {
  if (mode === 'none') {
    Object.defineProperty(navigator, 'clipboard', { configurable: true, value: undefined });
  } else if (mode === 'image-fail') {
    Object.defineProperty(navigator.clipboard, 'write', {
      configurable: true,
      value: () => Promise.reject(new Error('playground: write blocked')),
    });
  }
}

/** 介面語言：zh_TW 或 zh-TW 為繁中，其他一律 en */
function readLang(): string {
  return normalizeShimLocale(new URLSearchParams(location.search).get('lang'));
}

/** 手動錄製快捷鍵：沒給用範例 Ctrl+Shift+E；`?shortcut=`（空字串）＝使用者未設定 */
function readShortcut(): string {
  return new URLSearchParams(location.search).get('shortcut') ?? 'Ctrl+Shift+E';
}

/** 全文裡的遮蔽標籤全部換成一般文字（0 處遮蔽的示範） */
function stripTags(text: string): string {
  return text.replace(/\[REDACTED_[A-Z_]+\]/g, 'hidden');
}

function main(): void {
  const lang = readLang();
  installI18nShim(lang);
  document.documentElement.lang = lang === 'zh_TW' ? 'zh-TW' : 'en';
  const state = readState();
  const root = mountRoot();
  const log = document.getElementById('host-log');

  // 宿主頁的快捷鍵：抽屜裡打字時不應該觸發
  window.addEventListener('keydown', (event) => {
    if (log) log.textContent = `host keydown: ${event.key}`;
  });

  const params = new URLSearchParams(location.search);
  applyClipboardMode(params.get('clipboard'));
  const variant: DrawerProps['variant'] = params.get('variant') === 'page' ? 'page' : 'drawer';
  const escapeRef: NonNullable<DrawerProps['escapeRef']> = { current: null };
  /** 截圖狀態的唯一來源（模擬擁有者）；抽屜只顯示 */
  let shot = makeShot(params.get('shot'));
  /** E2E 用：抽屜回呼的紀錄 */
  const shotCalls: string[] = [];

  const close = () => {
    root.render(null);
    if (log) log.textContent = 'Drawer closed (reload to reopen).';
  };
  installKeyGuard(() => root.host, {
    onGuardedKey: (event) => {
      if (!isCloseKey(event)) return;
      // 檢視層開著時，Esc 先給檢視層用掉
      if (escapeRef.current?.()) return;
      if (variant !== 'page') close();
    },
  });

  const payload =
    state === 'suspected'
      ? makePayload([...ACTION_EVENTS, SUSPECTED_EVENT], {
          redactionSummary: { totalRedacted: 0, breakdown: {} },
          estimatedTokens: 600,
        })
      : state === 'e1'
      ? makePayload(ACTION_EVENTS, {
          redactionSummary: { totalRedacted: 0, breakdown: {} },
          estimatedTokens: 600,
        })
      : state === 'e2'
        ? makePayload([], {
            redactionSummary: { totalRedacted: 0, breakdown: {} },
            estimatedTokens: 0,
          })
        : state === 'full-none'
          ? makePayload([...ACTION_EVENTS, ...ERROR_EVENTS], {
              redactionSummary: { totalRedacted: 0, breakdown: {} },
            })
          : makePayload([...ACTION_EVENTS, ...ERROR_EVENTS], {
              notCaptured: state === 'full' ? [] : ['WebSocket'],
              lateInjection: false,
            });

  let markdown =
    state === 'e2'
      ? shot
        ? '## Bug Report\n\nNo events were captured.'
        : ''
      : state === 'full-none' || state === 'suspected'
        ? stripTags(MARKDOWN)
        : MARKDOWN;
  const baseMarkdown = markdown;
  (window as unknown as Record<string, unknown>).__BP_PLAYGROUND__ = {
    markdown,
    root,
    shotCalls,
  };

  const updateShot = (call: string, status: PlaygroundShot['status']) => {
    shotCalls.push(call);
    if (shot) shot = { ...shot, status };
    renderDrawer();
  };
  const renderDrawer = () => {
    const drawer = (
      <Drawer
        variant={variant}
        shot={shot}
        showShotTip={params.get('tip') === '1'}
        escapeRef={escapeRef}
        onShotRemove={() => updateShot('remove', 'removed')}
        onShotRestore={() => updateShot('restore', 'ok')}
        onShotDecodeError={(id) => updateShot(`decode-error:${id}`, 'failed')}
        onOpenShotSettings={() => {
          if (log) log.textContent = 'open options #output';
        }}
        state={state === 'packing' ? 'packing' : 'ready'}
        payload={payload}
        markdown={markdown}
        manualShortcut={readShortcut()}
        onClose={close}
        onPresetChange={(preset) => {
          if (log) log.textContent = `preset: ${preset}`;
        }}
        onNoteChange={(note) => {
          if (log) log.textContent = `note: ${note}`;
          // 有圖時才讓全文跟著備註變（看按鈕回到第一步）
          if (!shot) return;
          markdown = `${baseMarkdown}\n\nNote: ${note}`;
          renderDrawer();
        }}
        initialCopyStep={params.get('copyStep') === 'image' ? 'image' : undefined}
        onOpenInTab={(options) => {
          if (log) log.textContent = options?.step ? 'open in new tab: image' : 'open in new tab';
          // ?openTab=fail：模擬 SW 回失敗（存不進去、開不了分頁），E3 盒顯示簡短錯誤（T029）
          const result = params.get('openTab');
          if (result === 'fail') return Promise.resolve(false);
          if (result === 'slow-fail') {
            return new Promise<boolean>((resolve) => setTimeout(() => resolve(false), 600));
          }
          return undefined;
        }}
        onOpenOptions={() => {
          if (log) log.textContent = 'open options #redaction';
        }}
      />
    );
    // page 版要有撐滿視窗的外層（宿主本身是 0×0）
    root.render(
      variant === 'page' ? (
        <div
          style={{
            position: 'fixed',
            inset: '0',
            display: 'flex',
            flexDirection: 'column',
            pointerEvents: 'auto',
          }}
        >
          {drawer}
        </div>
      ) : (
        drawer
      ),
    );
  };
  renderDrawer();

  const query = (testId: string) =>
    root.shadowRoot.querySelector<HTMLElement>(`[data-testid="${testId}"]`);
  if (state === 'full' || state === 'full-none') query('bp-fulltext')?.click();
  if (state === 'e3') {
    breakClipboard();
    query('bp-copy')?.click();
  }
}

main();
