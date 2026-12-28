// @vitest-environment node
// 開源文件與自動關閉外部 PR 的 Action（T051；規格 8.1～8.3、architecture 第 9、17 節）
import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { buildManifest } from '../manifest.config.ts';

const root = resolve(import.meta.dirname, '..');

const DOC_FILES = ['LICENSE', 'README.md', 'PRIVACY.md', 'SECURITY.md', 'CONTRIBUTING.md'];
const WORKFLOW_FILE = '.github/workflows/close-external-prs.yml';

/** 已填或已移除、不可再出現的代號（T069：信箱、repo、隱私頁；T071：捐款兩項與商店網址） */
const FILLED_PLACEHOLDERS = [
  'TODO_REPORT_EMAIL',
  'TODO_REPO_URL',
  'TODO_PRIVACY_URL',
  'TODO_DONATE_PAYPAL_URL',
  'TODO_DONATE_KOFI_URL',
  'TODO_STORE_URL',
];
const KOFI_URL = 'https://ko-fi.com/ourtrophy';
const STORE_URL = 'https://chromewebstore.google.com/detail/gaifbecnagjokmbcpnikaepphoiegbha';
const REPORT_EMAIL = 'support@ourtrophy.net';

const NO_PR_SENTENCE =
  'This project does not accept pull requests, issues or feature requests. Forks are welcome (MIT).';

function read(file: string): string {
  return readFileSync(resolve(root, file), 'utf8');
}

describe('開源文件', () => {
  it.each(DOC_FILES)('%s 存在且非空', (file) => {
    expect(existsSync(resolve(root, file))).toBe(true);
    expect(read(file).trim().length).toBeGreaterThan(0);
  });

  it('LICENSE 是 MIT 全文', () => {
    const text = read('LICENSE');
    expect(text).toContain('MIT License');
    expect(text).toContain('Permission is hereby granted');
  });

  it('README 有不接受 PR 的說明與回報信箱', () => {
    const text = read('README.md');
    expect(text).toContain(NO_PR_SENTENCE);
    expect(text).toContain(REPORT_EMAIL);
  });

  it.each(['README.md', 'PRIVACY.md', 'SECURITY.md', 'CONTRIBUTING.md', WORKFLOW_FILE])(
    'T069：%s 含真實回報信箱',
    (file) => {
      expect(read(file)).toContain(REPORT_EMAIL);
    },
  );

  it('T069：README 含 repo 與隱私頁網址', () => {
    const text = read('README.md');
    expect(text).toContain('Source repository: https://github.com/ourtrophy/bugpack');
    expect(text).toContain('https://github.com/ourtrophy/bugpack/blob/main/PRIVACY.md');
  });

  it('T071／T073：README 含 Ko-fi 網址與商店網址（英中兩處），不含「即將上架」與 PayPal', () => {
    const text = read('README.md');
    expect(text).toContain(KOFI_URL);
    // 英文段落用 Markdown 連結、中文段落直接列網址，兩處都要有
    expect(text).toContain(`[Install BugPack](${STORE_URL})`);
    expect(text).toContain(`Chrome 線上應用程式商店：${STORE_URL}`);
    expect(text).not.toContain('Coming soon');
    expect(text).not.toContain('即將上架');
    expect(text).not.toMatch(/paypal/i);
  });
});

/** 依繁中標題把雙語文件切成 en、zh_TW 兩段；找不到標題就失敗，避免兩段都拿到整份而空轉 */
function splitLanguages(file: string, zhHeading: string): { en: string; zh: string } {
  const parts = read(file).split(`\n${zhHeading}\n`);
  expect(parts, `${file} 的「${zhHeading}」應該剛好出現一次`).toHaveLength(2);
  const [en = '', zh = ''] = parts;
  return { en, zh };
}

describe('T082：截圖揭露', () => {
  it.each([
    ['PRIVACY.md', '## 繁體中文'],
    ['README.md', '## 繁體中文說明'],
  ])('%s 的英文與繁中段落都提到截圖、不會自動遮蔽、可關閉', (file, zhHeading) => {
    const { en, zh } = splitLanguages(file, zhHeading);
    expect(en).toMatch(/screenshot of the visible area/i);
    expect(en).toMatch(/screenshots are not automatically redacted/i);
    expect(en).toMatch(/on by default/i);
    expect(zh).toMatch(/可見範圍的?截圖/);
    expect(zh).toMatch(/圖片不會自動遮蔽/);
    expect(zh).toMatch(/截圖（預設開啟，可在設定關閉）|這項功能預設開啟，可在設定關閉/);
  });

  it('權限維持 v1.0 的三項，PRIVACY 的英文與繁中段落都逐項說明', () => {
    const { permissions } = buildManifest('production');
    expect(permissions).toEqual(['activeTab', 'scripting', 'storage']);
    const { en, zh } = splitLanguages('PRIVACY.md', '## 繁體中文');
    for (const permission of permissions) {
      expect(en).toContain(`- **\`${permission}\`**:`);
      expect(zh).toContain(`- **\`${permission}\`**：`);
    }
  });

  // 商店草稿不在公開匯出的檔案內，公開 repo 跑測試時略過
  const disclosureFile = 'docs/store/data-disclosure.md';
  it.skipIf(!existsSync(resolve(root, disclosureFile)))(
    '商店揭露草稿的權限清單與正式版 manifest 完全一致',
    () => {
      const text = read(disclosureFile);
      const listed = (key: string): string[] => {
        const line = text.split('\n').find((l) => l.startsWith(`- \`${key}\`: `)) ?? '';
        return [...line.slice(line.indexOf(':')).matchAll(/`([^`]+)`/g)].map((m) => m[1] ?? '');
      };
      const manifest = buildManifest('production');
      expect(listed('permissions')).toEqual(manifest.permissions);
      expect(listed('host_permissions')).toEqual(manifest.host_permissions);
      expect(listed('optional_host_permissions')).toEqual(manifest.optional_host_permissions);
      // 每個權限都要有理由列
      for (const permission of manifest.permissions) expect(text).toContain(`| \`${permission}\` | `);
    },
  );
});

describe('close-external-prs workflow', () => {
  it('存在', () => {
    expect(existsSync(resolve(root, WORKFLOW_FILE))).toBe(true);
  });

  it('用 pull_request_target、權限最小化', () => {
    // 正向斷言先濾掉 # 註解行，避免只寫在註解裡也算通過
    const text = read(WORKFLOW_FILE)
      .split('\n')
      .filter((line) => !line.trimStart().startsWith('#'))
      .join('\n');
    expect(text).toContain('pull_request_target');
    expect(text).toContain('permissions: {}');
    expect(text).toContain('pull-requests: write');
  });

  it('不 checkout、不把 PR 標題／內文／head 內插進指令', () => {
    const text = read(WORKFLOW_FILE);
    expect(text).not.toContain('actions/checkout');
    expect(text).not.toContain('github.event.pull_request.title');
    expect(text).not.toContain('github.event.pull_request.body');
    expect(text).not.toContain('${{ github.event.pull_request.head');
  });
});

describe('佔位符', () => {
  it('T071：公開文件與 workflow 不含任何 TODO_ 字樣', () => {
    for (const file of [...DOC_FILES, WORKFLOW_FILE]) {
      const text = read(file);
      // 防空轉：每個檔案都要讀到內容，避免路徑錯誤時空轉
      expect(text.trim().length, file).toBeGreaterThan(0);
      expect(text, file).not.toMatch(/TODO_/);
    }
  });

  it.each([...DOC_FILES, WORKFLOW_FILE])('T069／T071：%s 不含已填或已移除的代號', (file) => {
    const text = read(file);
    for (const code of FILLED_PLACEHOLDERS) expect(text).not.toContain(code);
  });

  it('T069：workflow 不引用內部文件（architecture、規格）', () => {
    const text = read(WORKFLOW_FILE);
    expect(text).not.toContain('architecture');
    expect(text).not.toContain('規格');
  });
});
