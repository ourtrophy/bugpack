// 進 buffer 前的雜訊過濾（architecture 第 5 節）：只濾「成功」的靜態資源與追蹤請求，失敗的一律保留
import type { TimelineEvent } from '../types/index.ts';

/** 靜態資源副檔名（小寫、不含點） */
export const STATIC_EXTENSIONS: ReadonlySet<string> = new Set([
  'js',
  'mjs',
  'cjs',
  'css',
  'map',
  'png',
  'jpg',
  'jpeg',
  'gif',
  'svg',
  'webp',
  'avif',
  'bmp',
  'ico',
  'cur',
  'woff',
  'woff2',
  'ttf',
  'otf',
  'eot',
  'mp4',
  'webm',
  'ogg',
  'mp3',
  'wav',
  'm4a',
  'mov',
]);

/** 追蹤／遙測網域：主機名稱等於或為其子網域即算 */
export const TRACKING_DOMAINS: readonly string[] = [
  'google-analytics.com',
  'analytics.google.com',
  'googletagmanager.com',
  'doubleclick.net',
  'googleadservices.com',
  'googlesyndication.com',
  'segment.io',
  'segment.com',
  'mixpanel.com',
  'mxpnl.com',
  'hotjar.com',
  'hotjar.io',
  // Sentry 上報端點：oXXXX.ingest.sentry.io、oXXXX.ingest.us.sentry.io
  'ingest.sentry.io',
  'ingest.us.sentry.io',
  'ingest.de.sentry.io',
  // Datadog RUM 上報端點
  'browser-intake-datadoghq.com',
  'browser-intake-datadoghq.eu',
  'browser-intake-us3-datadoghq.com',
  'browser-intake-us5-datadoghq.com',
  'browser-intake-ap1-datadoghq.com',
  'browser-intake-ddog-gov.com',
  // Facebook Pixel 腳本
  'connect.facebook.net',
  'amplitude.com',
  'clarity.ms',
  'fullstory.com',
  'heapanalytics.com',
];

/** 解析 url；相對路徑以假的 origin 補齊，解析失敗回 null */
function parseUrl(url: string): URL | null {
  try {
    return new URL(url, 'http://localhost/');
  } catch {
    return null;
  }
}

export function isStaticAssetUrl(url: string): boolean {
  const parsed = parseUrl(url);
  if (!parsed) return false;
  const lastSegment = parsed.pathname.split('/').pop() ?? '';
  const dot = lastSegment.lastIndexOf('.');
  if (dot < 0) return false;
  return STATIC_EXTENSIONS.has(lastSegment.slice(dot + 1).toLowerCase());
}

export function isTrackingUrl(url: string): boolean {
  const parsed = parseUrl(url);
  if (!parsed) return false;
  const host = parsed.hostname.toLowerCase();
  // Facebook Pixel 回報端點：facebook.com/tr、facebook.com/tr/
  if (
    (host === 'facebook.com' || host.endsWith('.facebook.com')) &&
    (parsed.pathname === '/tr' || parsed.pathname === '/tr/')
  ) {
    return true;
  }
  return TRACKING_DOMAINS.some((domain) => host === domain || host.endsWith(`.${domain}`));
}

/** true 表示這筆事件不進 buffer。只有「成功」的網路請求可能被丟，失敗請求與其他事件一律保留 */
export function shouldDrop(event: TimelineEvent): boolean {
  if (event.type !== 'network' || event.isFailed) return false;
  return isStaticAssetUrl(event.url) || isTrackingUrl(event.url);
}
