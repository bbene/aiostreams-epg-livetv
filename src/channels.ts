import type { UserConfig } from './config.js';
import type { M3uEntry, M3uPlaylist } from './m3u.js';

export const ID_PREFIX = 'epgx:';

export interface ChannelSource {
  title: string;
  url: string;
  headers: Record<string, string>;
}

export interface Channel {
  /** Addon id, `epgx:{key}`. Stable across refreshes. */
  id: string;
  name: string;
  logo?: string;
  group?: string;
  /** From `tvg-chno`, when the playlist gives one. */
  number?: number;
  /** `tvg-id` of the first entry, used to find the guide. */
  tvgId?: string;
  /** Hours to shift this channel's guide, from `tvg-shift`. */
  tvgShift: number;
  /** Alternative streams, in playlist order. */
  sources: ChannelSource[];
}

/** Separator rows such as `### LOCAL NETWORKS ###` or `----- Sports -----`. */
export function isSeparator(title: string): boolean {
  return /^\s*(#{2,}|={3,}|-{3,}|\*{3,}|~{3,})/.test(title);
}

/** Promo or info entries that the playlist generator inserts. */
function isInfoEntry(entry: M3uEntry): boolean {
  try {
    return new URL(entry.url).hostname.endsWith('epgenius.org');
  } catch {
    return false;
  }
}

/** Lower-cases a name and strips quality tags, country prefixes, brackets and punctuation. */
export function normalizeName(name: string): string {
  return name
    .toLowerCase()
    .replace(/^[a-z]{2,3}\s*[:|]\s*/, '')
    .replace(/\b(uhd|fhd|hd|sd|4k|8k|hevc|h\.?265|\d{3,4}p|\d+fps|backup)\b/g, ' ')
    .replace(/[()[\]{}]/g, ' ')
    .replace(/[^\p{L}\p{N}]+/gu, ' ')
    .trim();
}

function slug(text: string): string {
  return text
    .toLowerCase()
    .replace(/[^a-z0-9.]+/g, '-')
    .replace(/^-+|-+$/g, '');
}

function groupKey(entry: M3uEntry): string {
  const tvgId = entry.attrs['tvg-id']?.trim();
  if (tvgId) return `id:${tvgId.toLowerCase()}`;
  return `name:${normalizeName(entry.attrs['tvg-name'] || entry.title)}`;
}

function idKey(entry: M3uEntry): string {
  const cuid = entry.attrs['cuid']?.trim();
  if (cuid && /^[\w.-]+$/.test(cuid)) return cuid;
  const tvgId = entry.attrs['tvg-id']?.trim();
  if (tvgId) return slug(tvgId);
  return slug(entry.attrs['tvg-name'] || entry.title) || String(entry.index);
}

/**
 * Turns playlist entries into channels. Entries with the same `tvg-id` (or the
 * same normalised name when there is none) become one channel with several
 * sources, so players can fall back to the next one.
 */
export function buildChannels(playlist: M3uPlaylist, config: Pick<UserConfig, 'groups' | 'showSeparators'>): Channel[] {
  const groups = new Set(config.groups);
  const byKey = new Map<string, Channel>();
  const usedIds = new Set<string>();

  for (const entry of playlist.entries) {
    if (!config.showSeparators && (isSeparator(entry.title) || isInfoEntry(entry))) continue;
    const group = entry.attrs['group-title']?.trim() || undefined;
    if (groups.size > 0 && (!group || !groups.has(group))) continue;

    const source: ChannelSource = { title: entry.title, url: entry.url, headers: entry.headers };
    const key = groupKey(entry);
    const existing = byKey.get(key);
    if (existing) {
      existing.sources.push(source);
      continue;
    }

    let id = ID_PREFIX + idKey(entry);
    if (usedIds.has(id)) id = `${id}-${entry.index}`;
    usedIds.add(id);

    const chno = Number(entry.attrs['tvg-chno']);
    const shift = Number(entry.attrs['tvg-shift']);
    const tvgId = entry.attrs['tvg-id']?.trim();
    byKey.set(key, {
      id,
      name: entry.attrs['tvg-name']?.trim() || entry.title || 'Unnamed channel',
      logo: entry.attrs['tvg-logo']?.trim() || undefined,
      group,
      number: Number.isFinite(chno) && chno > 0 ? chno : undefined,
      tvgId: tvgId || undefined,
      tvgShift: Number.isFinite(shift) ? shift : 0,
      sources: [source],
    });
  }

  const channels = [...byKey.values()];
  // Numbered channels first, by number; the rest keep playlist order. The sort is
  // stable, so the order is the same on every request for the same playlist.
  return channels.sort((a, b) => {
    if (a.number === undefined) return b.number === undefined ? 0 : 1;
    if (b.number === undefined) return -1;
    return a.number - b.number;
  });
}

/** Distinct group names, in playlist order. */
export function channelGroups(channels: Channel[]): string[] {
  const seen = new Set<string>();
  for (const channel of channels) if (channel.group) seen.add(channel.group);
  return [...seen];
}
