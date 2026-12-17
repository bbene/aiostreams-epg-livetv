import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { buildChannels, channelGroups, isSeparator, normalizeName } from '../src/channels.js';
import { parseM3u } from '../src/m3u.js';

const playlist = parseM3u(readFileSync(new URL('./fixtures/sample.m3u', import.meta.url), 'utf8'));
const defaults = { groups: [], showSeparators: false };

describe('buildChannels', () => {
  const channels = buildChannels(playlist, defaults);

  it('hides separators and info channels by default', () => {
    expect(channels.map((c) => c.name)).not.toContain('EPGenius');
    expect(channels.map((c) => c.name)).not.toContain('### LOCAL NETWORKS ###');
  });

  it('shows them when asked', () => {
    expect(buildChannels(playlist, { ...defaults, showSeparators: true })).toHaveLength(6);
  });

  it('merges entries with the same tvg-id into one channel with several sources', () => {
    const chicago = channels.find((c) => c.tvgId === 'wmaqdt.us')!;
    expect(chicago.sources.map((s) => s.title)).toEqual(['NBC [Chicago] 1080p', 'NBC [Chicago] 720p']);
    expect(chicago.id).toBe('epgx:3170146');
  });

  it('builds ids from CUID, then tvg-id, then name', () => {
    expect(channels.map((c) => c.id)).toEqual([
      'epgx:five.uk',
      'epgx:3170147',
      'epgx:3170146',
      'epgx:sky-sports-main-event',
    ]);
  });

  it('puts numbered channels first and keeps playlist order otherwise', () => {
    expect(channels[0]!.number).toBe(5);
    expect(channels.slice(1).every((c) => c.number === undefined)).toBe(true);
  });

  it('filters by group', () => {
    const sports = buildChannels(playlist, { ...defaults, groups: ['🇬🇧 Sports'] });
    expect(sports.map((c) => c.name)).toEqual(['Channel 5', 'Sky Sports, Main Event']);
  });

  it('lists groups in order', () => {
    expect(channelGroups(channels)).toEqual(['🇬🇧 Sports', '🇺🇸 TV Guide (USA)']);
  });
});

describe('helpers', () => {
  it('detects separators', () => {
    expect(isSeparator('### LOCAL NETWORKS ###')).toBe(true);
    expect(isSeparator('----- Sports -----')).toBe(true);
    expect(isSeparator('NBC #1')).toBe(false);
  });

  it('normalises names', () => {
    expect(normalizeName('UK: Sky Sports Main Event FHD')).toBe('sky sports main event');
    expect(normalizeName('NBC [Scranton] 1080p')).toBe('nbc scranton');
  });
});
