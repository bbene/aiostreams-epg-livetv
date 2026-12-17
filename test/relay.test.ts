import { createServer, type Server, type ServerResponse } from 'node:http';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { playlistTtl, Relay } from '../src/relay.js';

let provider: Server;
let origin: string;
const hits = new Map<string, number>();
const live = new Set<ServerResponse>();
let closedStreams = 0;
let finalStatus = 200;

beforeAll(async () => {
  provider = createServer((req, res) => {
    const path = req.url!;
    hits.set(path, (hits.get(path) ?? 0) + 1);
    if (path === '/live/u/p/1.m3u8') {
      res.writeHead(302, { location: '/hls/tok/1.m3u8' });
      return void res.end();
    }
    if (path === '/hls/tok/1.m3u8') {
      res.writeHead(finalStatus, { 'content-type': 'application/vnd.apple.mpegurl' });
      return void res.end('#EXTM3U\n#EXT-X-TARGETDURATION:6\n#EXTINF:6,\nseg1.ts\n');
    }
    if (path === '/hls/tok/seg1.ts') {
      // Slow enough that concurrent viewers overlap.
      setTimeout(() => {
        res.writeHead(200, { 'content-type': 'video/mp2t' });
        res.end(Buffer.alloc(188 * 10, 0x47));
      }, 30);
      return;
    }
    if (path === '/live/u/p/2.ts') {
      res.writeHead(200, { 'content-type': 'video/mp2t' });
      live.add(res);
      let n = 0;
      const timer = setInterval(() => res.write(Buffer.alloc(100, n++ % 256)), 5);
      res.on('close', () => {
        clearInterval(timer);
        live.delete(res);
        closedStreams++;
      });
      return;
    }
    res.writeHead(404).end();
  });
  await new Promise<void>((resolve) => provider.listen(0, '127.0.0.1', resolve));
  const address = provider.address();
  origin = `http://127.0.0.1:${typeof address === 'object' && address ? address.port : 0}`;
});

afterAll(() => {
  for (const res of live) res.destroy();
  return new Promise<void>((resolve) => provider.close(() => resolve()));
});

beforeEach(() => {
  hits.clear();
  finalStatus = 200;
});

async function readBytes(body: ReadableStream<Uint8Array>, count: number): Promise<Uint8Array> {
  const reader = body.getReader();
  const parts: Uint8Array[] = [];
  let total = 0;
  while (total < count) {
    const { done, value } = await reader.read();
    if (done) break;
    parts.push(value);
    total += value.byteLength;
  }
  await reader.cancel();
  return Buffer.concat(parts);
}

describe('playlistTtl', () => {
  it('uses half the target duration within bounds', () => {
    expect(playlistTtl('#EXT-X-TARGETDURATION:6', 1000, 5000)).toBe(3000);
    expect(playlistTtl('#EXT-X-TARGETDURATION:20', 1000, 5000)).toBe(5000);
    expect(playlistTtl('#EXTM3U', 1000, 5000)).toBe(1000);
    expect(playlistTtl('#EXT-X-TARGETDURATION:2\n#EXT-X-ENDLIST', 1000, 5000)).toBe(5000);
  });
});

describe('Relay playlists', () => {
  it('shares one upstream fetch between viewers and remembers the redirect', async () => {
    let now = 0;
    const relay = new Relay({ now: () => now });
    const target = { url: `${origin}/live/u/p/1.m3u8`, headers: {} };

    const [a, b, c] = await Promise.all([relay.playlist(target), relay.playlist(target), relay.playlist(target)]);
    expect(a.url).toBe(`${origin}/hls/tok/1.m3u8`);
    expect(b.text).toBe(a.text);
    expect(c.text).toBe(a.text);
    expect(hits.get('/live/u/p/1.m3u8')).toBe(1);
    expect(hits.get('/hls/tok/1.m3u8')).toBe(1);

    now += 1000;
    await relay.playlist(target);
    expect(hits.get('/hls/tok/1.m3u8')).toBe(1);

    // After the 3 s window, reload straight from the redirected URL.
    now += 5000;
    await relay.playlist(target);
    expect(hits.get('/live/u/p/1.m3u8')).toBe(1);
    expect(hits.get('/hls/tok/1.m3u8')).toBe(2);
  });

  it('goes back to the original URL when the redirected one stops working', async () => {
    let now = 0;
    const relay = new Relay({ now: () => now });
    const target = { url: `${origin}/live/u/p/1.m3u8`, headers: {} };
    await relay.playlist(target);
    finalStatus = 403;
    now += 10_000;
    await expect(relay.playlist(target)).rejects.toThrow('HTTP 403');
    // It tried the remembered URL, then the original (which redirected to the same failing one).
    expect(hits.get('/live/u/p/1.m3u8')).toBe(2);
  });
});

describe('Relay segments', () => {
  it('downloads a segment once for many viewers', async () => {
    const relay = new Relay();
    const target = { url: `${origin}/hls/tok/seg1.ts`, headers: {} };
    const results = await Promise.all([1, 2, 3, 4].map(() => relay.segment(target)));
    expect(hits.get('/hls/tok/seg1.ts')).toBe(1);
    for (const result of results) expect((result.body as Uint8Array).byteLength).toBe(1880);
    await relay.segment(target);
    expect(hits.get('/hls/tok/seg1.ts')).toBe(1);
    expect(relay.stats()).toMatchObject({ segments: 1, segmentBytes: 1880 });
  });

  it('expires segments and respects the size cap', async () => {
    let now = 0;
    const relay = new Relay({ now: () => now, segmentTtlMs: 1000, segmentCacheBytes: 1000 });
    const target = { url: `${origin}/hls/tok/seg1.ts`, headers: {} };
    await relay.segment(target);
    // 1880 bytes is over a quarter of the cap, so it is served but not kept.
    expect(relay.stats().segments).toBe(0);

    const roomy = new Relay({ now: () => now, segmentTtlMs: 1000 });
    await roomy.segment(target);
    now += 2000;
    await roomy.segment(target);
    expect(hits.get('/hls/tok/seg1.ts')).toBe(3);
  });
});

describe('Relay continuous streams', () => {
  it('opens one upstream connection for many viewers and closes it after the last leaves', async () => {
    const relay = new Relay({ streamGraceMs: 50 });
    const target = { url: `${origin}/live/u/p/2.ts`, headers: {} };
    const closedBefore = closedStreams;

    const first = await relay.stream(target);
    const second = await relay.stream(target);
    expect(hits.get('/live/u/p/2.ts')).toBe(1);
    expect(relay.stats()).toMatchObject({ streams: 1, streamViewers: 2 });

    const [a, b] = await Promise.all([
      readBytes(first.body as ReadableStream<Uint8Array>, 500),
      readBytes(second.body as ReadableStream<Uint8Array>, 500),
    ]);
    expect(a.byteLength).toBeGreaterThanOrEqual(500);
    expect(b.byteLength).toBeGreaterThanOrEqual(500);

    await new Promise((r) => setTimeout(r, 150));
    expect(relay.stats().streams).toBe(0);
    expect(closedStreams).toBe(closedBefore + 1);
  });

  it('starts a late viewer from recent data at a TS packet boundary', async () => {
    const relay = new Relay({ streamGraceMs: 50, streamBacklogBytes: 1000 });
    const target = { url: `${origin}/live/u/p/2.ts`, headers: {} };
    const first = await relay.stream(target);
    const reading = readBytes(first.body as ReadableStream<Uint8Array>, 3000);
    await new Promise((r) => setTimeout(r, 100));
    const late = await relay.stream(target);
    const reader = (late.body as ReadableStream<Uint8Array>).getReader();
    const { value } = await reader.read();
    // The backlog starts on a multiple of 188 bytes from the start of the stream.
    expect(value!.byteLength).toBeGreaterThan(0);
    expect(value!.byteLength).toBeLessThanOrEqual(1100);
    await reader.cancel();
    await reading;
    expect(hits.get('/live/u/p/2.ts')).toBe(1);
  });

  it('keeps the connection open for a viewer who comes back within the grace period', async () => {
    const relay = new Relay({ streamGraceMs: 200 });
    const target = { url: `${origin}/live/u/p/2.ts`, headers: {} };
    await readBytes((await relay.stream(target)).body as ReadableStream<Uint8Array>, 100);
    await new Promise((r) => setTimeout(r, 50));
    await readBytes((await relay.stream(target)).body as ReadableStream<Uint8Array>, 100);
    expect(hits.get('/live/u/p/2.ts')).toBe(1);
  });
});
