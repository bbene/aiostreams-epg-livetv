import { seal, unseal } from './config.js';

export type ProxyKind = 'playlist' | 'segment' | 'stream';

/** What a proxy token carries: the upstream URL, the headers to send with it, and what it is. */
export interface ProxyTarget {
  url: string;
  headers: Record<string, string>;
  /** Guessed from the URL when missing. */
  kind?: ProxyKind;
  /** Addon channel id, so the server can tell which channels are being watched. */
  channel?: string;
}

export function sealTarget(target: ProxyTarget, secret: string): string {
  return seal(JSON.stringify([target.url, target.headers, target.kind, target.channel]), secret);
}

export function unsealTarget(token: string, secret: string): ProxyTarget | undefined {
  const text = unseal(token, secret);
  if (!text) return undefined;
  try {
    const [url, headers, kind, channel] = JSON.parse(text) as [
      string,
      Record<string, string>,
      ProxyKind | undefined,
      string | undefined,
    ];
    if (typeof url !== 'string' || !/^https?:\/\//i.test(url)) return undefined;
    return { url, headers: headers ?? {}, kind: kind ?? guessKind(url), channel: channel ?? undefined };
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

export function isPlaylistUrl(url: string): boolean {
  try {
    return /\.m3u8?$/i.test(new URL(url).pathname);
  } catch {
    return false;
  }
}

/** A URL with no known kind: playlists by extension, anything else as a continuous stream. */
export function guessKind(url: string): ProxyKind {
  return isPlaylistUrl(url) ? 'playlist' : 'stream';
}

/** Tags whose URI attribute names another playlist rather than a segment, key or init file. */
const PLAYLIST_TAGS = /^#EXT-X-(MEDIA|I-FRAME-STREAM-INF):/;

/**
 * Rewrites every URI in an HLS playlist (segment lines, variant playlists, and
 * URI="..." attributes on tags such as EXT-X-KEY and EXT-X-MAP) through `wrap`,
 * which is told whether each one is a playlist or a segment. Relative URIs are
 * resolved against the playlist's own URL.
 */
export function rewritePlaylist(
  text: string,
  playlistUrl: string,
  wrap: (absoluteUrl: string, kind: 'playlist' | 'segment') => string,
): string {
  const resolve = (uri: string, playlist: boolean) => {
    try {
      const absolute = new URL(uri, playlistUrl).toString();
      return wrap(absolute, playlist || isPlaylistUrl(absolute) ? 'playlist' : 'segment');
    } catch {
      return uri;
    }
  };
  let variantNext = false;
  return text
    .split(/\r?\n/)
    .map((line) => {
      const trimmed = line.trim();
      if (!trimmed) return line;
      if (trimmed.startsWith('#')) {
        if (trimmed.startsWith('#EXT-X-STREAM-INF')) variantNext = true;
        const playlistTag = PLAYLIST_TAGS.test(trimmed);
        return line.replace(/URI="([^"]+)"/g, (_m, uri: string) => `URI="${resolve(uri, playlistTag)}"`);
      }
      const out = resolve(trimmed, variantNext);
      variantNext = false;
      return out;
    })
    .join('\n');
}
