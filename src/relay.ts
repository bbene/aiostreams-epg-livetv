import { describeFetchError, hostOf } from './fetcher.js';
import type { ProxyTarget } from './proxy.js';

/**
 * Shares provider connections between viewers of the same stream.
 *
 * - Playlists: each upstream playlist is fetched at most once per refresh
 *   window, and a redirect (Xtream sends players to a tokenised URL) is
 *   remembered, so every viewer reuses one upstream session.
 * - Segments: each segment is downloaded once and served to every viewer
 *   from a size-capped memory cache.
 * - Continuous streams (raw .ts): one upstream connection per URL, copied
 *   to every viewer, and closed shortly after the last viewer leaves.
 */

export class RelayError extends Error {
  constructor(
    message: string,
    readonly status = 502,
  ) {
    super(message);
  }
}

export interface RelayOptions {
  /** Most bytes of segments kept in memory. */
  segmentCacheBytes?: number;
  /** How long a downloaded segment is kept. */
  segmentTtlMs?: number;
  /** Shortest and longest time a playlist is reused before refetching. */
  minPlaylistTtlMs?: number;
  maxPlaylistTtlMs?: number;
  /** How long a continuous stream stays open after its last viewer leaves. */
  streamGraceMs?: number;
  /** Bytes of recent stream data a new viewer starts with, so it reaches a keyframe sooner. */
  streamBacklogBytes?: number;
  /** A viewer this many bytes behind the stream is dropped, so it can't hold up memory. */
  maxViewerLagBytes?: number;
  now?: () => number;
  fetch?: typeof fetch;
}

export interface PlaylistResult {
  text: string;
  /** URL the playlist was finally served from, for resolving relative URIs. */
  url: string;
}

export interface BodyResult {
  status: number;
  headers: Headers;
  body: ReadableStream<Uint8Array> | Uint8Array | null;
}

interface PlaylistEntry {
  url: string;
  text: string;
  fetchedAt: number;
  ttlMs: number;
}

interface SegmentEntry {
  data: Uint8Array;
  contentType: string;
  at: number;
}

const PASS_HEADERS = ['content-type', 'content-range', 'accept-ranges'];

function upstreamHeaders(target: ProxyTarget, range?: string): Headers {
  const headers = new Headers({ 'user-agent': 'Mozilla/5.0' });
  for (const [name, value] of Object.entries(target.headers)) headers.set(name, value);
  if (range) headers.set('range', range);
  return headers;
}

function keyOf(target: ProxyTarget): string {
  return JSON.stringify([target.url, target.headers]);
}

/** Reuse window for a live playlist: half its target duration, within bounds. */
export function playlistTtl(text: string, min: number, max: number): number {
  if (/#EXT-X-ENDLIST/.test(text)) return max;
  const target = Number(text.match(/#EXT-X-TARGETDURATION:\s*(\d+(?:\.\d+)?)/)?.[1]);
  const half = Number.isFinite(target) && target > 0 ? (target * 1000) / 2 : min;
  return Math.min(max, Math.max(min, half));
}

export class Relay {
  private readonly playlists = new Map<string, PlaylistEntry>();
  private readonly playlistLoads = new Map<string, Promise<PlaylistEntry>>();
  private readonly segments = new Map<string, SegmentEntry>();
  private readonly segmentLoads = new Map<string, Promise<SegmentEntry>>();
  private segmentBytes = 0;
  private readonly hubs = new Map<string, StreamHub>();
  private readonly opts: Required<Omit<RelayOptions, 'fetch'>> & { fetch: typeof fetch };

  constructor(options: RelayOptions = {}) {
    this.opts = {
      segmentCacheBytes: options.segmentCacheBytes ?? 256 * 1024 * 1024,
      segmentTtlMs: options.segmentTtlMs ?? 120_000,
      minPlaylistTtlMs: options.minPlaylistTtlMs ?? 1000,
      maxPlaylistTtlMs: options.maxPlaylistTtlMs ?? 5000,
      streamGraceMs: options.streamGraceMs ?? 5000,
      streamBacklogBytes: options.streamBacklogBytes ?? 2 * 1024 * 1024,
      maxViewerLagBytes: options.maxViewerLagBytes ?? 32 * 1024 * 1024,
      now: options.now ?? Date.now,
      fetch: options.fetch ?? fetch,
    };
  }

  /** Counts for the debug page and tests. */
  stats() {
    let viewers = 0;
    for (const hub of this.hubs.values()) viewers += hub.viewerCount;
    return {
      playlists: this.playlists.size,
      segments: this.segments.size,
      segmentBytes: this.segmentBytes,
      streams: this.hubs.size,
      streamViewers: viewers,
    };
  }

  // ---- Playlists ----

  async playlist(target: ProxyTarget): Promise<PlaylistResult> {
    const key = keyOf(target);
    const cached = this.playlists.get(key);
    if (cached && this.opts.now() - cached.fetchedAt < cached.ttlMs) return { text: cached.text, url: cached.url };

    let load = this.playlistLoads.get(key);
    if (!load) {
      load = this.loadPlaylist(target, cached).finally(() => this.playlistLoads.delete(key));
      this.playlistLoads.set(key, load);
    }
    const entry = await load;
    return { text: entry.text, url: entry.url };
  }

  private async loadPlaylist(target: ProxyTarget, previous?: PlaylistEntry): Promise<PlaylistEntry> {
    // Reload from the remembered (redirected) URL so the provider sees one
    // session; go back to the original URL only if that one stops working.
    if (previous && previous.url !== target.url) {
      try {
        return this.storePlaylist(target, await this.fetchPlaylist(previous.url, target));
      } catch {
        // Fall through to the original URL.
      }
    }
    return this.storePlaylist(target, await this.fetchPlaylist(target.url, target));
  }

  private async fetchPlaylist(url: string, target: ProxyTarget): Promise<PlaylistResult> {
    let response: Response;
    try {
      response = await this.opts.fetch(url, {
        headers: upstreamHeaders(target),
        redirect: 'follow',
        signal: AbortSignal.timeout(15_000),
      });
    } catch (error) {
      throw new RelayError(`Could not reach the stream at ${hostOf(target.url)}: ${describeFetchError(error)}`);
    }
    if (!response.ok) {
      await response.body?.cancel();
      throw new RelayError(`Stream answered HTTP ${response.status}`);
    }
    return { text: await response.text(), url: response.url || url };
  }

  private storePlaylist(target: ProxyTarget, result: PlaylistResult): PlaylistEntry {
    const entry: PlaylistEntry = {
      ...result,
      fetchedAt: this.opts.now(),
      ttlMs: playlistTtl(result.text, this.opts.minPlaylistTtlMs, this.opts.maxPlaylistTtlMs),
    };
    this.playlists.set(keyOf(target), entry);
    // Playlists are small, but drop ones nobody has asked for in a while.
    if (this.playlists.size > 500) {
      const cutoff = this.opts.now() - 60_000;
      for (const [key, value] of this.playlists) if (value.fetchedAt < cutoff) this.playlists.delete(key);
    }
    return entry;
  }

  // ---- Segments ----

  /** A playlist segment, shared through the cache. Range requests go straight through. */
  async segment(target: ProxyTarget, range?: string, signal?: AbortSignal): Promise<BodyResult> {
    if (range) return this.passThrough(target, range, signal);

    const key = keyOf(target);
    this.expireSegments();
    const cached = this.segments.get(key);
    if (cached) return this.segmentResult(cached);

    let load = this.segmentLoads.get(key);
    if (!load) {
      load = this.loadSegment(target).finally(() => this.segmentLoads.delete(key));
      this.segmentLoads.set(key, load);
    }
    return this.segmentResult(await load);
  }

  private segmentResult(entry: SegmentEntry): BodyResult {
    return {
      status: 200,
      headers: new Headers({ 'content-type': entry.contentType, 'content-length': String(entry.data.byteLength) }),
      body: entry.data,
    };
  }

  private async loadSegment(target: ProxyTarget): Promise<SegmentEntry> {
    let response: Response;
    try {
      response = await this.opts.fetch(target.url, {
        headers: upstreamHeaders(target),
        redirect: 'follow',
        signal: AbortSignal.timeout(60_000),
      });
    } catch (error) {
      throw new RelayError(`Could not reach the stream at ${hostOf(target.url)}: ${describeFetchError(error)}`);
    }
    if (!response.ok) {
      await response.body?.cancel();
      throw new RelayError(`Stream answered HTTP ${response.status}`);
    }
    const data = new Uint8Array(await response.arrayBuffer());
    const entry: SegmentEntry = {
      data,
      contentType: response.headers.get('content-type') ?? 'video/mp2t',
      at: this.opts.now(),
    };
    if (data.byteLength <= this.opts.segmentCacheBytes / 4) {
      this.segments.set(keyOf(target), entry);
      this.segmentBytes += data.byteLength;
      this.evictSegments();
    }
    return entry;
  }

  private expireSegments(): void {
    const cutoff = this.opts.now() - this.opts.segmentTtlMs;
    for (const [key, entry] of this.segments) {
      // Map order is insertion order, so the oldest come first.
      if (entry.at >= cutoff) break;
      this.segments.delete(key);
      this.segmentBytes -= entry.data.byteLength;
    }
  }

  private evictSegments(): void {
    for (const [key, entry] of this.segments) {
      if (this.segmentBytes <= this.opts.segmentCacheBytes) break;
      this.segments.delete(key);
      this.segmentBytes -= entry.data.byteLength;
    }
  }

  // ---- Continuous streams ----

  /** A continuous stream (such as raw MPEG-TS), shared by every viewer of the same URL. */
  async stream(target: ProxyTarget, range?: string, signal?: AbortSignal): Promise<BodyResult> {
    if (range) return this.passThrough(target, range, signal);
    const key = keyOf(target);
    let hub = this.hubs.get(key);
    if (!hub || hub.closed) {
      hub = new StreamHub(target, this.opts, () => {
        if (this.hubs.get(key) === hub) this.hubs.delete(key);
      });
      this.hubs.set(key, hub);
    }
    return hub.join(signal);
  }

  /** Streams one request straight through, for range requests the caches can't answer. */
  private async passThrough(target: ProxyTarget, range: string | undefined, signal?: AbortSignal): Promise<BodyResult> {
    let response: Response;
    try {
      response = await this.opts.fetch(target.url, { headers: upstreamHeaders(target, range), redirect: 'follow', signal });
    } catch (error) {
      throw new RelayError(`Could not reach the stream at ${hostOf(target.url)}: ${describeFetchError(error)}`);
    }
    if (!response.ok) {
      await response.body?.cancel();
      throw new RelayError(`Stream answered HTTP ${response.status}`);
    }
    const headers = new Headers();
    for (const name of PASS_HEADERS) {
      const value = response.headers.get(name);
      if (value) headers.set(name, value);
    }
    // fetch() un-gzips bodies, so a compressed Content-Length would be wrong.
    const length = response.headers.get('content-length');
    if (length && !response.headers.get('content-encoding')) headers.set('content-length', length);
    return { status: response.status, headers, body: response.body };
  }
}

interface Viewer {
  controller: ReadableStreamDefaultController<Uint8Array>;
}

/** One upstream connection, copied to every viewer. */
class StreamHub {
  private readonly viewers = new Set<Viewer>();
  private readonly abort = new AbortController();
  private started: Promise<Headers> | null = null;
  private backlog: Uint8Array[] = [];
  private backlogBytes = 0;
  private offset = 0;
  private idleTimer: ReturnType<typeof setTimeout> | null = null;
  closed = false;

  constructor(
    private readonly target: ProxyTarget,
    private readonly opts: Required<Omit<RelayOptions, 'fetch'>> & { fetch: typeof fetch },
    private readonly onClose: () => void,
  ) {}

  get viewerCount(): number {
    return this.viewers.size;
  }

  async join(signal?: AbortSignal): Promise<BodyResult> {
    this.started ??= this.start();
    let headers: Headers;
    try {
      headers = await this.started;
    } catch (error) {
      this.close();
      throw error;
    }
    if (this.closed) throw new RelayError('Stream ended');

    let viewer: Viewer | undefined;
    const body = new ReadableStream<Uint8Array>(
      {
        start: (controller) => {
          viewer = { controller };
          // Start from recent data, cut at an MPEG-TS packet boundary when the stream looks like TS.
          const recent = this.recentBytes();
          if (recent.byteLength > 0) controller.enqueue(recent);
          this.viewers.add(viewer);
          if (this.idleTimer) clearTimeout(this.idleTimer);
          this.idleTimer = null;
        },
        cancel: () => {
          if (viewer) this.leave(viewer);
        },
      },
      new ByteLengthQueuingStrategy({ highWaterMark: 0 }),
    );
    signal?.addEventListener('abort', () => viewer && this.leave(viewer), { once: true });
    return { status: 200, headers: new Headers({ 'content-type': headers.get('content-type') ?? 'video/mp2t' }), body };
  }

  private recentBytes(): Uint8Array {
    if (this.backlogBytes === 0) return new Uint8Array();
    const all = new Uint8Array(this.backlogBytes);
    let at = 0;
    for (const chunk of this.backlog) {
      all.set(chunk, at);
      at += chunk.byteLength;
    }
    // Absolute stream position of the backlog's first byte, aligned to 188-byte TS packets.
    const firstOffset = this.offset - this.backlogBytes;
    const skip = (188 - (firstOffset % 188)) % 188;
    return all.subarray(Math.min(skip, all.byteLength));
  }

  private async start(): Promise<Headers> {
    let response: Response;
    try {
      response = await this.opts.fetch(this.target.url, {
        headers: upstreamHeaders(this.target),
        redirect: 'follow',
        signal: this.abort.signal,
      });
    } catch (error) {
      throw new RelayError(`Could not reach the stream at ${hostOf(this.target.url)}: ${describeFetchError(error)}`);
    }
    if (!response.ok || !response.body) {
      await response.body?.cancel();
      throw new RelayError(`Stream answered HTTP ${response.status}`);
    }
    void this.pump(response.body);
    return response.headers;
  }

  private async pump(body: ReadableStream<Uint8Array>): Promise<void> {
    const reader = body.getReader();
    try {
      while (!this.closed) {
        const { done, value } = await reader.read();
        if (done) break;
        this.offset += value.byteLength;
        this.backlog.push(value);
        this.backlogBytes += value.byteLength;
        while (this.backlog.length > 1 && this.backlogBytes - this.backlog[0]!.byteLength >= this.opts.streamBacklogBytes) {
          this.backlogBytes -= this.backlog.shift()!.byteLength;
        }
        for (const viewer of this.viewers) {
          const lag = -(viewer.controller.desiredSize ?? 0);
          if (lag > this.opts.maxViewerLagBytes) {
            this.leave(viewer, new RelayError('Viewer fell too far behind'));
            continue;
          }
          try {
            viewer.controller.enqueue(value);
          } catch {
            this.leave(viewer);
          }
        }
      }
    } catch {
      // Upstream failed or was aborted: end every viewer below.
    } finally {
      reader.releaseLock();
      for (const viewer of this.viewers) {
        try {
          viewer.controller.close();
        } catch {
          // Already closed.
        }
      }
      this.viewers.clear();
      this.close();
    }
  }

  private leave(viewer: Viewer, error?: Error): void {
    if (!this.viewers.delete(viewer)) return;
    if (error) {
      try {
        viewer.controller.error(error);
      } catch {
        // Already closed.
      }
    }
    if (this.viewers.size === 0 && !this.closed) {
      this.idleTimer = setTimeout(() => {
        if (this.viewers.size === 0) this.close();
      }, this.opts.streamGraceMs);
    }
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    if (this.idleTimer) clearTimeout(this.idleTimer);
    this.abort.abort();
    this.onClose();
  }
}
