// core/matchPattern：使用者輸入 → match pattern、過寬擋下、網址比對
import { describe, expect, it } from 'vitest';
import {
  isValidDashcamPattern,
  normalizeDomainInput,
  urlMatchesPattern,
} from '../src/core/matchPattern.ts';

describe('isValidDashcamPattern', () => {
  it.each([
    '*://localhost/*',
    '*://127.0.0.1/*',
    '*://[::1]/*',
    'https://*.example.com/*',
    'http://host.docker.internal/*',
    'https://staging.example.com/app/*',
  ])('%s → 合法', (pattern) => {
    expect(isValidDashcamPattern(pattern)).toBe(true);
  });

  it.each([
    '*://*/*',
    'https://*/*',
    'https://*.com/*',
    'https://com/*',
    '<all_urls>',
    'https://[zz::1]/*',
    'https://[::1]:3000/*',
    'https://[0:0::1]/*',
    'https://example.com:8080/*',
    'https://user@example.com/*',
    'ftp://example.com/*',
    'https://example.com',
    'https://Example.com/*',
    'https://example.com./*',
    'https://192.168.01.1/*',
    'https://*./*',
    'https://exa mple.com/*',
  ])('%s → 不合法', (pattern) => {
    expect(isValidDashcamPattern(pattern)).toBe(false);
  });
});

const HTTPS_ONLY = { includeHttp: false };
const WITH_HTTP = { includeHttp: true };

describe('normalizeDomainInput：可接受的輸入', () => {
  it('staging.example.com：沒寫協定預設 https，includeHttp 時多一個 http', () => {
    expect(normalizeDomainInput('staging.example.com', HTTPS_ONLY)).toEqual({
      ok: true,
      patterns: ['https://staging.example.com/*'],
    });
    expect(normalizeDomainInput('staging.example.com', WITH_HTTP)).toEqual({
      ok: true,
      patterns: ['https://staging.example.com/*', 'http://staging.example.com/*'],
    });
  });

  it('https://staging.example.com/login：路徑改成 /*', () => {
    expect(normalizeDomainInput('https://staging.example.com/login', HTTPS_ONLY)).toEqual({
      ok: true,
      patterns: ['https://staging.example.com/*'],
    });
    expect(normalizeDomainInput('  HTTPS://Staging.Example.com/login?x=1#top ', HTTPS_ONLY)).toEqual({
      ok: true,
      patterns: ['https://staging.example.com/*'],
    });
  });

  it('*.example.com：子網域萬用字元保留', () => {
    expect(normalizeDomainInput('*.example.com', HTTPS_ONLY)).toEqual({
      ok: true,
      patterns: ['https://*.example.com/*'],
    });
  });

  it('http://myapp.test:8080：有寫協定只用該協定，埠號不放進 pattern；includeHttp 補 https', () => {
    expect(normalizeDomainInput('http://myapp.test:8080', HTTPS_ONLY)).toEqual({
      ok: true,
      patterns: ['http://myapp.test/*'],
    });
    expect(normalizeDomainInput('http://myapp.test:8080', WITH_HTTP)).toEqual({
      ok: true,
      patterns: ['http://myapp.test/*', 'https://myapp.test/*'],
    });
  });

  it('192.168.1.20：IPv4', () => {
    expect(normalizeDomainInput('192.168.1.20', WITH_HTTP)).toEqual({
      ok: true,
      patterns: ['https://192.168.1.20/*', 'http://192.168.1.20/*'],
    });
  });

  it('host.docker.internal', () => {
    expect(normalizeDomainInput('host.docker.internal', HTTPS_ONLY)).toEqual({
      ok: true,
      patterns: ['https://host.docker.internal/*'],
    });
  });

  it('[::1]:3000：IPv6 字面值，埠號不放進 pattern', () => {
    expect(normalizeDomainInput('[::1]:3000', WITH_HTTP)).toEqual({
      ok: true,
      patterns: ['https://[::1]/*', 'http://[::1]/*'],
    });
  });

  it('localhost 是唯一允許的單一標籤主機；*:// 協定照用', () => {
    expect(normalizeDomainInput('localhost:5173', HTTPS_ONLY)).toEqual({
      ok: true,
      patterns: ['https://localhost/*'],
    });
    expect(normalizeDomainInput('*://dev.example.com/app', WITH_HTTP)).toEqual({
      ok: true,
      patterns: ['*://dev.example.com/*'],
    });
  });
});

describe('normalizeDomainInput：拒絕的輸入', () => {
  it.each(['*', '*.*', '*.com', '*.dev', '*://*/*', '<all_urls>', 'com', 'https://com/', '*.*.com'])(
    '%s → tooBroad',
    (input) => {
      expect(normalizeDomainInput(input, WITH_HTTP)).toEqual({ ok: false, reason: 'tooBroad' });
    },
  );

  it.each(['', '   '])('空白 %j → empty', (input) => {
    expect(normalizeDomainInput(input, HTTPS_ONLY)).toEqual({ ok: false, reason: 'empty' });
  });

  it.each([
    'ftp://example.com',
    'file:///etc/passwd',
    'exa mple.com',
    'foo.*.com',
    'user@example.com',
    'example.com:99999',
    '999.1.1.1',
    '[zz::1]',
    'https://',
    '-bad-.example.com',
    '192.168.01.1',
    'https://*./*',
    '*.',
  ])('%s → invalid', (input) => {
    expect(normalizeDomainInput(input, HTTPS_ONLY)).toEqual({ ok: false, reason: 'invalid' });
  });
});

describe('urlMatchesPattern', () => {
  it('埠號：pattern 不帶埠會比對所有埠；pattern 帶埠也忽略', () => {
    expect(urlMatchesPattern('http://localhost:3000/app', '*://localhost/*')).toBe(true);
    expect(urlMatchesPattern('http://localhost:8080/', 'http://localhost:3000/*')).toBe(true);
    expect(urlMatchesPattern('http://localhost.evil.com:3000/', '*://localhost/*')).toBe(false);
    expect(urlMatchesPattern('http://127.0.0.2:3000/', '*://127.0.0.1/*')).toBe(false);
  });

  it('子網域：*.example.com 符合自己與子網域，不符合相似網域', () => {
    expect(urlMatchesPattern('https://a.example.com/x', 'https://*.example.com/*')).toBe(true);
    expect(urlMatchesPattern('https://example.com/', 'https://*.example.com/*')).toBe(true);
    expect(urlMatchesPattern('https://a.b.example.com/', 'https://*.example.com/*')).toBe(true);
    expect(urlMatchesPattern('https://badexample.com/', 'https://*.example.com/*')).toBe(false);
    expect(urlMatchesPattern('https://example.com.evil.org/', 'https://*.example.com/*')).toBe(false);
  });

  it('[::1]：IPv6 字面值', () => {
    expect(urlMatchesPattern('http://[::1]:3000/', '*://[::1]/*')).toBe(true);
    expect(urlMatchesPattern('http://[0:0:0:0:0:0:0:1]/', '*://[::1]/*')).toBe(true);
    expect(urlMatchesPattern('http://[::2]/', '*://[::1]/*')).toBe(false);
    expect(urlMatchesPattern('http://localhost/', '*://[::1]/*')).toBe(false);
  });

  it('*://：符合 http 與 https，不符合其他協定；指定協定時只認該協定', () => {
    expect(urlMatchesPattern('http://dev.example.com/', '*://dev.example.com/*')).toBe(true);
    expect(urlMatchesPattern('https://dev.example.com/', '*://dev.example.com/*')).toBe(true);
    expect(urlMatchesPattern('ftp://dev.example.com/', '*://dev.example.com/*')).toBe(false);
    expect(urlMatchesPattern('file:///dev.example.com/', '*://*/*')).toBe(false);
    expect(urlMatchesPattern('http://dev.example.com/', 'https://dev.example.com/*')).toBe(false);
  });

  it('路徑比對、<all_urls>、壞輸入', () => {
    expect(urlMatchesPattern('https://a.com/app/x?y=1', 'https://a.com/app/*')).toBe(true);
    expect(urlMatchesPattern('https://a.com/other', 'https://a.com/app/*')).toBe(false);
    expect(urlMatchesPattern('https://a.com/', '<all_urls>')).toBe(true);
    expect(urlMatchesPattern('https://a.com/', '  <all_urls> ')).toBe(true);
    expect(urlMatchesPattern('not a url', '*://*/*')).toBe(false);
    expect(urlMatchesPattern('https://a.com/', 'garbage')).toBe(false);
  });
});
