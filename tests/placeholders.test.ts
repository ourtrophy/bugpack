// @vitest-environment node
// 佔位符掃描器（T053）：暫存目錄驗證掃描範圍、行號、正斜線路徑；真實 repo 只印清單不斷言
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, relative } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import { findPlaceholders, isSameModule } from '../scripts/checkPlaceholders.ts';

let tempRoot = '';

afterEach(() => {
  if (tempRoot) rmSync(tempRoot, { recursive: true, force: true });
  tempRoot = '';
});

describe('findPlaceholders', () => {
  it('只掃指定範圍，回傳正確行號與正斜線路徑', () => {
    tempRoot = mkdtempSync(join(tmpdir(), 't053-ph-'));
    writeFileSync(
      join(tempRoot, 'README.md'),
      '# 標題\r\n\r\n回報信箱：TODO_REPORT_EMAIL\n\nrepo：TODO_REPO_URL/issues\n',
    );
    mkdirSync(join(tempRoot, 'src', 'shared'), { recursive: true });
    writeFileSync(
      join(tempRoot, 'src', 'shared', 'a.ts'),
      "const a = 1;\nexport const b = 'TODO_DONATE_KOFI_URL';\n",
    );
    // 非掃描路徑：不算
    mkdirSync(join(tempRoot, 'node_modules', 'pkg'), { recursive: true });
    writeFileSync(join(tempRoot, 'node_modules', 'pkg', 'index.js'), 'TODO_REPORT_EMAIL');
    mkdirSync(join(tempRoot, 'docs'), { recursive: true });
    writeFileSync(join(tempRoot, 'docs', 'architecture.md'), 'TODO_REPO_URL');
    // 小寫或非 TODO_ 開頭不算
    writeFileSync(join(tempRoot, 'LICENSE'), 'todo_x MY_TODO_X TODOX\n');

    const hits = findPlaceholders(tempRoot);
    expect(hits).toEqual([
      { file: 'README.md', line: 3, token: 'TODO_REPORT_EMAIL' },
      { file: 'README.md', line: 5, token: 'TODO_REPO_URL' },
      { file: 'src/shared/a.ts', line: 2, token: 'TODO_DONATE_KOFI_URL' },
    ]);
    for (const hit of hits) expect(hit.file).not.toContain('\\');
  });

  it('掃描 .github/workflows 與 docs/store，不存在的路徑略過', () => {
    tempRoot = mkdtempSync(join(tmpdir(), 't053-ph-'));
    mkdirSync(join(tempRoot, '.github', 'workflows'), { recursive: true });
    writeFileSync(
      join(tempRoot, '.github', 'workflows', 'pr.yml'),
      'body: 請寄到 TODO_REPORT_EMAIL\n',
    );
    mkdirSync(join(tempRoot, 'docs', 'store', 'zh'), { recursive: true });
    writeFileSync(
      join(tempRoot, 'docs', 'store', 'zh', 'listing.md'),
      '\n\nTODO_STORE_URL TODO_PRIVACY_URL\n',
    );

    expect(findPlaceholders(tempRoot)).toEqual([
      { file: '.github/workflows/pr.yml', line: 1, token: 'TODO_REPORT_EMAIL' },
      { file: 'docs/store/zh/listing.md', line: 3, token: 'TODO_STORE_URL' },
      { file: 'docs/store/zh/listing.md', line: 3, token: 'TODO_PRIVACY_URL' },
    ]);
  });

  it('空目錄回傳空陣列', () => {
    tempRoot = mkdtempSync(join(tmpdir(), 't053-ph-'));
    expect(findPlaceholders(tempRoot)).toEqual([]);
  });

  it('真實 repo：印出未填清單（未填是預期狀態，不斷言數量）', () => {
    const repoRoot = fileURLToPath(new URL('..', import.meta.url));
    const hits = findPlaceholders(repoRoot);
    console.warn(
      `[T053] 尚未填寫的佔位符 ${hits.length} 處：\n` +
        hits.map((hit) => `  ${hit.token}  ${hit.file}:${hit.line}`).join('\n'),
    );
    for (const hit of hits) expect(hit.file).not.toContain('\\');
  });

  it('同一行相同代號只算一筆，不同代號各算一筆（T064）', () => {
    tempRoot = mkdtempSync(join(tmpdir(), 't064-ph-'));
    writeFileSync(join(tempRoot, 'README.md'), 'x\nTODO_A TODO_A TODO_B\nTODO_A\n');

    expect(findPlaceholders(tempRoot)).toEqual([
      { file: 'README.md', line: 2, token: 'TODO_A' },
      { file: 'README.md', line: 2, token: 'TODO_B' },
      { file: 'README.md', line: 3, token: 'TODO_A' },
    ]);
  });
});

describe('isSameModule（T064）', () => {
  it('同一檔案用相對路徑與絕對路徑都判定為同一模組', () => {
    tempRoot = mkdtempSync(join(tmpdir(), 't064-same-'));
    const file = join(tempRoot, 'mod.ts');
    writeFileSync(file, '');
    const url = pathToFileURL(file).href;

    expect(isSameModule(file, url)).toBe(true);
    expect(isSameModule(relative(process.cwd(), file), url)).toBe(true);
  });

  it('經由 junction（或目錄 symlink）指到同一檔案也判定為同一模組', () => {
    tempRoot = mkdtempSync(join(tmpdir(), 't064-same-'));
    const realDir = join(tempRoot, 'real');
    mkdirSync(realDir);
    writeFileSync(join(realDir, 'mod.ts'), '');
    const linkDir = join(tempRoot, 'link');
    // Windows 建 junction（不需管理員權限）；其他平台 type 參數被忽略、建目錄 symlink
    symlinkSync(realDir, linkDir, 'junction');

    expect(isSameModule(join(linkDir, 'mod.ts'), pathToFileURL(join(realDir, 'mod.ts')).href)).toBe(
      true,
    );
  });

  it('不同檔案、不存在的路徑、undefined 都回 false 且不丟例外', () => {
    tempRoot = mkdtempSync(join(tmpdir(), 't064-same-'));
    const a = join(tempRoot, 'a.ts');
    const b = join(tempRoot, 'b.ts');
    writeFileSync(a, '');
    writeFileSync(b, '');
    const urlA = pathToFileURL(a).href;

    expect(isSameModule(b, urlA)).toBe(false);
    expect(isSameModule(join(tempRoot, 'missing.ts'), urlA)).toBe(false);
    expect(isSameModule(a, pathToFileURL(join(tempRoot, 'missing.ts')).href)).toBe(false);
    expect(isSameModule(undefined, urlA)).toBe(false);
  });
});
