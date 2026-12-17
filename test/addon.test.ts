import { copyFileSync, mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { createApp, normalizeBaseUrl, parseExtra } from '../src/addon.js';
import { decodeConfig, encodeConfig } from '../src/config.js';
import type { Fetcher } from '../src/fetcher.js';
import { GuideStore } from '../src/guide.js';
import { PlaylistStore } from '../src/store.js';

const sample = readFileSync(new URL('./fixtures/sample.m3u', import.meta.url));
const SECRET = 'test-secret';

const guideStores: GuideStore[] = [];
afterEach(() => {
  for (const store of guideStores.splice(0)) store.close();
});

function setup(extraConfig: Record<string, unknown> = {}) {
  let calls = 0;
  const guideUrls: string[] = [];
  const fetcher: Fetcher = async () => {
    calls++;
    return { status: 'ok', body: sample };
  };
  const guides = new GuideStore({
    cacheDir: mkdtempSync(join(tmpdir(), 'addon-')),
    now: () => Date.parse('2026-12-17T04:00:00Z'),
    downloader: async (url, dest) => {
      guideUrls.push(url);
      if (url.includes('broken')) throw new Error('guide down');
      copyFileSync(new URL('./fixtures/guide.xml', import.meta.url), dest);
      return { status: 'ok' };
    },
  });
  guideStores.push(guides);
  const app = createApp({ store: new PlaylistStore({ fetcher }), guides, secret: SECRET, baseUrl: 'https://tv.example' });
  const cfg = encodeConfig({ m3uUrl: 'https://example.com/list.m3u', name: 'Test TV', ...extraConfig }, SECRET);
  return { app, cfg, calls: () => calls, guideUrls };
}

async function json(response: Response) {
  return { status: response.status, body: (await response.json()) as any };
}

describe('routes', () => {
  it('serves an install-only manifest without config', async () => {
    const { app } = setup();
    const { body } = await json(await app.request('/manifest.json'));
    expect(body.behaviorHints).toEqual({ configurable: true, configurationRequired: true });
    expect(body.catalogs).toEqual([]);
  });

  it('serves a configured manifest with group options', async () => {
    const { app, cfg } = setup();
    const { status, body } = await json(await app.request(`/${cfg}/manifest.json`));
    expect(status).toBe(200);
    expect(body.name).toBe('Test TV');
    expect(body.types).toEqual(['tv']);
    expect(body.idPrefixes).toEqual(['epgx:']);
    expect(body.catalogs[0]).toMatchObject({ type: 'tv', id: 'channels' });
    expect(body.catalogs[0].extra[0].options).toEqual(['🇬🇧 Sports', '🇺🇸 TV Guide (USA)']);
    expect(body.behaviorHints).toEqual({ configurable: true, configurationRequired: false, epgProvider: true });
    expect(body.catalogs[0].extra.map((e: any) => e.name)).toEqual(['genre', 'skip', 'date', 'ids']);
  });

  it('lists channels as live metas', async () => {
    const { app, cfg } = setup();
    const { body } = await json(await app.request(`/${cfg}/catalog/tv/channels.json`));
    expect(body.metas).toHaveLength(4);
    expect(body.metas[1]).toEqual({
      id: 'epgx:3170147',
      type: 'tv',
      name: 'NBC [Scranton] 1080p',
      logo: 'https://example.com/wbre.png',
      poster: 'https://example.com/wbre.png',
      posterShape: 'square',
      genres: ['🇺🇸 TV Guide (USA)'],
      behaviorHints: { isLive: true },
    });
  });

  it('filters by genre and pages with skip', async () => {
    const { app, cfg } = setup();
    const genre = encodeURIComponent('🇬🇧 Sports');
    const filtered = await json(await app.request(`/${cfg}/catalog/tv/channels/genre=${genre}.json`));
    expect(filtered.body.metas.map((m: any) => m.name)).toEqual(['Channel 5', 'Sky Sports, Main Event']);
    const paged = await json(await app.request(`/${cfg}/catalog/tv/channels/skip=100.json`));
    expect(paged.body.metas).toEqual([]);
  });

  it('serves channel meta and every source as a stream', async () => {
    const { app, cfg } = setup();
    const meta = await json(await app.request(`/${cfg}/meta/tv/epgx:3170146.json`));
    expect(meta.body.meta.name).toBe('NBC [Chicago] 1080p');

    const { body } = await json(await app.request(`/${cfg}/stream/tv/epgx:3170146.json`));
    expect(body.streams.map((s: any) => s.url)).toEqual([
      'http://provider.example/live/USER/PASS/1820277.m3u8',
      'http://provider.example/live/USER/PASS/1820277.ts',
      'http://provider.example/live/USER/PASS/1820278.m3u8',
    ]);
    expect(body.streams[0]).toMatchObject({ name: 'Test TV', description: 'NBC [Chicago] 1080p\nHLS' });
    expect(body.streams[0].behaviorHints.notWebReady).toBeUndefined();
    expect(body.streams[1]).toMatchObject({ description: 'NBC [Chicago] 1080p\nTS', behaviorHints: { notWebReady: true } });
    expect(body.streams[2].behaviorHints.proxyHeaders).toEqual({
      request: { 'User-Agent': 'TestAgent/1.0', Referer: 'https://ref.example/' },
    });
  });

  it('serves only the original URLs when HLS variants are off', async () => {
    const { app, cfg } = setup({ xtreamHls: false });
    const { body } = await json(await app.request(`/${cfg}/stream/tv/epgx:3170146.json`));
    expect(body.streams.map((s: any) => s.url)).toEqual([
      'http://provider.example/live/USER/PASS/1820277.ts',
      'http://provider.example/live/USER/PASS/1820278.m3u8',
    ]);
  });

  it('returns no streams for unknown channels', async () => {
    const { app, cfg } = setup();
    expect((await json(await app.request(`/${cfg}/stream/tv/epgx:nope.json`))).body).toEqual({ streams: [] });
  });

  it('fetches the playlist once for many requests', async () => {
    const { app, cfg, calls } = setup();
    await Promise.all([
      app.request(`/${cfg}/manifest.json`),
      app.request(`/${cfg}/catalog/tv/channels.json`),
      app.request(`/${cfg}/stream/tv/epgx:3170146.json`),
    ]);
    expect(calls()).toBe(1);
  });

  it('rejects bad configs with 400', async () => {
    const { app } = setup();
    expect((await app.request('/garbage/manifest.json')).status).toBe(400);
  });

  it('creates manifest URLs from the API', async () => {
    const { app } = setup();
    const response = await app.request('/api/config', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ m3uUrl: 'https://example.com/list.m3u' }),
    });
    const { body } = await json(response);
    expect(body.manifestUrl).toMatch(/^https:\/\/tv\.example\/e\.[\w-]+\/manifest\.json$/);
  });

  it('opens the reconfigure link prefilled, without the playlist URL', async () => {
    const { app, cfg } = setup({ groups: ['🇬🇧 Sports'], overrides: { 'NBC </script>': 'nbc.us' }, proxyStreams: true });
    const response = await app.request(`/${cfg}/configure`);
    expect(response.status).toBe(200);
    const html = await response.text();
    expect(html).toContain('Save changes');
    expect(html).toContain(`"previous":"${cfg}"`);
    expect(html).toContain('🇬🇧 Sports');
    expect(html).not.toContain('example.com/list.m3u');
    expect(html).not.toContain('NBC </script>');
    expect((await app.request('/garbage/configure')).headers.get('location')).toBe('/configure');
  });

  it('keeps the playlist URL when an edit leaves it empty', async () => {
    const { app, cfg } = setup();
    const save = (body: object) =>
      app.request('/api/config', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
    const { body } = await json(await save({ previous: cfg, groups: ['News'], name: 'Edited' }));
    const segment = body.manifestUrl.split('/').at(-2);
    expect(decodeConfig(segment, SECRET)).toMatchObject({ m3uUrl: 'https://example.com/list.m3u', groups: ['News'], name: 'Edited' });
    const changed = await json(await save({ previous: cfg, m3uUrl: 'https://example.com/other.m3u' }));
    expect(decodeConfig(changed.body.manifestUrl.split('/').at(-2), SECRET).m3uUrl).toBe('https://example.com/other.m3u');
    expect((await save({ previous: 'garbage' })).status).toBe(400);
  });

  it('declares UTF-8 on JSON responses', async () => {
    const { app, cfg } = setup();
    const response = await app.request(`/${cfg}/manifest.json`);
    expect(response.headers.get('content-type')).toBe('application/json; charset=utf-8');
    expect(await response.text()).toContain('🇺🇸 TV Guide (USA)');
  });

  it('sends CORS headers', async () => {
    const { app, cfg } = setup();
    const response = await app.request(`/${cfg}/manifest.json`, { headers: { origin: 'https://web.stremio.com' } });
    expect(response.headers.get('access-control-allow-origin')).toBe('*');
  });
});

describe('guide', () => {
  const day = '2026-12-17';

  it('answers a date request with metasDetailed for the same page of channels', async () => {
    const { app, cfg, guideUrls } = setup();
    const list = await json(await app.request(`/${cfg}/catalog/tv/channels.json`));
    const { status, body } = await json(await app.request(`/${cfg}/catalog/tv/channels/date=${day}.json`));
    expect(status).toBe(200);
    expect(guideUrls).toEqual(['https://example.com/epg6.xml.gz']);
    expect(body.metas).toBeUndefined();
    expect(body.metasDetailed.map((m: any) => m.id)).toEqual(list.body.metas.map((m: any) => m.id));

    const scranton = body.metasDetailed.find((m: any) => m.id === 'epgx:3170147');
    expect(scranton.videos.map((v: any) => v.title)).toEqual(['Late Show', 'Jeopardy!', 'Shrek the Halls', 'News']);
    expect(scranton.videos[1]).toEqual({
      id: 'epgx:3170147:1797467400',
      title: 'Jeopardy!',
      released: '2026-12-17T00:30:00.000Z',
      startTime: '2026-12-17T00:30:00.000Z',
      endTime: '2026-12-17T01:00:00.000Z',
      overview: 'Tournament: Quiz night.',
      thumbnail: 'https://example.com/jeopardy.jpg',
      genres: ['Game Show'],
      season: 41,
      episode: 12,
    });
    for (const meta of body.metasDetailed) {
      for (const video of meta.videos) {
        expect(video.startTime).toBeTruthy();
        expect(video.endTime).toBeTruthy();
      }
    }

    const chicago = body.metasDetailed.find((m: any) => m.id === 'epgx:3170146');
    expect(chicago.videos.map((v: any) => v.startTime)).toEqual(['2026-12-17T06:00:00.000Z']);
    const sky = body.metasDetailed.find((m: any) => m.name === 'Sky Sports, Main Event');
    expect(sky.logo).toBe('https://example.com/sky.png');
    expect(body.metasDetailed.find((m: any) => m.name === 'Channel 5').videos).toEqual([]);
  });

  it('answers an ids request with just those channels', async () => {
    const { app, cfg } = setup();
    const ids = encodeURIComponent('epgx:3170146,epgx:3170147');
    const { body } = await json(await app.request(`/${cfg}/catalog/tv/channels/ids=${ids}&date=${day}&skip=100.json`));
    expect(body.metasDetailed.map((m: any) => m.id)).toEqual(['epgx:3170147', 'epgx:3170146']);
  });

  it('returns other days and applies the time shift', async () => {
    const { app, cfg } = setup({ timeShift: -1 });
    const { body } = await json(await app.request(`/${cfg}/catalog/tv/channels/date=${day}.json`));
    const scranton = body.metasDetailed.find((m: any) => m.id === 'epgx:3170147');
    // Every programme moves an hour earlier: Late Show and Jeopardy! now end by
    // midnight, and Tomorrow (midnight on the 18th) lands at 23:00 on the 17th.
    expect(scranton.videos.map((v: any) => [v.title, v.startTime])).toEqual([
      ['Shrek the Halls', '2026-12-16T23:30:00.000Z'],
      ['News', '2026-12-17T01:00:00.000Z'],
      ['Tomorrow', '2026-12-17T23:00:00.000Z'],
    ]);
  });

  it('uses configured guide URLs and still answers when a guide fails', async () => {
    const { app, cfg, guideUrls } = setup({ epgUrls: ['https://broken.example/epg.xml'] });
    const { status, body } = await json(await app.request(`/${cfg}/catalog/tv/channels/date=${day}.json`));
    expect(status).toBe(200);
    expect(guideUrls).toEqual(['https://broken.example/epg.xml']);
    expect(body.metasDetailed.every((m: any) => m.videos.length === 0)).toBe(true);
  });

  it('shows a debug page without stream URLs', async () => {
    const { app, cfg } = setup();
    const response = await app.request(`/${cfg}/debug`);
    const html = await response.text();
    expect(response.status).toBe(200);
    expect(html).toContain('No guide: 1');
    expect(html).toContain('sky.main.uk');
    expect(html).not.toContain('PASS');
  });
});

describe('parseExtra', () => {
  it('reads genre, skip, date and ids', () => {
    expect(parseExtra('genre=News%20HD&skip=200')).toEqual({ genre: 'News HD', skip: 200, date: undefined, ids: undefined });
    expect(parseExtra(undefined)).toEqual({ genre: undefined, skip: 0, date: undefined, ids: undefined });
    expect(parseExtra('skip=-5&date=tomorrow')).toMatchObject({ skip: 0, date: undefined });
    expect(parseExtra('date=2026-11-05&ids=a%3A1,b%3A2')).toMatchObject({
      date: Date.parse('2026-11-05T00:00:00Z'),
      ids: ['a:1', 'b:2'],
    });
  });
});

describe('normalizeBaseUrl', () => {
  it('adds a missing scheme and drops trailing slashes', () => {
    expect(normalizeBaseUrl('192.168.1.10:37000')).toBe('http://192.168.1.10:37000');
    expect(normalizeBaseUrl(' https://tv.example/ ')).toBe('https://tv.example');
    expect(normalizeBaseUrl('HTTP://tv.example')).toBe('HTTP://tv.example');
  });
});
