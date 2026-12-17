import { createServer, type IncomingHttpHeaders, type Server } from 'node:http';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createApp } from '../src/addon.js';
import { encodeConfig, seal, unseal } from '../src/config.js';
import type { Fetcher } from '../src/fetcher.js';
import type { GuideStore } from '../src/guide.js';
import { proxyFileName, rewritePlaylist, sealTarget, unsealTarget } from '../src/proxy.js';
import { PlaylistStore } from '../src/store.js';

const SECRET = 'proxy-secret';

describe('helpers', () => {
  it('seals and unseals, rejecting foreign tokens', () => {
    const token = seal('http://x.example/live/u/p/1.m3u8', SECRET);
    expect(token).not.toContain('x.example');
    expect(unseal(token, SECRET)).toBe('http://x.example/live/u/p/1.m3u8');
    expect(unseal(token, 'other')).toBeUndefined();
    expect(unsealTarget(seal('{"not":"a target"}', SECRET), SECRET)).toBeUndefined();
    const target = { url: 'http://x.example/a.ts', headers: { 'User-Agent': 'UA' } };
    expect(unsealTarget(sealTarget(target, SECRET), SECRET)).toEqual({ ...target, kind: 'stream' });
    expect(unsealTarget(sealTarget({ ...target, kind: 'segment' }, SECRET), SECRET)?.kind).toBe('segment');
  });

  it('names playlists and segments', () => {
    expect(proxyFileName('http://x.example/live/u/p/1.m3u8?token=1')).toBe('index.m3u8');
    expect(proxyFileName('http://x.example/seg/0001.ts')).toBe('segment.ts');
    expect(proxyFileName('http://x.example/seg/init.mp4')).toBe('segment.mp4');
    expect(proxyFileName('http://x.example/seg/noext')).toBe('segment.ts');
  });

  it('rewrites segment lines, variant playlists and URI attributes', () => {
    const playlist = [
      '#EXTM3U',
      '#EXT-X-KEY:METHOD=AES-128,URI="key.bin"',
      '#EXTINF:6.0,',
      'seg1.ts',
      '',
      '#EXTINF:6.0,',
      'https://cdn.example/abs/seg2.ts?t=1',
    ].join('\n');
    const out = rewritePlaylist(playlist, 'http://origin.example/hls/x/index.m3u8', (u) => `P(${u})`);
    expect(out.split('\n')).toEqual([
      '#EXTM3U',
      '#EXT-X-KEY:METHOD=AES-128,URI="P(http://origin.example/hls/x/key.bin)"',
      '#EXTINF:6.0,',
      'P(http://origin.example/hls/x/seg1.ts)',
      '',
      '#EXTINF:6.0,',
      'P(https://cdn.example/abs/seg2.ts?t=1)',
    ]);
  });
});

describe('proxy route', () => {
  let provider: Server;
  let origin: string;
  const seen: { url: string; headers: IncomingHttpHeaders }[] = [];

  beforeAll(async () => {
    provider = createServer((req, res) => {
      seen.push({ url: req.url!, headers: req.headers });
      if (req.url === '/live/USER/PASS/7.m3u8') {
        // Xtream providers redirect to a tokenised URL, often on another path or host.
        res.writeHead(302, { location: '/hls/tok123/master.m3u8' });
        return void res.end();
      }
      if (req.url === '/hls/tok123/master.m3u8') {
        res.writeHead(200, { 'content-type': 'application/vnd.apple.mpegurl' });
        return void res.end('#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=1\nlow/index.m3u8\n');
      }
      if (req.url === '/hls/tok123/low/index.m3u8') {
        res.writeHead(200, { 'content-type': 'application/x-mpegURL' });
        return void res.end('#EXTM3U\n#EXTINF:6,\nseg1.ts\n');
      }
      if (req.url === '/live/USER/PASS/8.m3u8') {
        res.writeHead(200, { 'content-type': 'application/vnd.apple.mpegurl' });
        return void res.end('#EXTM3U\n#EXT-X-MEDIA-SEQUENCE:40\n#EXTINF:6,\neight40.ts\n#EXTINF:6,\neight41.ts\n');
      }
      if (req.url === '/hls/tok123/low/seg1.ts') {
        res.writeHead(200, { 'content-type': 'video/mp2t', 'content-length': '4' });
        return void res.end(Buffer.from([0x47, 1, 2, 3]));
      }
      res.writeHead(404).end();
    });
    await new Promise<void>((resolve) => provider.listen(0, '127.0.0.1', resolve));
    const address = provider.address();
    origin = `http://127.0.0.1:${typeof address === 'object' && address ? address.port : 0}`;
  });
  afterAll(() => new Promise<void>((resolve) => provider.close(() => resolve())));

  function setup(proxyStreams: boolean, withSecret = true, withEight = false) {
    const secret = withSecret ? SECRET : undefined;
    let m3u = `#EXTM3U\n#EXTINF:-1 CUID="7" tvg-id="seven.us",Seven\n#EXTVLCOPT:http-user-agent=ProviderUA/2\n${origin}/live/USER/PASS/7.ts\n`;
    if (withEight) m3u += `#EXTINF:-1 CUID="8" tvg-id="eight.us",Eight\n${origin}/live/USER/PASS/8.ts\n`;
    const fetcher: Fetcher = async () => ({ status: 'ok', body: Buffer.from(m3u) });
    const app = createApp({
      store: new PlaylistStore({ fetcher }),
      guides: {} as GuideStore,
      secret,
      baseUrl: 'https://tv.example',
    });
    const cfg = encodeConfig({ m3uUrl: 'https://example.com/list.m3u', proxyStreams }, secret);
    return { app, cfg };
  }

  const local = (url: string) => url.replace('https://tv.example', '');

  it('serves proxied stream URLs that hide the provider login', async () => {
    const { app, cfg } = setup(true);
    const body = (await (await app.request(`/${cfg}/stream/tv/epgx:7.json`)).json()) as any;
    expect(body.streams).toHaveLength(2);
    for (const stream of body.streams) {
      expect(stream.url.startsWith(`https://tv.example/${cfg}/proxy/`)).toBe(true);
      expect(stream.url).not.toContain('USER');
      expect(stream.behaviorHints.proxyHeaders).toBeUndefined();
    }
    expect(body.streams[0].url.endsWith('/index.m3u8')).toBe(true);
    expect(body.streams[0].behaviorHints.notWebReady).toBeUndefined();
    expect(body.streams[1].url.endsWith('/segment.ts')).toBe(true);
  });

  it('follows redirects, rewrites nested playlists and relays segments with CORS', async () => {
    const { app, cfg } = setup(true);
    const streams = ((await (await app.request(`/${cfg}/stream/tv/epgx:7.json`)).json()) as any).streams;

    const master = await app.request(local(streams[0].url), { headers: { origin: 'https://web.example' } });
    expect(master.status).toBe(200);
    expect(master.headers.get('content-type')).toBe('application/vnd.apple.mpegurl');
    expect(master.headers.get('access-control-allow-origin')).toBe('*');
    const variantUrl = (await master.text()).split('\n')[2]!;
    expect(variantUrl).toMatch(/^https:\/\/tv\.example\/.+\/index\.m3u8$/);

    const variant = await app.request(local(variantUrl));
    const segmentUrl = (await variant.text()).split('\n')[2]!;
    expect(segmentUrl).toMatch(/\/segment\.ts$/);

    const segment = await app.request(local(segmentUrl));
    expect(segment.status).toBe(200);
    expect(segment.headers.get('content-type')).toBe('video/mp2t');
    expect(segment.headers.get('access-control-allow-origin')).toBe('*');
    expect([...new Uint8Array(await segment.arrayBuffer())]).toEqual([0x47, 1, 2, 3]);

    const segmentRequest = seen.find((r) => r.url === '/hls/tok123/low/seg1.ts')!;
    expect(segmentRequest.headers['user-agent']).toBe('ProviderUA/2');
  });

  it('lets two viewers of a channel share one upstream session', async () => {
    const { app, cfg } = setup(true);
    seen.length = 0;
    const urls = await Promise.all(
      [1, 2].map(async () => ((await (await app.request(`/${cfg}/stream/tv/epgx:7.json`)).json()) as any).streams[0].url),
    );
    const masters = await Promise.all(urls.map(async (url: string) => (await app.request(local(url))).text()));
    const variants = await Promise.all(masters.map(async (m) => (await app.request(local(m.split('\n')[2]!))).text()));
    await Promise.all(variants.map((v) => app.request(local(v.split('\n')[2]!))));
    const count = (path: string) => seen.filter((r) => r.url === path).length;
    expect(count('/live/USER/PASS/7.m3u8')).toBe(1);
    expect(count('/hls/tok123/low/index.m3u8')).toBe(1);
    expect(count('/hls/tok123/low/seg1.ts')).toBe(1);
  });

  it('adds a Watching now channel that plays what another TV is watching', async () => {
    const { app, cfg } = setup(true);
    const list = ((await (await app.request(`/${cfg}/catalog/tv/channels.json`)).json()) as any).metas;
    expect(list.map((m: any) => m.id)).toEqual(['epgx:_watching', 'epgx:7']);
    expect(list[0]).toMatchObject({ name: '▶ Watching now', logo: 'https://tv.example/static/watching-now.png' });

    // Nothing watched yet: the follow playlist shows the slate.
    const idle = await app.request(`/${cfg}/stream/tv/epgx:_watching.json`);
    expect(idle.headers.get('cache-control')).toBe('no-store');
    const idleStreams = ((await idle.json()) as any).streams;
    expect(idleStreams).toHaveLength(1);
    expect(idleStreams[0].url).toBe(`https://tv.example/${cfg}/follow/index.m3u8`);
    expect(idleStreams[0].description).toContain('nothing is playing right now');
    expect(await (await app.request(local(idleStreams[0].url))).text()).toContain('https://tv.example/slate/segment.ts?n=');

    // Another TV starts channel 7, and Watching now names it.
    const streams = ((await (await app.request(`/${cfg}/stream/tv/epgx:7.json`)).json()) as any).streams;
    await (await app.request(local(streams[0].url))).text();
    const busy = ((await (await app.request(`/${cfg}/stream/tv/epgx:_watching.json`)).json()) as any).streams;
    expect(busy).toHaveLength(1);
    expect(busy[0].description).toContain('Seven');

    // Its guide row covers the whole day, and it is on the same page with or without a date.
    const guide = ((await (await app.request(`/${cfg}/catalog/tv/channels/date=2026-12-17.json`)).json()) as any).metasDetailed;
    expect(guide.map((m: any) => m.id)).toEqual(['epgx:_watching', 'epgx:7']);
    expect(guide[0].videos[0]).toMatchObject({
      startTime: '2026-12-17T00:00:00.000Z',
      endTime: '2026-12-18T00:00:00.000Z',
      title: 'Whatever another TV is watching',
    });
  });

  it('moves Watching now to the channel tuned most recently', async () => {
    const { app, cfg } = setup(true, true, true);
    seen.length = 0;
    const tune = async (id: string) => {
      const url = ((await (await app.request(`/${cfg}/stream/tv/epgx:${id}.json`)).json()) as any).streams[0].url;
      return (await app.request(local(url))).text();
    };
    const follow = async () => (await app.request(`/${cfg}/follow/index.m3u8`)).text();

    await tune('7');
    const onSeven = await follow();
    expect(onSeven).toMatch(/\/segment\.ts$/m);
    expect(onSeven).not.toContain('#EXT-X-DISCONTINUITY\n');
    const segment = await app.request(local(onSeven.trim().split('\n').at(-1)!));
    expect([...new Uint8Array(await segment.arrayBuffer())]).toEqual([0x47, 1, 2, 3]);

    // The first TV switches to channel 8: Watching now follows it after a discontinuity.
    await tune('8');
    const before = seen.filter((r) => r.url.startsWith('/hls/tok123/low/index')).length;
    const onEight = await follow();
    expect(onEight).toContain('#EXT-X-DISCONTINUITY\n');
    expect(onEight.split('\n').filter((l) => l.startsWith('#EXTINF'))).toHaveLength(3);
    // Channel 7 is no longer fetched for Watching now.
    await follow();
    expect(seen.filter((r) => r.url.startsWith('/hls/tok123/low/index')).length).toBe(before);
    const description = ((await (await app.request(`/${cfg}/stream/tv/epgx:_watching.json`)).json()) as any).streams[0]
      .description;
    expect(description).toContain('Eight');
  });

  it('follows a channel change even when the player reuses a stream it resolved earlier', async () => {
    const { app, cfg } = setup(true, true, true);
    const pause = () => new Promise((r) => setTimeout(r, 5));
    const resolve = async (id: string) =>
      ((await (await app.request(`/${cfg}/stream/tv/epgx:${id}.json`)).json()) as any).streams[0].url as string;
    const follow = async () => (await app.request(`/${cfg}/follow/index.m3u8`)).text();

    // AIOStreams resolved channel 8 a minute ago and reuses that URL later.
    const eight = await resolve('8');
    await pause();
    await (await app.request(local(await resolve('7')))).text();
    const onSeven = await follow();
    // Watching now's own segment fetches don't keep channel 7 counted as playing.
    await app.request(local(onSeven.trim().split('\n').at(-1)!));
    await pause();

    // The first TV changes to 8 without asking the addon for streams again.
    await (await app.request(local(eight))).text();
    const onEight = await follow();
    expect(onEight).toContain('#EXT-X-DISCONTINUITY\n');
    expect(onEight).toMatch(/#EXTINF:6\.000,\n[^\n]+\n$/);
    const description = ((await (await app.request(`/${cfg}/stream/tv/epgx:_watching.json`)).json()) as any).streams[0]
      .description;
    expect(description).toContain('Eight');
    const status = (await (await app.request(`/${cfg}/watching`)).json()) as any;
    expect(status).toMatchObject({ relay: true, watchingNowShouldShow: 'Eight', watchingNowIsOn: { source: 'Eight' } });
    expect(status.channels.map((ch: any) => ch.channel).sort()).toEqual(['Eight', 'Seven']);
  });

  it('serves an endless slate playlist and its segment', async () => {
    const { app } = setup(true);
    const playlist = await (await app.request('/slate/index.m3u8')).text();
    expect(playlist).toContain('#EXT-X-TARGETDURATION:10');
    expect(playlist).not.toContain('#EXT-X-ENDLIST');
    expect(playlist.match(/segment\.ts\?n=\d+/g)).toHaveLength(3);
    const segment = await app.request('/slate/segment.ts');
    expect(segment.headers.get('content-type')).toBe('video/mp2t');
    expect(new Uint8Array(await segment.arrayBuffer())[0]).toBe(0x47);
    expect((await app.request('/static/watching-now.png')).headers.get('content-type')).toBe('image/png');
  });

  it('has no Watching now channel when the relay is off', async () => {
    const { app, cfg } = setup(false);
    const list = ((await (await app.request(`/${cfg}/catalog/tv/channels.json`)).json()) as any).metas;
    expect(list.map((m: any) => m.id)).toEqual(['epgx:7']);
  });

  it('reports upstream failures as 502', async () => {
    const { app, cfg } = setup(true);
    const token = sealTarget({ url: `${origin}/missing.ts`, headers: {} }, SECRET);
    expect((await app.request(`/${cfg}/proxy/${token}/segment.ts`)).status).toBe(502);
  });

  it('refuses forged tokens and configs without the proxy', async () => {
    const on = setup(true);
    expect((await on.app.request(`/${on.cfg}/proxy/${seal('x', 'wrong')}/segment.ts`)).status).toBe(400);
    const off = setup(false);
    const token = sealTarget({ url: `${origin}/hls/tok123/low/seg1.ts`, headers: {} }, SECRET);
    expect((await off.app.request(`/${off.cfg}/proxy/${token}/segment.ts`)).status).toBe(403);
  });

  it('falls back to direct streams when the server has no secret', async () => {
    const { app, cfg } = setup(true, false);
    const body = (await (await app.request(`/${cfg}/stream/tv/epgx:7.json`)).json()) as any;
    expect(body.streams[0].url).toBe(`${origin}/live/USER/PASS/7.m3u8`);
  });
});
