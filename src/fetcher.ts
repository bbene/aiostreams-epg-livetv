import { gunzipSync } from 'node:zlib';

export interface FetchOptions {
  /** Abort after this many milliseconds. */
  timeoutMs?: number;
  /** Refuse bodies larger than this many bytes (checked after decompression too). */
  maxBytes?: number;
  /** Previous ETag, sent as If-None-Match. */
  etag?: string;
  /** Previous Last-Modified, sent as If-Modified-Since. */
  lastModified?: string;
}

export type FetchResult =
  | { status: 'ok'; body: Buffer; etag?: string; lastModified?: string }
  | { status: 'not-modified' };

export type Fetcher = (url: string, options?: FetchOptions) => Promise<FetchResult>;

export class FetchError extends Error {}

const DEFAULT_TIMEOUT_MS = 60_000;
const DEFAULT_MAX_BYTES = 300 * 1024 * 1024;
const USER_AGENT = 'aiostreams-epg-livetv';

/**
 * Turns a Google Drive share link into a direct download link. Other URLs are
 * returned unchanged. `confirm=t` skips the virus-scan page Drive shows for
 * large files.
 */
export function resolveSourceUrl(url: string): string {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return url;
  }
  const host = parsed.hostname;
  if (host !== 'drive.google.com' && host !== 'docs.google.com') return url;

  const fromPath = parsed.pathname.match(/\/file\/d\/([\w-]+)/)?.[1];
  const id = fromPath ?? parsed.searchParams.get('id');
  if (!id) return url;
  return `https://drive.usercontent.google.com/download?id=${encodeURIComponent(id)}&export=download&confirm=t`;
}

function isGzip(body: Buffer): boolean {
  return body.length >= 2 && body[0] === 0x1f && body[1] === 0x8b;
}

/** Downloads a playlist or guide, following redirects and un-gzipping when needed. */
export const httpFetcher: Fetcher = async (url, options = {}) => {
  const maxBytes = options.maxBytes ?? DEFAULT_MAX_BYTES;
  const headers: Record<string, string> = { 'user-agent': USER_AGENT, 'accept-encoding': 'gzip' };
  if (options.etag) headers['if-none-match'] = options.etag;
  if (options.lastModified) headers['if-modified-since'] = options.lastModified;

  let response: Response;
  try {
    response = await fetch(resolveSourceUrl(url), {
      headers,
      redirect: 'follow',
      signal: AbortSignal.timeout(options.timeoutMs ?? DEFAULT_TIMEOUT_MS),
    });
  } catch (error) {
    throw new FetchError(`Could not reach source: ${(error as Error).message}`);
  }

  if (response.status === 304) return { status: 'not-modified' };
  if (!response.ok) throw new FetchError(`Source answered HTTP ${response.status}`);

  const declared = Number(response.headers.get('content-length') ?? 0);
  if (declared > maxBytes) throw new FetchError(`Source is larger than ${maxBytes} bytes`);

  const chunks: Buffer[] = [];
  let total = 0;
  if (response.body) {
    for await (const chunk of response.body) {
      total += chunk.byteLength;
      if (total > maxBytes) throw new FetchError(`Source is larger than ${maxBytes} bytes`);
      chunks.push(Buffer.from(chunk));
    }
  }
  let body = Buffer.concat(chunks);
  // Files such as epg.xml.gz arrive gzipped without a Content-Encoding header.
  if (isGzip(body)) {
    try {
      body = gunzipSync(body, { maxOutputLength: maxBytes });
    } catch (error) {
      throw new FetchError(`Could not unzip source: ${(error as Error).message}`);
    }
  }

  return {
    status: 'ok',
    body,
    etag: response.headers.get('etag') ?? undefined,
    lastModified: response.headers.get('last-modified') ?? undefined,
  };
};
