import { FetchError, type Fetcher } from './fetcher.js';
import { parseM3u, type M3uPlaylist } from './m3u.js';

interface Entry {
  playlist: M3uPlaylist;
  fetchedAt: number;
  usedAt: number;
  etag?: string;
  lastModified?: string;
}

export interface PlaylistStoreOptions {
  fetcher: Fetcher;
  /** How long a playlist counts as fresh. */
  ttlMs?: number;
  /** Most playlists kept in memory; the least recently used is dropped first. */
  maxEntries?: number;
  maxBytes?: number;
  now?: () => number;
  log?: (message: string) => void;
}

/**
 * Caches parsed playlists by URL. Users with the same playlist URL share one
 * copy. A stale copy is served at once while a background refresh runs, and
 * a failed refresh keeps the last good copy.
 */
export class PlaylistStore {
  private readonly entries = new Map<string, Entry>();
  private readonly inflight = new Map<string, Promise<Entry>>();
  /** Failed background refreshes: no retry before `retryAt`. */
  private readonly failures = new Map<string, { count: number; retryAt: number }>();
  private readonly ttlMs: number;
  private readonly maxEntries: number;
  private readonly now: () => number;
  private readonly log: (message: string) => void;

  constructor(private readonly options: PlaylistStoreOptions) {
    this.ttlMs = options.ttlMs ?? 60 * 60 * 1000;
    this.maxEntries = options.maxEntries ?? 50;
    this.now = options.now ?? Date.now;
    this.log = options.log ?? (() => {});
  }

  async get(url: string): Promise<M3uPlaylist> {
    const cached = this.entries.get(url);
    if (cached) {
      cached.usedAt = this.now();
      const failure = this.failures.get(url);
      if (
        this.now() - cached.fetchedAt > this.ttlMs &&
        !this.inflight.has(url) &&
        (!failure || this.now() >= failure.retryAt)
      ) {
        this.backgroundRefresh(url, cached, failure?.count ?? 0);
      }
      return cached.playlist;
    }
    return (await this.refresh(url)).playlist;
  }

  /** One background refresh at a time per URL, so a failure is logged once however many requests arrive. */
  private backgroundRefresh(url: string, cached: Entry, failures: number): void {
    this.refresh(url).then(
      () => {
        if (this.failures.delete(url)) this.log('Playlist refresh is working again');
      },
      (error: Error) => {
        // Back off (5, 10, 20, 40, then 60 minutes) so a down source isn't retried on every request.
        const count = failures + 1;
        const waitMs = Math.min(5 * 60_000 * 2 ** (count - 1), 60 * 60_000);
        this.failures.set(url, { count, retryAt: this.now() + waitMs });
        this.log(
          `Playlist refresh failed (${count === 1 ? 'first failure' : `${count} in a row`}): ${error.message}. ` +
            `Still serving the copy from ${Math.round((this.now() - cached.fetchedAt) / 60_000)} min ago; next try in ${waitMs / 60_000} min.`,
        );
      },
    );
  }

  private refresh(url: string): Promise<Entry> {
    const running = this.inflight.get(url);
    if (running) return running;

    const task = this.load(url).finally(() => this.inflight.delete(url));
    this.inflight.set(url, task);
    return task;
  }

  private async load(url: string): Promise<Entry> {
    const previous = this.entries.get(url);
    const result = await this.options.fetcher(url, {
      etag: previous?.etag,
      lastModified: previous?.lastModified,
      maxBytes: this.options.maxBytes,
    });

    let entry: Entry;
    if (result.status === 'not-modified') {
      if (!previous) throw new FetchError('Source answered 304 with nothing cached');
      entry = { ...previous, fetchedAt: this.now() };
    } else {
      const playlist = parseM3u(result.body.toString('utf8'));
      if (playlist.entries.length === 0) throw new FetchError('Playlist has no entries');
      entry = {
        playlist,
        fetchedAt: this.now(),
        usedAt: this.now(),
        etag: result.etag,
        lastModified: result.lastModified,
      };
    }

    this.entries.set(url, entry);
    this.evict();
    return entry;
  }

  private evict(): void {
    while (this.entries.size > this.maxEntries) {
      let oldestUrl: string | undefined;
      let oldest = Infinity;
      for (const [url, entry] of this.entries) {
        if (entry.usedAt < oldest) {
          oldest = entry.usedAt;
          oldestUrl = url;
        }
      }
      if (oldestUrl === undefined) return;
      this.entries.delete(oldestUrl);
    }
  }
}
