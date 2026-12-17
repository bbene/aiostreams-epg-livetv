import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { createApp, parseExtra } from '../src/addon.js';
import { encodeConfig } from '../src/config.js';
import type { Fetcher } from '../src/fetcher.js';
import { PlaylistStore } from '../src/store.js';

const sample = readFileSync(new URL('./fixtures/sample.m3u', import.meta.url));
const SECRET = 'test-secret';

function setup() {
  let calls = 0;
  const fetcher: Fetcher = async () => {
    calls++;
    return { status: 'ok', body: sample };
  };
  const app = createApp({ store: new PlaylistStore({ fetcher }), secret: SECRET, baseUrl: 'https://tv.example' });
  const cfg = encodeConfig({ m3uUrl: 'https://example.com/list.m3u', name: 'Test TV' }, SECRET);
  return { app, cfg, calls: () => calls };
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
    expect(body.behaviorHints.configurationRequired).toBe(false);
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
    expect(body.streams).toHaveLength(2);
    expect(body.streams[0]).toMatchObject({
      url: 'http://provider.example/live/USER/PASS/1820277.ts',
      name: 'Test TV',
      description: 'NBC [Chicago] 1080p',
      behaviorHints: { notWebReady: true },
    });
    expect(body.streams[1].behaviorHints.proxyHeaders).toEqual({
      request: { 'User-Agent': 'TestAgent/1.0', Referer: 'https://ref.example/' },
    });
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

  it('sends CORS headers', async () => {
    const { app, cfg } = setup();
    const response = await app.request(`/${cfg}/manifest.json`, { headers: { origin: 'https://web.stremio.com' } });
    expect(response.headers.get('access-control-allow-origin')).toBe('*');
  });
});

describe('parseExtra', () => {
  it('reads genre and skip', () => {
    expect(parseExtra('genre=News%20HD&skip=200')).toEqual({ genre: 'News HD', skip: 200 });
    expect(parseExtra(undefined)).toEqual({ genre: undefined, skip: 0 });
    expect(parseExtra('skip=-5')).toEqual({ genre: undefined, skip: 0 });
  });
});
