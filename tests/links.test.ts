// T050／T071：links.ts 佔位符集中化與回報信件範本
import { describe, expect, it } from 'vitest';
import {
  DONATE_LINKS,
  ISSUES_URL,
  PRIVACY_URL,
  RAW_LINKS,
  REPO_URL,
  REPORT_EMAIL,
  RULES_SOURCE_URL,
  buildReportMailto,
  isPlaceholder,
} from '../src/shared/links.ts';

describe('isPlaceholder', () => {
  it('含 TODO_ 即為佔位符', () => {
    expect(isPlaceholder('TODO_REPO_URL')).toBe(true);
    expect(isPlaceholder('https://example.com/TODO_X')).toBe(true);
  });

  it('真值與空字串不是佔位符', () => {
    expect(isPlaceholder('https://example.com/privacy')).toBe(false);
    expect(isPlaceholder('a@example.com')).toBe(false);
    expect(isPlaceholder('')).toBe(false);
    expect(isPlaceholder('TODO')).toBe(false);
  });
});

describe('T071：全部已填（捐款只用 Ko-fi）時的匯出', () => {
  it('T071：RAW_LINKS 三項是真實值、捐款只有 Ko-fi 一筆真實網址', () => {
    expect(RAW_LINKS.repoUrl).toBe('https://github.com/ourtrophy/bugpack');
    expect(RAW_LINKS.privacyUrl).toBe('https://github.com/ourtrophy/bugpack/blob/main/PRIVACY.md');
    expect(RAW_LINKS.reportEmail).toBe('support@ourtrophy.net');
    expect(RAW_LINKS.donate).toHaveLength(1);
    expect(RAW_LINKS.donate.map((d) => d.label)).toEqual(['Ko-fi']);
    expect(RAW_LINKS.donate[0].url).toBe('https://ko-fi.com/ourtrophy');
    expect(isPlaceholder(RAW_LINKS.donate[0].url)).toBe(false);
  });

  it('T071：RAW_LINKS 不含 PayPal（不分大小寫）也不含 TODO_', () => {
    const serialized = JSON.stringify(RAW_LINKS);
    // 防空轉：序列化結果確實含有已知真值
    expect(serialized).toContain('https://ko-fi.com/ourtrophy');
    expect(serialized).not.toMatch(/paypal/i);
    expect(serialized).not.toContain('TODO_');
  });

  it('匯出是真實值，捐款為 Ko-fi 一筆（不會把 TODO_ 字串帶到畫面）', () => {
    expect(REPO_URL).toBe('https://github.com/ourtrophy/bugpack');
    expect(RULES_SOURCE_URL).toBe(
      'https://github.com/ourtrophy/bugpack/blob/HEAD/src/core/redactionRules.ts',
    );
    expect(PRIVACY_URL).toBe('https://github.com/ourtrophy/bugpack/blob/main/PRIVACY.md');
    expect(ISSUES_URL).toBe('mailto:support@ourtrophy.net');
    expect(DONATE_LINKS).toEqual([{ label: 'Ko-fi', url: 'https://ko-fi.com/ourtrophy' }]);
  });

  it('T063／T069：REPORT_EMAIL 是真實回報信箱', () => {
    expect(REPORT_EMAIL).toBe('support@ourtrophy.net');
  });
});

describe('buildReportMailto', () => {
  const href = buildReportMailto('a@example.com', { extVersion: '1.2.3', chromeVersion: '140' });
  const [head, query] = href.split('?');
  const params = Object.fromEntries(
    (query ?? '').split('&').map((pair) => {
      const i = pair.indexOf('=');
      return [pair.slice(0, i), pair.slice(i + 1)];
    }),
  );
  const body = decodeURIComponent(params.body ?? '');

  it('mailto 收件者與主旨「BugPack report」', () => {
    expect(head).toBe('mailto:a@example.com');
    expect(decodeURIComponent(params.subject ?? '')).toBe('BugPack report');
  });

  it('已編碼：不含未編碼的空白或換行，換行用 %0D%0A', () => {
    expect(href).not.toMatch(/[\s]/);
    expect(params.body).toContain('%0D%0A');
    expect(body.split('\r\n').length).toBeGreaterThanOrEqual(6);
  });

  it('內文含版本、網域（可刪）、四類、What happened 與勿貼機密提醒', () => {
    expect(body).toContain('Extension version: 1.2.3');
    expect(body).toContain('Chrome version: 140');
    expect(body).toContain('Site domain (optional, you may delete)');
    for (const category of ['Page broken', 'Missed redaction', 'Over-redaction', 'Other']) {
      expect(body).toContain(category);
    }
    expect(body).toContain('What happened');
    expect(body).toContain('Please do not paste real secrets, tokens or passwords.');
  });

  it('不附任何時間軸內容', () => {
    expect(body).not.toMatch(/timeline|console|network|request|BugPack Report \(/i);
  });

  it('版本取不到時省略值，仍是合法連結', () => {
    const bare = buildReportMailto('a@example.com', {});
    const bareBody = decodeURIComponent(bare.split('body=')[1] ?? '');
    expect(bareBody).toContain('Extension version: \r\n');
    expect(bareBody).not.toContain('undefined');
  });

  it('T063：收件者頭尾空白與換行會先 trim', () => {
    expect(buildReportMailto('  a@example.com \n', {}).startsWith('mailto:a@example.com?')).toBe(true);
  });
});
