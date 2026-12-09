// T030 防回歸：src/ 不准用 camelCase 寫 SVG 表現屬性。
// 本專案用 preact（非 compat），<svg strokeWidth={1.5}> 會原樣寫成 DOM 屬性 "strokeWidth"，瀏覽器不認，
// 筆畫退回 1px、方端。一律寫 kebab-case（'stroke-width'）。
import { readdirSync, readFileSync } from 'node:fs';
import { join, relative, resolve } from 'node:path';
import ts from 'typescript';
import { describe, expect, it } from 'vitest';

const repoRoot = resolve(import.meta.dirname, '..');
const srcDir = join(repoRoot, 'src');

/**
 * 禁用的 camelCase SVG 表現屬性。viewBox 是 SVG 規格本身的大小寫，不在此列；
 * clipPath 也不列：它同時是 SVG 元素名與 CSS style 物件的合法鍵
 */
const FORBIDDEN = [
  'strokeWidth',
  'strokeLinecap',
  'strokeLinejoin',
  'strokeOpacity',
  'strokeDasharray',
  'strokeDashoffset',
  'strokeMiterlimit',
  'fillRule',
  'fillOpacity',
  'clipRule',
  'stopColor',
  'stopOpacity',
] as const;

/**
 * 作為 JSX 屬性（strokeWidth= ）或物件鍵（strokeWidth: 、'strokeWidth': ）出現。
 * 前面不能是 . 或識別字字元：style.strokeWidth = … 這類 CSS 屬性存取不算
 */
const USAGE = new RegExp(`(?<![.\\w$])['"]?(${FORBIDDEN.join('|')})['"]?\\s*\\??\\s*[=:](?!=)`);

/** 驗收條件：最常見的四個名稱連註解都不准出現（rg 掃 src 要沒有結果） */
const ANYWHERE = /strokeWidth|strokeLinecap|strokeLinejoin|strokeOpacity/;

function listSources(dir: string): string[] {
  return readdirSync(dir, { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile() && /\.(ts|tsx)$/.test(entry.name))
    .map((entry) => join(entry.parentPath, entry.name));
}

/**
 * 用 TypeScript 剖析器找出所有註解區間（T036 第 3 輪）。
 * 手寫正則分不清字串、樣板字串、正規式字面值與 JSX 文字（例如 /^["'`]/、JSX 裡的 file://），
 * 改由剖析器決定：遞迴所有節點「含 token」（getChildren），收集每個節點前的 leading 與結尾後的 trailing 註解。
 * 走 token 才收得到「}」前面的註解，例如 JSX 的 {/* … *\/}、物件最後一個鍵之後的註解。
 * JSX 文字不是 trivia，但 getTrailingCommentRanges 從前一個 token 結尾往後掃時會把 JSX 文字裡的 // 當成註解，
 * 所以落在 JsxText 範圍內的區間一律丟掉
 */
function commentRanges(file: string, text: string): Array<{ pos: number; end: number }> {
  const kind = file.endsWith('.tsx') ? ts.ScriptKind.TSX : ts.ScriptKind.TS;
  const sourceFile = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true, kind);
  const ranges = new Map<number, number>();
  const jsxTexts: Array<{ pos: number; end: number }> = [];
  const add = (found: readonly ts.CommentRange[] | undefined) => {
    for (const range of found ?? []) ranges.set(range.pos, range.end);
  };
  const visit = (node: ts.Node) => {
    if (node.kind === ts.SyntaxKind.JsxText) {
      jsxTexts.push({ pos: node.getFullStart(), end: node.getEnd() });
      return;
    }
    add(ts.getLeadingCommentRanges(text, node.getFullStart()));
    add(ts.getTrailingCommentRanges(text, node.getEnd()));
    for (const child of node.getChildren(sourceFile)) visit(child);
  };
  visit(sourceFile);
  return [...ranges]
    .map(([pos, end]) => ({ pos, end }))
    .filter(({ pos }) => !jsxTexts.some((jsx) => pos >= jsx.pos && pos < jsx.end))
    .sort((a, b) => a.pos - b.pos);
}

/** 把註解換成空白（保留換行，行號不變），其餘原樣保留；索引是 UTF-16，和 slice 一致 */
function blankComments(file: string, text: string): string {
  let out = '';
  let cursor = 0;
  for (const { pos, end } of commentRanges(file, text)) {
    if (pos < cursor) continue;
    out += text.slice(cursor, pos) + text.slice(pos, end).replace(/[^\r\n]/g, ' ');
    cursor = end;
  }
  return out + text.slice(cursor);
}

/** 以 * 開頭的行一律當作區塊註解內文（相容既有反例：單獨一行、不在 /* 裡的「 * strokeWidth…」） */
function codeOf(line: string): string {
  return line.trim().startsWith('*') ? '' : line;
}

/** 去註解後的逐行程式碼（行數與原文相同） */
const codeLinesCache = new Map<string, string[]>();
function codeLines(file: string, text: string): string[] {
  const key = `${file}\0${text}`;
  let cached = codeLinesCache.get(key);
  if (!cached) {
    cached = blankComments(file, text).split(/\r?\n/).map(codeOf);
    codeLinesCache.set(key, cached);
  }
  return cached;
}

/** 掃一份原始碼，回傳「檔名:行號: 內容」（內容一律顯示原始行） */
function findViolations(file: string, text: string, pattern: RegExp, stripComments: boolean) {
  const hits: string[] = [];
  const lines = text.split(/\r?\n/);
  const targets = stripComments ? codeLines(file, text) : lines;
  targets.forEach((target, index) => {
    if (pattern.test(target)) hits.push(`${file}:${index + 1}: ${(lines[index] ?? '').trim()}`);
  });
  return hits;
}

const sources = listSources(srcDir).map((path) => ({
  file: relative(repoRoot, path).replaceAll('\\', '/'),
  text: readFileSync(path, 'utf8'),
}));

describe('SVG 表現屬性一律 kebab-case（T030）', () => {
  it('掃得到 src/ 底下的原始碼（含 icons.tsx、Drawer.tsx），測試沒有空轉', () => {
    const files = sources.map((source) => source.file);
    expect(files).toContain('src/content/ui/icons.tsx');
    expect(files).toContain('src/content/ui/Drawer.tsx');
    expect(sources.length).toBeGreaterThan(20);
  });

  it('src/ 沒有任何 camelCase SVG 屬性作為 JSX 屬性或物件鍵', () => {
    const hits = sources.flatMap(({ file, text }) => findViolations(file, text, USAGE, true));
    expect(hits, `請改成 kebab-case（例如 'stroke-width'）：\n${hits.join('\n')}`).toEqual([]);
  });

  it('src/ 連註解都沒有 strokeWidth／strokeLinecap／strokeLinejoin／strokeOpacity', () => {
    const hits = sources.flatMap(({ file, text }) => findViolations(file, text, ANYWHERE, false));
    expect(hits, hits.join('\n')).toEqual([]);
  });

  it.each([
    ['JSX 屬性', '<svg {...ICON_BASE} strokeWidth={1.75}>'],
    ['JSX 字串屬性', '<circle cx="8" strokeOpacity="0.25" />'],
    ['物件鍵', '  strokeLinecap: \'round\','],
    ['加引號的物件鍵', "  'fillRule': 'evenodd',"],
    ['型別的選用鍵', '  stopColor?: string;'],
  ])('正則抓得到：%s', (_label, line) => {
    expect(findViolations('x.tsx', line, USAGE, true)).toEqual([`x.tsx:1: ${line.trim()}`]);
  });

  it.each([
    ['kebab-case', "  'stroke-width': 1.5,"],
    ['viewBox', "  viewBox: '0 0 16 16',"],
    ['CSS 屬性存取', 'el.style.strokeWidth = "2px";'],
    ['比較', 'if (style.fillOpacity === "1") {}'],
    ['整行註解', '// 以前寫 strokeWidth: 1.5'],
    ['區塊註解', ' * strokeWidth: 1.5 會被忽略'],
  ])('正則不誤判：%s', (_label, line) => {
    expect(findViolations('x.tsx', line, USAGE, true)).toEqual([]);
  });

  // T036：行首區塊註解後面接的程式碼也要抓
  it.each([
    ['區塊註解後接物件鍵', '/* a */ strokeWidth: 1'],
    ['兩個區塊註解後接 JSX 屬性', '/* a */ /* b */ <path strokeLinecap="round" />'],
  ])('正則抓得到（T036）：%s', (_label, line) => {
    expect(findViolations('x.tsx', line, USAGE, true)).toEqual([`x.tsx:1: ${line.trim()}`]);
  });

  it('正則不誤判（T036）：跨行區塊註解內的 strokeWidth', () => {
    const text = ['const a = 1; /* 以前寫', '  strokeWidth: 1.5,', '  再改 */ const b = 2;'].join('\n');
    expect(findViolations('x.tsx', text, USAGE, true)).toEqual([]);
  });

  // T036 第 2 輪：// 註解或字串裡的「/*」不是區塊註解開頭，後面的程式碼照樣要掃
  // （最後接一段真的區塊註解：誤判時會從第 1 行一路吞到它的「*\/」）
  const LATER_BLOCK = '/** 之後的說明 */';
  it.each([
    ['// 註解含 /* 後接程式碼', ['// 路徑一律改成 /*', 'const s = {', '  strokeWidth: 1.5,', '};']],
    ['字串含 /* 後接程式碼', ["const glob = 'src/*/*.json';", 'const s = {', '  strokeWidth: 1.5,', '};']],
    ['樣板字串含 /* 後接程式碼', ['const p = `${host}/*`;', 'const s = {', '  strokeWidth: 1.5,', '};']],
  ])('正則抓得到（T036）：%s', (_label, lines) => {
    expect(findViolations('x.tsx', [...lines, LATER_BLOCK].join('\n'), USAGE, true)).toEqual([
      'x.tsx:3: strokeWidth: 1.5,',
    ]);
  });

  it('src/ 每個檔案去註解後沒有程式碼行被吞掉（T036）', () => {
    // 逐行規則（不看跨行狀態）認定是程式碼的行，去註解後不該變成空白；
    // 只有沒以 * 開頭的跨行區塊註解內文會在這裡出現，現行 src 沒有這種寫法
    const lost = sources.flatMap(({ file, text }) => {
      const code = codeLines(file, text);
      return text.split(/\r?\n/).flatMap((line, index) => {
        const trimmed = line.trim();
        const isCommentLine = ['/*', '//', '*'].some((prefix) => trimmed.startsWith(prefix));
        const lineCode = isCommentLine ? '' : trimmed;
        return lineCode !== '' && (code[index] ?? '').trim() === ''
          ? [`${file}:${index + 1}: ${trimmed}`]
          : [];
      });
    });
    expect(lost, lost.join('\n')).toEqual([]);
    // Gemini 第 1 輪實測被吞掉的三檔，確定有在掃描清單內
    const files = sources.map((source) => source.file);
    for (const file of ['src/options/DomainSection.tsx', 'src/core/matchPattern.ts', 'src/dev/i18nShim.ts']) {
      expect(files).toContain(file);
    }
  });

  // T036 第 3 輪：手寫正則在現行 src 錯位的實際位置
  it('src/core/redactor.ts 的 JSDoc 都被清空（正規式 /^["\'`]/ 不會讓後面的註解狀態翻轉）', () => {
    const source = sources.find(({ file }) => file === 'src/core/redactor.ts');
    expect(source).toBeDefined();
    const { file, text } = source as { file: string; text: string };
    const blanked = blankComments(file, text).split(/\r?\n/);
    const docLines = text
      .split(/\r?\n/)
      .flatMap((line, index) => (line.trim().startsWith('/**') ? [index] : []));
    expect(docLines.length).toBeGreaterThan(10);
    const left = docLines.filter((index) => (blanked[index] ?? '').trim() !== '');
    expect(left.map((index) => `${file}:${index + 1}`)).toEqual([]);
    // 正規式本身不是註解，要原樣保留
    expect(text).toContain('/^["\'`]/');
    expect(blankComments(file, text)).toContain('/^["\'`]/');
  });

  it('src/ 裡含 :// 的程式碼行（正規式、JSX 文字）不被截斷', () => {
    const expectKept = (file: string, needle: string) => {
      const source = sources.find((entry) => entry.file === file);
      expect(source, file).toBeDefined();
      const { text } = source as { file: string; text: string };
      const lines = text.split(/\r?\n/);
      const code = codeLines(file, text);
      const indexes = lines.flatMap((line, index) => (line.includes(needle) ? [index] : []));
      expect(indexes.length, `${file} 找不到 ${needle}`).toBeGreaterThan(0);
      for (const index of indexes) expect(code[index], `${file}:${index + 1}`).toBe(lines[index]);
    };
    expectKept('src/core/matchPattern.ts', ':\\/\\//i.exec(raw);');
    expectKept('src/popup/Popup.tsx', '>file://</code>');
    expectKept('src/popup/Popup.tsx', '>chrome://</code>');
  });

  it.each([
    [
      '正規式含反引號，後接 JSDoc（不抓）與真的屬性（抓）',
      // 最後一行的樣板字串：手寫正則會把正規式裡的反引號和它配成一對，中間整段當字串
      [
        'const QUOTE = /^["\'`]/;',
        '/** strokeWidth: 1 */',
        'const s = {',
        '  strokeWidth: 1,',
        '};',
        'const label = `${QUOTE.source}`;',
      ],
      ['x.tsx:4: strokeWidth: 1,'],
    ],
    [
      '字串含 " //" 同行後接屬性',
      ["const s = { url: 'a //b', strokeWidth: 1 };"],
      ["x.tsx:1: const s = { url: 'a //b', strokeWidth: 1 };"],
    ],
    [
      'JSX 文字 file:// 同行後接屬性',
      ['const el = <p>開啟 file:// 網址 <svg strokeWidth={1} /></p>;'],
      ['x.tsx:1: const el = <p>開啟 file:// 網址 <svg strokeWidth={1} /></p>;'],
    ],
    [
      'JSX 文字以 // 開頭後接屬性',
      ['const el = <p> // 不是註解 <svg strokeWidth={1} /></p>;'],
      ['x.tsx:1: const el = <p> // 不是註解 <svg strokeWidth={1} /></p>;'],
    ],
    [
      'JSX 的 {/* */} 註解不抓',
      ['const el = (', '  <p>', '    {/* strokeWidth: 1 */}', '  </p>', ');'],
      [],
    ],
  ])('剖析器去註解（T036 第 3 輪）：%s', (_label, lines, expected) => {
    expect(findViolations('x.tsx', lines.join('\n'), USAGE, true)).toEqual(expected);
  });

  it('區塊註解換掉後行號不變，訊息列出原始行（T036）', () => {
    const text = ['/*', ' * 說明', ' */', 'const s = {', '  /* x */ strokeWidth: 1.5,', '};'].join('\n');
    expect(findViolations('x.tsx', text, USAGE, true)).toEqual(['x.tsx:5: /* x */ strokeWidth: 1.5,']);
  });
});
