import { createServer, type Server } from 'node:http';
import { gzipSync } from 'node:zlib';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { FetchError, httpFetcher, resolveSourceUrl } from '../src/fetcher.js';

describe('resolveSourceUrl', () => {
  it('rewrites Google Drive share links', () => {
    const direct = 'https://drive.usercontent.google.com/download?id=abc_123-X&export=download&confirm=t';
    expect(resolveSourceUrl('https://drive.google.com/file/d/abc_123-X/view?usp=sharing')).toBe(direct);
    expect(resolveSourceUrl('https://drive.google.com/open?id=abc_123-X')).toBe(direct);
    expect(resolveSourceUrl('https://drive.google.com/uc?id=abc_123-X&export=download')).toBe(direct);
  });

  it('leaves other URLs alone', () => {
    expect(resolveSourceUrl('https://example.com/a.m3u')).toBe('https://example.com/a.m3u');
  });
});

describe('httpFetcher', () => {
  let server: Server;
  let base: string;

  beforeAll(async () => {
    server = createServer((req, res) => {
      if (req.url === '/plain') {
        res.setHeader('etag', '"v1"');
        if (req.headers['if-none-match'] === '"v1"') return void res.writeHead(304).end();
        return void res.end('#EXTM3U');
      }
      if (req.url === '/file.gz') return void res.end(gzipSync('<tv></tv>'));
      if (req.url === '/big') return void res.end('x'.repeat(2000));
      res.writeHead(404).end();
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const address = server.address();
    base = `http://127.0.0.1:${typeof address === 'object' && address ? address.port : 0}`;
  });

  afterAll(() => new Promise<void>((resolve) => server.close(() => resolve())));

  it('downloads and reports the etag', async () => {
    const result = await httpFetcher(`${base}/plain`);
    expect(result).toMatchObject({ status: 'ok', etag: '"v1"' });
    if (result.status === 'ok') expect(result.body.toString()).toBe('#EXTM3U');
  });

  it('answers not-modified for a matching etag', async () => {
    expect(await httpFetcher(`${base}/plain`, { etag: '"v1"' })).toEqual({ status: 'not-modified' });
  });

  it('un-gzips .gz files', async () => {
    const result = await httpFetcher(`${base}/file.gz`);
    if (result.status !== 'ok') throw new Error('expected ok');
    expect(result.body.toString()).toBe('<tv></tv>');
  });

  it('enforces the size cap and reports HTTP errors', async () => {
    await expect(httpFetcher(`${base}/big`, { maxBytes: 100 })).rejects.toThrow(FetchError);
    await expect(httpFetcher(`${base}/missing`)).rejects.toThrow('HTTP 404');
  });
});

describe('describeFetchError', () => {
  it('names the network cause behind "fetch failed"', async () => {
    const { describeFetchError, hostOf } = await import('../src/fetcher.js');
    const dns = Object.assign(new TypeError('fetch failed'), {
      cause: Object.assign(new Error('getaddrinfo ENOTFOUND x.example'), { code: 'ENOTFOUND' }),
    });
    expect(describeFetchError(dns)).toBe('DNS lookup failed (host not found) (ENOTFOUND)');
    const many = Object.assign(new TypeError('fetch failed'), {
      cause: Object.assign(new AggregateError([Object.assign(new Error('x'), { code: 'ECONNREFUSED' })]), {}),
    });
    expect(describeFetchError(many)).toBe('connection refused (ECONNREFUSED)');
    expect(describeFetchError(Object.assign(new Error('t'), { name: 'TimeoutError' }), 60_000)).toBe('no response within 60s');
    expect(describeFetchError(new TypeError('fetch failed', { cause: new Error('other side closed') }))).toBe(
      'fetch failed: other side closed',
    );
    expect(hostOf('http://p.example:8080/get.php?username=U&password=P')).toBe('p.example:8080');
  });

  it('reports a refused connection with the host but not the path', async () => {
    const { httpFetcher } = await import('../src/fetcher.js');
    // Find a free port, then close it so nothing is listening there.
    const probe = createServer();
    await new Promise<void>((resolve) => probe.listen(0, '127.0.0.1', resolve));
    const port = (probe.address() as { port: number }).port;
    await new Promise<void>((resolve) => probe.close(() => resolve()));
    const error = await httpFetcher(`http://127.0.0.1:${port}/get.php?username=U&password=P`).catch((e: Error) => e);
    expect((error as Error).message).toBe(`Could not reach 127.0.0.1:${port}: connection refused (ECONNREFUSED)`);
  });
});
