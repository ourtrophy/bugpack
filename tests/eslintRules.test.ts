// 以 ESLint API 驗證專案自訂限制規則（使用真正的 eslint.config.js）
import { resolve } from 'node:path';
import { ESLint } from 'eslint';
import { describe, expect, it } from 'vitest';

const root = resolve(import.meta.dirname, '..');
const eslint = new ESLint({ cwd: root, overrideConfigFile: resolve(root, 'eslint.config.js') });

/** 回傳觸發的規則 id 清單 */
async function ruleIds(code: string, filePath: string): Promise<string[]> {
  const absPath = resolve(root, filePath);
  // 檔案被忽略（或沒有任何設定涵蓋）時規則不會跑，視為測試設定錯誤
  if (await eslint.isPathIgnored(absPath)) throw new Error(`檔案被忽略：${filePath}`);
  const [result] = await eslint.lintText(code, { filePath: absPath });
  if (!result) throw new Error('ESLint 沒有回傳結果');
  return result.messages.filter((m) => m.severity === 2).map((m) => m.ruleId ?? '(fatal)');
}

describe('對外連線限制', () => {
  it('src/core/x.ts 內 fetch 報錯', async () => {
    expect(await ruleIds("fetch('x');\n", 'src/core/x.ts')).toContain('no-restricted-globals');
  });

  it('src/content/main/x.ts 內 fetch 不報錯', async () => {
    expect(await ruleIds("fetch('x');\n", 'src/content/main/x.ts')).toEqual([]);
  });

  it('XMLHttpRequest、WebSocket、navigator.sendBeacon、window.fetch 在 main 以外報錯', async () => {
    const file = 'src/background/x.ts';
    expect(await ruleIds('new XMLHttpRequest();\n', file)).toContain('no-restricted-globals');
    expect(await ruleIds("new WebSocket('ws://x');\n", file)).toContain('no-restricted-globals');
    expect(await ruleIds("navigator.sendBeacon('x');\n", file)).toContain(
      'no-restricted-properties',
    );
    expect(await ruleIds("window.fetch('x');\n", file)).toContain('no-restricted-properties');
  });

  it('window.navigator.sendBeacon 報錯（不限 object 是 navigator）', async () => {
    expect(await ruleIds("window.navigator.sendBeacon('x');\n", 'src/background/x.ts')).toContain(
      'no-restricted-properties',
    );
  });
});

describe('危險 API', () => {
  it('el.innerHTML = s 報錯', async () => {
    const code = 'declare const el: HTMLElement;\ndeclare const s: string;\nel.innerHTML = s;\n';
    expect(await ruleIds(code, 'src/content/ui/x.ts')).toContain('no-restricted-properties');
  });

  it('innerHTML 在 src/content/main 也報錯（main 只放寬網路 API）', async () => {
    const code = 'declare const el: HTMLElement;\nel.innerHTML = "";\n';
    expect(await ruleIds(code, 'src/content/main/x.ts')).toContain('no-restricted-properties');
  });

  it('outerHTML、eval、new Function、dangerouslySetInnerHTML 報錯', async () => {
    const file = 'src/core/x.ts';
    expect(await ruleIds('declare const el: HTMLElement;\nel.outerHTML = "";\n', file)).toContain(
      'no-restricted-properties',
    );
    expect(await ruleIds("eval('1');\n", file)).toContain('no-eval');
    expect(await ruleIds("new Function('return 1');\n", file)).toContain('no-new-func');
    expect(
      await ruleIds('export const p = { dangerouslySetInnerHTML: { __html: "" } };\n', file),
    ).toContain('no-restricted-syntax');
  });

  it('chrome.storage.sync.get() 報錯，chrome.storage.local.get() 不報錯', async () => {
    const file = 'src/services/x.ts';
    expect(await ruleIds('chrome.storage.sync.get();\n', file)).toContain('no-restricted-syntax');
    expect(await ruleIds('chrome.storage.local.get();\n', file)).toEqual([]);
  });

  it("chrome['storage'].sync 報錯", async () => {
    expect(await ruleIds("chrome['storage'].sync.get();\n", 'src/services/x.ts')).toContain(
      'no-restricted-syntax',
    );
  });

  it('const { sync } = chrome.storage 報錯', async () => {
    expect(
      await ruleIds('export const { sync } = chrome.storage;\n', 'src/services/x.ts'),
    ).toContain('no-restricted-syntax');
  });

  it('const { storage } = chrome; storage.sync.get() 報錯', async () => {
    const code = 'const { storage } = chrome;\nstorage.sync.get();\n';
    expect(await ruleIds(code, 'src/services/x.ts')).toContain('no-restricted-properties');
  });

  it('const { storage: { sync } } = chrome 報錯', async () => {
    expect(
      await ruleIds('export const { storage: { sync } } = chrome;\n', 'src/services/x.ts'),
    ).toContain('no-restricted-syntax');
  });

  it('dangerouslySetInnerHTML 用字串 key 或屬性指派都報錯', async () => {
    const file = 'src/core/x.ts';
    expect(
      await ruleIds("export const p = { 'dangerouslySetInnerHTML': { __html: '' } };\n", file),
    ).toContain('no-restricted-syntax');
    expect(
      await ruleIds(
        "declare const props: Record<string, unknown>;\nprops.dangerouslySetInnerHTML = { __html: '' };\n",
        file,
      ),
    ).toContain('no-restricted-properties');
  });

  it('.tsx 中 JSX 屬性 dangerouslySetInnerHTML 報錯', async () => {
    const code = "export const A = () => <div dangerouslySetInnerHTML={{ __html: '' }} />;\n";
    expect(await ruleIds(code, 'src/content/ui/x.tsx')).toContain('no-restricted-syntax');
  });
});
