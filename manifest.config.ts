// manifest 定義：由 vite-plugins/manifest.ts 在建置結束時寫成 dist/manifest.json
// 依規格 4.2 與 architecture 第 6 節；不得有靜態 content_scripts；工具列圖示點了開 Popup（T012）

export type BuildMode = 'production' | 'e2e';

export interface ExtensionManifest {
  manifest_version: 3;
  name: string;
  version: string;
  description: string;
  default_locale: string;
  minimum_chrome_version: string;
  permissions: string[];
  host_permissions: string[];
  optional_host_permissions: string[];
  icons: Record<string, string>;
  action: { default_title: string; default_popup: string; default_icon?: Record<string, string> };
  options_ui: { page: string; open_in_tab: boolean };
  commands: Record<string, { suggested_key?: { default: string }; description: string }>;
  background: { service_worker: string; type: 'module' };
}

/** 正式版的 host_permissions；e2e 另加測試網域 */
const BASE_HOSTS = ['*://localhost/*', '*://127.0.0.1/*', '*://[::1]/*'];
const E2E_HOSTS = ['http://*.test/*'];

export function buildManifest(mode: BuildMode): ExtensionManifest {
  return {
    manifest_version: 3,
    name: '__MSG_extName__',
    version: '1.0.0',
    description: '__MSG_extDescription__',
    default_locale: 'en',
    minimum_chrome_version: '120',
    permissions: ['activeTab', 'scripting', 'storage'],
    host_permissions: mode === 'e2e' ? [...BASE_HOSTS, ...E2E_HOSTS] : [...BASE_HOSTS],
    optional_host_permissions: ['https://*/*', 'http://*/*'],
    // 圖示（T067）：PNG 由 vite-plugins/manifest.ts 從 assets/icon/png/ 複製到 <outDir>/icons/
    icons: {
      '16': 'icons/icon-16.png',
      '32': 'icons/icon-32.png',
      '48': 'icons/icon-48.png',
      '128': 'icons/icon-128.png',
    },
    action: {
      default_title: '__MSG_actionTitle__',
      default_popup: 'src/popup/index.html',
      // 工具列只宣告 16/32，避免 Chrome 回退抓 48/128 縮小而發糊（R027）
      default_icon: { '16': 'icons/icon-16.png', '32': 'icons/icon-32.png' },
    },
    options_ui: { page: 'src/options/index.html', open_in_tab: true },
    // 預設快捷鍵（D003 第 6 項）：Chrome 保留部分 Alt+Shift 組合，用到時不報錯、直接不指派，
    // 所以改用實測可指派的組合；Mac 上 Ctrl 自動對應 Command。回歸防線見 tests/e2e/shortcuts.spec.ts
    commands: {
      'capture-dashcam': {
        suggested_key: { default: 'Ctrl+Shift+Y' },
        description: '__MSG_cmdCaptureDashcam__',
      },
      'toggle-manual-rec': {
        suggested_key: { default: 'Ctrl+Shift+E' },
        description: '__MSG_cmdToggleManualRec__',
      },
    },
    background: { service_worker: 'background.js', type: 'module' },
  };
}
