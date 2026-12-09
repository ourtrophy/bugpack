// noiseFilter：只濾成功的靜態資源與追蹤請求，失敗請求一律保留
import { describe, expect, it } from 'vitest';
import { isStaticAssetUrl, isTrackingUrl, shouldDrop } from '../src/core/noiseFilter.ts';
import type { NetworkEvent, TimelineEvent } from '../src/types/index.ts';

function net(url: string, status: number, isFailed = status >= 400 || status === 0): NetworkEvent {
  return {
    id: 'n',
    type: 'network',
    timestamp: 0,
    method: 'GET',
    url,
    status,
    durationMs: 1,
    isFailed,
  };
}

describe('shouldDrop', () => {
  it('成功的 /app.js 被濾', () => {
    expect(shouldDrop(net('/app.js', 200))).toBe(true);
  });

  it('成功的 google-analytics.com 被濾', () => {
    expect(shouldDrop(net('https://www.google-analytics.com/g/collect?v=2', 200))).toBe(true);
    expect(shouldDrop(net('https://google-analytics.com/collect', 204))).toBe(true);
  });

  it('失敗的 /app.js（404）保留', () => {
    expect(shouldDrop(net('/app.js', 404))).toBe(false);
  });

  it('失敗的追蹤請求與網路錯誤也保留', () => {
    expect(shouldDrop(net('https://www.google-analytics.com/collect', 500))).toBe(false);
    expect(shouldDrop(net('https://www.googletagmanager.com/gtm.js', 0))).toBe(false);
  });

  it('成功的 API 請求保留', () => {
    expect(shouldDrop(net('/api/users', 200))).toBe(false);
    expect(shouldDrop(net('http://localhost:3000/graphql', 200))).toBe(false);
    // 查詢字串裡的 .js 不算靜態資源
    expect(shouldDrop(net('/api/load?file=a.js', 200))).toBe(false);
  });

  it('isFailed 為 true 的 200（GraphQL 錯誤）保留', () => {
    expect(shouldDrop(net('/static/app.js', 200, true))).toBe(false);
  });

  it('非網路事件一律保留', () => {
    const consoleEvent: TimelineEvent = {
      id: 'c',
      type: 'console',
      timestamp: 0,
      level: 'error',
      message: 'x /app.js',
      count: 1,
    };
    expect(shouldDrop(consoleEvent)).toBe(false);
  });
});

describe('isStaticAssetUrl', () => {
  it.each([
    '/app.js',
    '/main.css',
    '/logo.PNG',
    '/a/b/photo.jpg?v=3',
    '/font.woff2',
    '/font.woff',
    '/font.ttf',
    '/favicon.ico',
    '/app.js.map',
    '/icon.svg',
    '/pic.webp',
    '/anim.gif',
    '/clip.mp4',
    'https://cdn.example.com/x.js#hash',
  ])('%s 是靜態資源', (url) => {
    expect(isStaticAssetUrl(url)).toBe(true);
  });

  it.each(['/api/users', '/api/v1.2/items', '/', '/download?name=a.png', '/jsonp'])(
    '%s 不是靜態資源',
    (url) => {
      expect(isStaticAssetUrl(url)).toBe(false);
    },
  );
});

describe('isTrackingUrl', () => {
  it.each([
    'https://www.googletagmanager.com/gtag/js?id=G-1',
    'https://stats.g.doubleclick.net/j/collect',
    'https://api.segment.io/v1/t',
    'https://cdn.segment.com/analytics.js',
    'https://api-js.mixpanel.com/track',
    'https://script.hotjar.com/modules.js',
    'https://o123456.ingest.sentry.io/api/1/envelope/',
    'https://o1.ingest.us.sentry.io/api/2/envelope/',
    'https://browser-intake-datadoghq.com/api/v2/rum',
    'https://rum.browser-intake-datadoghq.eu/api/v2/rum',
    'https://connect.facebook.net/en_US/fbevents.js',
    'https://www.facebook.com/tr?id=1&ev=PageView',
    'https://www.facebook.com/tr/?id=1&ev=PageView',
  ])('%s 是追蹤請求', (url) => {
    expect(isTrackingUrl(url)).toBe(true);
  });

  it.each([
    'http://localhost:3000/api/track',
    'https://sentry.io/organizations/x/',
    'https://notgoogle-analytics.com/collect',
    'https://www.facebook.com/profile',
    'https://example.com/segment.io',
  ])('%s 不是追蹤請求', (url) => {
    expect(isTrackingUrl(url)).toBe(false);
  });
});
