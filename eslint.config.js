// ESLint 設定（flat config）：typescript-eslint recommended＋專案安全限制
// 規則來源：任務單 T001 第 7 點、architecture 第 7 節（storage.sync、對外連線）
import tseslint from 'typescript-eslint';

const SYNC_MESSAGE = '禁用 chrome.storage.sync，設定一律存 storage.local（不同步到雲端）。';

/** 任何地方都禁止的屬性 */
const BANNED_PROPERTIES = [
  { property: 'innerHTML', message: '禁用 innerHTML，請用 textContent 或 DOM API。' },
  { property: 'outerHTML', message: '禁用 outerHTML，請用 DOM API。' },
  // props.dangerouslySetInnerHTML = …、解構 { dangerouslySetInnerHTML }
  { property: 'dangerouslySetInnerHTML', message: '禁用 dangerouslySetInnerHTML。' },
  // const { storage } = chrome; storage.sync.get()（含 const { sync } = storage）
  { object: 'storage', property: 'sync', message: SYNC_MESSAGE },
];

/** 對外連線：只有 MAIN world 的攔截器可以碰（它是 patch，不是發請求） */
const NETWORK_MESSAGE = '產品程式不得對外連線；只有 src/content/main/** 可以碰網路 API。';
const NETWORK_GLOBALS = ['fetch', 'XMLHttpRequest', 'WebSocket'].map((name) => ({
  name,
  message: NETWORK_MESSAGE,
}));
const NETWORK_PROPERTIES = [
  // 不限 object：navigator.sendBeacon、window.navigator.sendBeacon、self.navigator.sendBeacon…
  { property: 'sendBeacon', message: NETWORK_MESSAGE },
  ...['window', 'self', 'globalThis'].flatMap((object) =>
    ['fetch', 'XMLHttpRequest', 'WebSocket'].map((property) => ({
      object,
      property,
      message: NETWORK_MESSAGE,
    })),
  ),
];

/** 任何地方都禁止的語法 */
const BANNED_SYNTAX = [
  {
    selector: "JSXAttribute[name.name='dangerouslySetInnerHTML']",
    message: '禁用 dangerouslySetInnerHTML。',
  },
  {
    // 物件字面值的 key（含字串 key 'dangerouslySetInnerHTML'）
    selector:
      "Property[key.name='dangerouslySetInnerHTML'], Property[key.value='dangerouslySetInnerHTML']",
    message: '禁用 dangerouslySetInnerHTML。',
  },
  {
    // chrome.storage.sync、chrome.storage['sync']、chrome['storage'].sync、chrome['storage']['sync']
    selector: [
      "MemberExpression[object.type='MemberExpression'][object.property.name='storage'][property.name='sync']",
      "MemberExpression[object.type='MemberExpression'][object.property.name='storage'][property.value='sync']",
      "MemberExpression[object.type='MemberExpression'][object.property.value='storage'][property.name='sync']",
      "MemberExpression[object.type='MemberExpression'][object.property.value='storage'][property.value='sync']",
    ].join(', '),
    message: SYNC_MESSAGE,
  },
  {
    // 解構：const { sync } = chrome.storage、const { storage: { sync } } = chrome
    selector: [
      "VariableDeclarator[init.property.name='storage'] > ObjectPattern > Property[key.name='sync']",
      "VariableDeclarator[init.property.value='storage'] > ObjectPattern > Property[key.name='sync']",
      "AssignmentExpression[right.property.name='storage'] > ObjectPattern > Property[key.name='sync']",
      "Property[key.name='storage'] > ObjectPattern > Property[key.name='sync']",
    ].join(', '),
    message: SYNC_MESSAGE,
  },
];

export default tseslint.config(
  {
    ignores: [
      'node_modules/**',
      'dist/**',
      'dist-e2e/**',
      'release/**',
      'test-results/**',
      'playwright-report/**',
      '.agent-office/**',
      '.claude/**',
      'docs/**',
    ],
  },
  ...tseslint.configs.recommended,
  {
    rules: {
      'no-eval': 'error',
      'no-implied-eval': 'error',
      'no-new-func': 'error',
      'no-restricted-properties': ['error', ...BANNED_PROPERTIES],
      'no-restricted-syntax': ['error', ...BANNED_SYNTAX],
    },
  },
  {
    // 產品程式（src/）在 MAIN world 以外禁止對外連線
    files: ['src/**/*.{ts,tsx,js}'],
    ignores: ['src/content/main/**'],
    rules: {
      'no-restricted-globals': ['error', ...NETWORK_GLOBALS],
      // 同一條規則後者會覆蓋前者，所以要把共用的禁止屬性一起帶上
      'no-restricted-properties': ['error', ...BANNED_PROPERTIES, ...NETWORK_PROPERTIES],
    },
  },
  {
    files: ['**/*.cjs'],
    languageOptions: {
      sourceType: 'commonjs',
      globals: { require: 'readonly', module: 'writable', __dirname: 'readonly' },
    },
    rules: { '@typescript-eslint/no-require-imports': 'off' },
  },
);
