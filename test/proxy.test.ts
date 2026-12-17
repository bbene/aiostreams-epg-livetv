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
    expect(unsealTarget(sealTarget(target, SECRET), SECRET)).toEqual(target);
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

  function setup(proxyStreams: boolean, withSecret = true) {
    const secret = withSecret ? SECRET : undefined;
    const m3u = `#EXTM3U\n#EXTINF:-1 CUID="7" tvg-id="seven.us",Seven\n#EXTVLCOPT:http-user-agent=ProviderUA/2\n${origin}/live/USER/PASS/7.ts\n`;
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
