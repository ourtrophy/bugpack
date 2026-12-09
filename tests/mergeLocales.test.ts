// 語系合併（vite-plugins/mergeLocales.ts）：重複鍵、鍵集合、placeholders 檢查與正常合併
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  mergeLocales,
  readLocaleSources,
  serializeMessages,
  sortLocaleFiles,
  type LocaleMessages,
  type LocaleSource,
} from '../vite-plugins/mergeLocales.ts';
import { installI18nShim, normalizeShimLocale, shimGetMessage } from '../src/dev/i18nShim.ts';

const root = resolve(import.meta.dirname, '..');

const withCount = (message: string) => ({
  message,
  placeholders: { count: { content: '$1', example: '3' } },
});

function sources(): Record<string, LocaleSource[]> {
  return {
    en: [
      { file: 'common.json', messages: { extName: { message: 'BugPack' } } },
      {
        file: 'drawer.json',
        messages: { drawerClose: { message: 'Close' }, drawerLast: withCount('Last $count$ s') },
      },
    ],
    zh_TW: [
      { file: 'common.json', messages: { extName: { message: 'BugPack' } } },
      {
        file: 'drawer.json',
        messages: { drawerClose: { message: '關閉' }, drawerLast: withCount('最近 $count$ 秒') },
      },
    ],
  };
}

describe('mergeLocales', () => {
  it('正常情況：各語系依檔案順序合併成一張表', () => {
    const merged = mergeLocales(sources());
    expect(Object.keys(merged).sort()).toEqual(['en', 'zh_TW']);
    expect(Object.keys(merged.en ?? {})).toEqual(['extName', 'drawerClose', 'drawerLast']);
    expect(merged.zh_TW?.drawerClose).toEqual({ message: '關閉' });
    expect(merged.zh_TW?.drawerLast?.placeholders?.count?.content).toBe('$1');
  });

  it('同一語系內不同檔案有重複鍵 → 丟錯，訊息含鍵名與兩個檔名', () => {
    const input = sources();
    input.en?.push({ file: 'popup.json', messages: { drawerClose: { message: 'Dup' } } });
    input.zh_TW?.push({ file: 'popup.json', messages: { drawerClose: { message: '重複' } } });
    expect(() => mergeLocales(input)).toThrow(/重複鍵 "drawerClose".*drawer\.json.*popup\.json/);
  });

  it('zh_TW 少一個鍵 → 丟錯，訊息含缺少的鍵名', () => {
    const input = sources();
    input.zh_TW![1] = {
      file: 'drawer.json',
      messages: { drawerLast: withCount('最近 $count$ 秒') },
    };
    expect(() => mergeLocales(input)).toThrow(/\[zh_TW\] 缺少鍵：drawerClose/);
  });

  it('zh_TW 多一個 en 沒有的鍵 → 丟錯', () => {
    const input = sources();
    input.zh_TW?.push({ file: 'popup.json', messages: { popupOnly: { message: '只有中文' } } });
    expect(() => mergeLocales(input)).toThrow(/popupOnly/);
  });

  it('placeholders 不一致（少了 placeholders）→ 丟錯，訊息含鍵名', () => {
    const input = sources();
    input.zh_TW![1] = {
      file: 'drawer.json',
      messages: { drawerClose: { message: '關閉' }, drawerLast: { message: '最近 $count$ 秒' } },
    };
    expect(() => mergeLocales(input)).toThrow(/"drawerLast" 的 placeholders/);
  });

  it('placeholders 不一致（名稱或 content 不同）→ 丟錯；只差 example 不算', () => {
    const renamed = sources();
    renamed.zh_TW![1]!.messages.drawerLast = {
      message: '最近 $n$ 秒',
      placeholders: { n: { content: '$1' } },
    };
    expect(() => mergeLocales(renamed)).toThrow(/drawerLast/);

    const content = sources();
    content.zh_TW![1]!.messages.drawerLast = {
      message: '最近 $count$ 秒',
      placeholders: { count: { content: '$2' } },
    };
    expect(() => mergeLocales(content)).toThrow(/drawerLast/);

    const example = sources();
    example.zh_TW![1]!.messages.drawerLast = {
      message: '最近 $count$ 秒',
      placeholders: { count: { content: '$1', example: '9' } },
    };
    expect(() => mergeLocales(example)).not.toThrow();
  });

  it('同一語系內只差大小寫的重複鍵 → 丟錯（chrome.i18n 鍵不分大小寫）', () => {
    const input = sources();
    input.en?.push({ file: 'popup.json', messages: { DrawerClose: { message: 'Dup' } } });
    input.zh_TW?.push({ file: 'popup.json', messages: { DrawerClose: { message: '重複' } } });
    expect(() => mergeLocales(input)).toThrow(
      /\[en\] 重複鍵（只差大小寫）"drawerClose" 與 "DrawerClose"/,
    );
  });

  it('同一檔案內只差大小寫的鍵也擋', () => {
    const input = sources();
    input.en![0]!.messages.EXTNAME = { message: 'Dup' };
    input.zh_TW![0]!.messages.EXTNAME = { message: 'Dup' };
    expect(() => mergeLocales(input)).toThrow(/只差大小寫.*EXTNAME/);
  });

  it('鍵名與 Object 原型屬性同名（constructor）也能正確比對鍵集合', () => {
    const input = sources();
    input.en?.push({ file: 'popup.json', messages: { constructor: { message: 'C' } } });
    expect(() => mergeLocales(input)).toThrow(/\[zh_TW\] 缺少鍵：constructor/);
  });

  it('message 用到 $name$ 卻沒宣告 placeholders → 丟錯，訊息含鍵名', () => {
    const input = sources();
    input.en![1]!.messages.drawerOops = { message: 'Got $count$' };
    input.zh_TW![1]!.messages.drawerOops = { message: '共 $count$' };
    expect(() => mergeLocales(input)).toThrow(/\[en\] 鍵 "drawerOops".*\$name\$/);
  });

  it('宣告了 placeholders 但 message 沒用到 → 丟錯', () => {
    const input = sources();
    input.en![1]!.messages.drawerOops = withCount('Nothing here');
    input.zh_TW![1]!.messages.drawerOops = withCount('最近 $count$ 秒');
    expect(() => mergeLocales(input)).toThrow(/\[en\] 鍵 "drawerOops"/);
  });

  it('$name$ 與 placeholders 只差大小寫 → 視為一致', () => {
    const input = sources();
    input.en![1]!.messages.drawerOk = withCount('Got $COUNT$');
    input.zh_TW![1]!.messages.drawerOk = withCount('共 $Count$');
    expect(() => mergeLocales(input)).not.toThrow();
  });

  // T025：chrome.i18n 的 `$$` 是字面 `$`，不是 placeholder 的開頭
  it('$$abc$ 不被當成 placeholder（不丟錯）', () => {
    const input = sources();
    input.en![1]!.messages.drawerPrice = { message: 'Costs $$abc$ today' };
    input.zh_TW![1]!.messages.drawerPrice = { message: '價格 $$abc$' };
    expect(() => mergeLocales(input)).not.toThrow();
  });

  it('$$$name$ 仍算 placeholder name：沒宣告就丟錯，宣告了就通過', () => {
    const missing = sources();
    missing.en![1]!.messages.drawerPrice = { message: 'Costs $$$count$' };
    missing.zh_TW![1]!.messages.drawerPrice = { message: '價格 $$$count$' };
    expect(() => mergeLocales(missing)).toThrow(/\[en\] 鍵 "drawerPrice".*count/);

    const declared = sources();
    declared.en![1]!.messages.drawerPrice = withCount('Costs $$$count$');
    declared.zh_TW![1]!.messages.drawerPrice = withCount('價格 $$$count$');
    expect(() => mergeLocales(declared)).not.toThrow();
  });

  it('$$ 之後的 $name$ 仍要宣告；$$ 與 $name$ 混用也能正確切開', () => {
    const input = sources();
    input.en![1]!.messages.drawerMix = withCount('$$off$ $count$ left, $$$$');
    input.zh_TW![1]!.messages.drawerMix = withCount('$$ 折扣，剩 $count$');
    expect(() => mergeLocales(input)).not.toThrow();
  });

  it('缺少基準語系 en → 丟錯', () => {
    const input = sources();
    delete input.en;
    expect(() => mergeLocales(input)).toThrow(/缺少基準語系 en/);
  });

  it('sortLocaleFiles：common.json 最前，其餘依檔名排序', () => {
    expect(sortLocaleFiles(['welcome.json', 'drawer.json', 'common.json', 'popup.json'])).toEqual([
      'common.json',
      'drawer.json',
      'popup.json',
      'welcome.json',
    ]);
  });
});

describe('專案的 src/locales', () => {
  const merged = mergeLocales(readLocaleSources(resolve(root, 'src/locales')));

  it('en 與 zh_TW 都能合併且鍵集合相同', () => {
    expect(Object.keys(merged).sort()).toEqual(['en', 'zh_TW']);
    expect(Object.keys(merged.zh_TW ?? {}).sort()).toEqual(Object.keys(merged.en ?? {}).sort());
  });

  it('en 保留遷移前 _locales/en/messages.json 的每個鍵且內容完全相同（允許後續卡新增鍵）', () => {
    const before = JSON.parse(
      readFileSync(resolve(root, 'tests/fixtures/messages.en.pre-t016.json'), 'utf8'),
    ) as LocaleMessages;
    const en = merged.en ?? {};
    expect(Object.keys(before).length).toBeGreaterThan(0);
    for (const [key, entry] of Object.entries(before)) {
      expect(Object.hasOwn(en, key), `缺少遷移前的鍵 ${key}`).toBe(true);
      expect(en[key], `鍵 ${key} 內容與遷移前不同`).toEqual(entry);
    }
  });

  it('輸出格式：serializeMessages 為 2 空白縮排＋結尾換行', () => {
    expect(serializeMessages({ a: { message: 'x' } })).toBe(
      '{\n  "a": {\n    "message": "x"\n  }\n}\n',
    );
  });

  it('zh_TW 每個字串都已翻譯（非空）', () => {
    const empty = Object.entries(merged.zh_TW ?? {})
      .filter(([, entry]) => entry.message.trim() === '')
      .map(([key]) => key);
    expect(empty).toEqual([]);
  });
});

describe('i18nShim 語言切換', () => {
  let restore: (() => void) | undefined;
  afterEach(() => restore?.());

  it('預設 en；指定 zh_TW 時回傳繁中字串（含 placeholder 代換）', () => {
    restore = installI18nShim();
    expect(shimGetMessage('drawerCopy')).toBe('Copy for AI');
    restore();
    restore = installI18nShim('zh_TW');
    expect(shimGetMessage('drawerCopy')).toBe('複製給 AI');
    expect(shimGetMessage('drawerLastSeconds', '15')).toBe('最近 15 秒');
  });

  it('接受連字號寫法 zh-TW', () => {
    restore = installI18nShim('zh-TW');
    expect(shimGetMessage('drawerViewFullText')).toBe('檢視全文');
    expect(normalizeShimLocale('zh-TW')).toBe('zh_TW');
    expect(normalizeShimLocale('zh_TW')).toBe('zh_TW');
    expect(normalizeShimLocale(null)).toBe('en');
  });

  it('不支援的語言退回 en', () => {
    restore = installI18nShim('zh_CN');
    expect(shimGetMessage('drawerViewFullText')).toBe('View full text');
  });
});
