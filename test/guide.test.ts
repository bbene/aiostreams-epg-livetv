import { copyFileSync, mkdtempSync, readdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { gzipSync } from 'node:zlib';
import { readFileSync } from 'node:fs';
import { afterEach, describe, expect, it } from 'vitest';
import type { Downloader } from '../src/fetcher.js';
import { GuideStore } from '../src/guide.js';

const FIXTURE = new URL('./fixtures/guide.xml', import.meta.url);
const NOW = Date.parse('2026-12-17T04:00:00Z');
const stores: GuideStore[] = [];

function makeStore(downloader: Downloader, dir = mkdtempSync(join(tmpdir(), 'guide-')), now = () => NOW) {
  const store = new GuideStore({ downloader, cacheDir: dir, now, ttlMs: 1000 });
  stores.push(store);
  return { store, dir };
}

const fixtureDownloader = (calls: { n: number }, gzip = false): Downloader => async (_url, dest) => {
  calls.n++;
  if (gzip) writeFileSync(dest, gzipSync(readFileSync(FIXTURE)));
  else copyFileSync(FIXTURE, dest);
  return { status: 'ok', etag: '"v1"' };
};

afterEach(() => {
  for (const store of stores.splice(0)) store.close();
});

describe('GuideStore', () => {
  it('imports a gzipped guide and answers lookups', async () => {
    const { store, dir } = makeStore(fixtureDownloader({ n: 0 }, true));
    const guide = await store.get('https://example.com/guide.xml.gz');
    expect(guide.channelCount).toBe(4);
    expect(guide.programmeCount).toBe(7);
    expect(guide.channel('wbredt.us')?.icon).toBe('https://example.com/guide-wbre.png');
    expect(guide.channelIgnoringCase('wmaqdt.us')?.id).toBe('WMAQDT.US');
    expect(guide.channelByName('Sky Sports Main Event HD')?.id).toBe('sky.main.uk');
    expect(guide.channelByName('Not a channel')).toBeUndefined();
    expect(readdirSync(dir).filter((f) => !f.endsWith('.sqlite'))).toEqual([]);
  });

  it('returns programmes overlapping a range, with details and filled-in stop times', async () => {
    const { store } = makeStore(fixtureDownloader({ n: 0 }));
    const guide = await store.get('u');
    const day = Date.parse('2026-12-17T00:00:00Z');
    const list = guide.programmes('wbredt.us', day, day + 86_400_000);
    expect(list.map((p) => p.title)).toEqual(['Late Show', 'Jeopardy!', 'Shrek the Halls', 'News']);
    const jeopardy = list[1]!;
    expect(jeopardy).toMatchObject({
      subTitle: 'Tournament',
      desc: 'Quiz night.',
      categories: ['Game Show'],
      icon: 'https://example.com/jeopardy.jpg',
      season: 41,
      episode: 12,
      isNew: true,
    });
    const shrek = list[2]!;
    expect(shrek).toMatchObject({ desc: 'Holiday & fun', cast: ['Mike Myers', 'Eddie Murphy'], directors: ['Gary Trousdale'], season: 2, episode: 5 });
    // No stop time: ends when News starts.
    expect(new Date(shrek.stop).toISOString()).toBe('2026-12-17T02:00:00.000Z');
    expect(list[3]!.live).toBe(true);
  });

  it('drops programmes outside the kept window', async () => {
    const { store } = makeStore(fixtureDownloader({ n: 0 }));
    const guide = await store.get('u');
    expect(guide.programmes('sky.main.uk', 0, Date.parse('2027-01-01')).map((p) => p.title)).toEqual(['Football']);
  });

  it('reopens a cached guide from disk without downloading', async () => {
    const calls = { n: 0 };
    const { dir } = makeStore(fixtureDownloader(calls));
    await stores[0]!.get('u');
    const second = makeStore(fixtureDownloader(calls), dir).store;
    expect((await second.get('u')).programmeCount).toBe(7);
    expect(calls.n).toBe(1);
  });

  it('keeps the old guide when a refresh fails, and collapses concurrent loads', async () => {
    let now = NOW;
    const calls = { n: 0 };
    let fail = false;
    const ok = fixtureDownloader(calls);
    const { store } = makeStore(async (url, dest, opts) => {
      if (fail) throw new Error('down');
      return ok(url, dest, opts);
    }, undefined, () => now);

    const [a, b] = await Promise.all([store.get('u'), store.get('u')]);
    expect(a).toBe(b);
    expect(calls.n).toBe(1);

    fail = true;
    now += 5000;
    const stale = await store.get('u');
    await new Promise((r) => setTimeout(r, 20));
    expect(await store.get('u')).toBe(stale);
    expect(stale.programmeCount).toBe(7);
  });

  it('keeps the data when the source answers not modified', async () => {
    let now = NOW;
    const calls = { n: 0 };
    const ok = fixtureDownloader(calls);
    const { store } = makeStore(async (url, dest, opts) => {
      if (opts?.etag === '"v1"') return { status: 'not-modified' };
      return ok(url, dest, opts);
    }, undefined, () => now);
    const first = await store.get('u');
    now += 5000;
    await store.get('u');
    await new Promise((r) => setTimeout(r, 20));
    const refreshed = await store.get('u');
    expect(refreshed).not.toBe(first);
    expect(refreshed.fetchedAt).toBe(now);
    expect(refreshed.programmeCount).toBe(7);
    expect(calls.n).toBe(1);
  });
});
