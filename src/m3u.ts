/** One playable entry from an M3U playlist. */
export interface M3uEntry {
  /** Text after the last comma of the #EXTINF line. */
  title: string;
  /** Every key="value" attribute on the #EXTINF line, keys lower-cased. */
  attrs: Record<string, string>;
  url: string;
  /** HTTP headers the stream needs, from #EXTVLCOPT / #EXTHTTP lines. */
  headers: Record<string, string>;
  /** Position in the playlist, from 0. */
  index: number;
}

export interface M3uPlaylist {
  /** Attributes on the #EXTM3U header line, keys lower-cased. */
  header: Record<string, string>;
  entries: M3uEntry[];
}

const ATTR_RE = /([\w-]+)\s*=\s*"([^"]*)"/g;

function parseAttrs(text: string): Record<string, string> {
  const attrs: Record<string, string> = {};
  for (const match of text.matchAll(ATTR_RE)) {
    attrs[match[1]!.toLowerCase()] = match[2]!;
  }
  return attrs;
}

/** Index of the comma that separates attributes from the title, ignoring commas inside quotes. */
function titleComma(line: string): number {
  let inQuotes = false;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (ch === '"') inQuotes = !inQuotes;
    else if (ch === ',' && !inQuotes) return i;
  }
  return -1;
}

const VLC_HEADERS: Record<string, string> = {
  'http-user-agent': 'User-Agent',
  'http-referrer': 'Referer',
  'http-referer': 'Referer',
  'http-origin': 'Origin',
};

/**
 * Parses an extended M3U playlist. Unknown directives (such as
 * #EXT-X-CREDENTIALS) are skipped and never kept, because some carry
 * provider credentials.
 */
export function parseM3u(text: string): M3uPlaylist {
  const lines = text.replace(/^\uFEFF/, '').split(/\r?\n/);
  const playlist: M3uPlaylist = { header: {}, entries: [] };

  let pending: { title: string; attrs: Record<string, string>; headers: Record<string, string> } | null = null;

  for (const raw of lines) {
    const line = raw.trim();
    if (!line) continue;

    if (line.startsWith('#EXTM3U')) {
      Object.assign(playlist.header, parseAttrs(line));
      continue;
    }

    if (line.startsWith('#EXTINF:')) {
      const comma = titleComma(line);
      const meta = comma === -1 ? line : line.slice(0, comma);
      const title = comma === -1 ? '' : line.slice(comma + 1).trim();
      pending = { title, attrs: parseAttrs(meta), headers: {} };
      continue;
    }

    if (line.startsWith('#EXTVLCOPT:')) {
      if (!pending) continue;
      const option = line.slice('#EXTVLCOPT:'.length);
      const eq = option.indexOf('=');
      if (eq === -1) continue;
      const header = VLC_HEADERS[option.slice(0, eq).trim().toLowerCase()];
      if (header) pending.headers[header] = option.slice(eq + 1).trim();
      continue;
    }

    if (line.startsWith('#EXTHTTP:')) {
      if (!pending) continue;
      try {
        const extra = JSON.parse(line.slice('#EXTHTTP:'.length)) as Record<string, unknown>;
        for (const [key, value] of Object.entries(extra)) {
          if (typeof value === 'string') pending.headers[key] = value;
        }
      } catch {
        // Malformed header line: ignore it.
      }
      continue;
    }

    if (line.startsWith('#EXTGRP:')) {
      if (pending && !pending.attrs['group-title']) {
        pending.attrs['group-title'] = line.slice('#EXTGRP:'.length).trim();
      }
      continue;
    }

    if (line.startsWith('#')) continue;

    // A URL line closes the current entry. URLs with no #EXTINF are skipped.
    if (pending) {
      playlist.entries.push({ ...pending, url: line, index: playlist.entries.length });
      pending = null;
    }
  }

  return playlist;
}

/** Guide URLs named in the playlist header (`url-tvg` or `x-tvg-url`, comma separated). */
export function headerGuideUrls(playlist: M3uPlaylist): string[] {
  const raw = playlist.header['url-tvg'] ?? playlist.header['x-tvg-url'] ?? '';
  return raw
    .split(',')
    .map((url) => url.trim())
    .filter((url) => /^https?:\/\//.test(url));
}
