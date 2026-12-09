// 全文中「算數」的遮蔽標籤位置（T009，技術長裁決 D003 第 9 項）：
// 抽屜高亮與上一處／下一處要和 redactionSummary 同一口徑——
// 只算已知種類（countRedactionTags 的 KNOWN_TAG_PATTERN），且不含 User Note 那一行。
// 備註裡使用者打的標籤字樣、未知種類的 `[REDACTED_*]` 一律當普通文字。
import { KNOWN_TAG_PATTERN } from './redactionRules.ts';

export interface TagSpan {
  start: number;
  end: number;
}

/**
 * formatMarkdown 的備註行開頭（oneLine 只把 \r\n、\r、\n 轉成字面 `\n`，所以備註一定在同一個 \n 之內）。
 * 不用正則的 `^`／`$`／`.`：JS 會把 U+2028／U+2029 當行尾，備註裡貼入這兩個字元時後半段會被誤判成備註以外（第 1 輪退件第 1 點）
 */
const NOTE_PREFIX = '- **User Note**: ';
const TIMELINE_HEADING = '\n### Timeline';

/** 備註行在全文中的範圍；只在 Timeline 之前的表頭找（網頁內容在 Timeline 之後，偽造不了） */
function noteRange(markdown: string): TagSpan | null {
  const timelineAt = markdown.indexOf(TIMELINE_HEADING);
  const headerEnd = timelineAt === -1 ? markdown.length : timelineAt;
  let start: number;
  if (markdown.startsWith(NOTE_PREFIX)) {
    start = 0;
  } else {
    const at = markdown.indexOf(`\n${NOTE_PREFIX}`);
    if (at === -1 || at >= headerEnd) return null;
    start = at + 1;
  }
  const lineEnd = markdown.indexOf('\n', start);
  const end = lineEnd === -1 || lineEnd > headerEnd ? headerEnd : lineEnd;
  return { start, end };
}

/** 依位置排序的已知種類標籤（排除備註行）；數量＝redactionSummary.totalRedacted */
export function findRedactionSpans(markdown: string): TagSpan[] {
  const note = noteRange(markdown);
  const spans: TagSpan[] = [];
  for (const match of markdown.matchAll(KNOWN_TAG_PATTERN)) {
    const start = match.index;
    const end = start + match[0].length;
    if (note && start >= note.start && end <= note.end) continue;
    spans.push({ start, end });
  }
  return spans;
}

/**
 * 全文切成「一般文字」與「標籤」交錯的片段：偶數位一般文字、奇數位標籤。
 * 片段串起來恆等於原文（pre.textContent === markdown）
 */
export function splitRedactionTags(markdown: string): string[] {
  const parts: string[] = [];
  let last = 0;
  for (const { start, end } of findRedactionSpans(markdown)) {
    parts.push(markdown.slice(last, start), markdown.slice(start, end));
    last = end;
  }
  parts.push(markdown.slice(last));
  return parts;
}
