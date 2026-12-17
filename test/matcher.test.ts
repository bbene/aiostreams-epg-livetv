import { copyFileSync, mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildChannels } from '../src/channels.js';
import { GuideStore, type Guide } from '../src/guide.js';
import { parseM3u } from '../src/m3u.js';
import { MatchCache, matchChannel } from '../src/matcher.js';

const playlist = parseM3u(readFileSync(new URL('./fixtures/sample.m3u', import.meta.url), 'utf8'));
const channels = buildChannels(playlist, { groups: [], showSeparators: false });
const byName = (name: string) => channels.find((c) => c.name === name)!;
let store: GuideStore;
let guide: Guide;

beforeAll(async () => {
  store = new GuideStore({
    cacheDir: mkdtempSync(join(tmpdir(), 'match-')),
    now: () => Date.parse('2026-12-17T04:00:00Z'),
    downloader: async (_url, dest) => {
      copyFileSync(new URL('./fixtures/guide.xml', import.meta.url), dest);
      return { status: 'ok' };
    },
  });
  guide = await store.get('u');
});
afterAll(() => store.close());

describe('matchChannel', () => {
  it('matches exact tvg-id first', () => {
    expect(matchChannel(byName('NBC [Scranton] 1080p'), [guide], {})).toMatchObject({ rule: 'tvg-id', channel: { id: 'wbredt.us' } });
  });

  it('falls back to tvg-id ignoring case', () => {
    expect(matchChannel(byName('NBC [Chicago] 1080p'), [guide], {})).toMatchObject({ rule: 'tvg-id-case', channel: { id: 'WMAQDT.US' } });
  });

  it('falls back to the normalised name', () => {
    expect(matchChannel(byName('Sky Sports, Main Event'), [guide], {})).toMatchObject({ rule: 'name', channel: { id: 'sky.main.uk' } });
  });

  it('lets overrides win', () => {
    const match = matchChannel(byName('Channel 5'), [guide], { 'Channel 5': 'unused.channel' });
    expect(match).toMatchObject({ rule: 'override', channel: { id: 'unused.channel' } });
  });

  it('returns undefined when nothing matches', () => {
    expect(matchChannel(byName('Channel 5'), [guide], {})).toBeUndefined();
  });
});

describe('MatchCache', () => {
  it('reuses matches for the same playlist object and guide version', () => {
    const cache = new MatchCache();
    const first = cache.matches(playlist, channels, [guide], {});
    expect(cache.matches(playlist, channels, [guide], {})).toBe(first);
    expect(cache.matches(playlist, channels, [guide], { 'Channel 5': 'unused.channel' })).not.toBe(first);
    expect(first.get(byName('Channel 5').id)).toBeNull();
  });
});
