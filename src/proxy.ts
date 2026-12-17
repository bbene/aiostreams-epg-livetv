import { seal, unseal } from './config.js';

/** What a proxy token carries: the upstream URL and the headers to send with it. */
export interface ProxyTarget {
  url: string;
  headers: Record<string, string>;
}

const PLAYLIST_TYPES = /mpegurl|m3u/i;

export function sealTarget(target: ProxyTarget, secret: string): string {
  return seal(JSON.stringify([target.url, target.headers]), secret);
}

export function unsealTarget(token: string, secret: string): ProxyTarget | undefined {
  const text = unseal(token, secret);
  if (!text) return undefined;
  try {
    const [url, headers] = JSON.parse(text) as [string, Record<string, string>];
    if (typeof url !== 'string' || !/^https?:\/\//i.test(url)) return undefined;
    return { url, headers: headers ?? {} };
  } catch {
    return undefined;
  }
}

/** File name for a proxied URL, so players can tell playlists from segments by extension. */
export function proxyFileName(url: string): string {
  let path = url;
  try {
    path = new URL(url).pathname;
  } catch {
    // Keep the raw string.
  }
  if (/\.m3u8?$/i.test(path)) return 'index.m3u8';
  const ext = path.match(/\.([a-z0-9]{1,5})$/i)?.[1]?.toLowerCase();
  return `segment.${ext ?? 'ts'}`;
}

export function isPlaylist(url: string, contentType: string | null): boolean {
  if (contentType && PLAYLIST_TYPES.test(contentType)) return true;
  try {
    return /\.m3u8?$/i.test(new URL(url).pathname);
  } catch {
    return false;
  }
}

/**
 * Rewrites every URI in an HLS playlist (segment lines, variant playlists, and
 * URI="..." attributes on tags such as EXT-X-KEY and EXT-X-MAP) through `wrap`.
 * Relative URIs are resolved against the playlist's own URL.
 */
export function rewritePlaylist(text: string, playlistUrl: string, wrap: (absoluteUrl: string) => string): string {
  const resolve = (uri: string) => {
    try {
      return wrap(new URL(uri, playlistUrl).toString());
    } catch {
      return uri;
    }
  };
  return text
    .split(/\r?\n/)
    .map((line) => {
      const trimmed = line.trim();
      if (!trimmed) return line;
      if (trimmed.startsWith('#')) return line.replace(/URI="([^"]+)"/g, (_m, uri: string) => `URI="${resolve(uri)}"`);
      return resolve(trimmed);
    })
    .join('\n');
}
