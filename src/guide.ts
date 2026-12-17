import { createHash } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import { rename, rm, stat } from 'node:fs/promises';
import { join } from 'node:path';
import { DatabaseSync, type StatementSync } from 'node:sqlite';
import { normalizeName } from './channels.js';
import type { Downloader } from './fetcher.js';
import { openGuideFile, parseXmltv } from './xmltv.js';

const SCHEMA_VERSION = '1';
const HOUR = 60 * 60 * 1000;
const DAY = 24 * HOUR;

export interface Programme {
  start: number;
  stop: number;
  title: string;
  subTitle?: string;
  desc?: string;
  icon?: string;
  categories: string[];
  season?: number;
  episode?: number;
  cast: string[];
  directors: string[];
  live: boolean;
  isNew: boolean;
}

export interface GuideChannel {
  id: string;
  icon?: string;
}

interface ProgrammeRow {
  start: number;
  stop: number;
  title: string;
  sub_title: string | null;
  descr: string | null;
  icon: string | null;
  categories: string;
  season: number | null;
  episode: number | null;
  cast_json: string;
  directors: string;
  live: number;
  is_new: number;
}

/** A parsed XMLTV guide, held in a SQLite file. */
export class Guide {
  private readonly byId: StatementSync;
  private readonly byIdLower: StatementSync;
  private readonly byName: StatementSync;
  private readonly inRange: StatementSync;
  readonly fetchedAt: number;
  readonly etag?: string;
  readonly lastModified?: string;
  readonly channelCount: number;
  readonly programmeCount: number;

  constructor(
    readonly url: string,
    private readonly db: DatabaseSync,
  ) {
    const meta = Object.fromEntries(
      (db.prepare('SELECT key, value FROM meta').all() as { key: string; value: string }[]).map((r) => [r.key, r.value]),
    );
    this.fetchedAt = Number(meta.fetched_at ?? 0);
    this.etag = meta.etag || undefined;
    this.lastModified = meta.last_modified || undefined;
    this.channelCount = Number(meta.channels ?? 0);
    this.programmeCount = Number(meta.programmes ?? 0);
    this.byId = db.prepare('SELECT id, icon FROM channels WHERE id = ?');
    this.byIdLower = db.prepare('SELECT id, icon FROM channels WHERE id_lower = ? LIMIT 1');
    this.byName = db.prepare(
      'SELECT c.id, c.icon FROM channel_names n JOIN channels c ON c.id = n.channel_id WHERE n.norm = ? LIMIT 1',
    );
    this.inRange = db.prepare(
      'SELECT * FROM programmes WHERE channel_id = ? AND start < ? AND stop > ? ORDER BY start',
    );
  }

  /** The version used in cache keys: changes whenever the guide is re-imported. */
  get version(): string {
    return `${this.url}@${this.fetchedAt}`;
  }

  channel(id: string): GuideChannel | undefined {
    return this.row(this.byId.get(id));
  }

  channelIgnoringCase(id: string): GuideChannel | undefined {
    return this.row(this.byIdLower.get(id.toLowerCase()));
  }

  channelByName(name: string): GuideChannel | undefined {
    const norm = normalizeName(name);
    return norm ? this.row(this.byName.get(norm)) : undefined;
  }

  /** Programmes on a channel that overlap [from, to), in Unix milliseconds. */
  programmes(channelId: string, from: number, to: number): Programme[] {
    return (this.inRange.all(channelId, to, from) as unknown as ProgrammeRow[]).map((r) => ({
      start: r.start,
      stop: r.stop,
      title: r.title,
      subTitle: r.sub_title ?? undefined,
      desc: r.descr ?? undefined,
      icon: r.icon ?? undefined,
      categories: JSON.parse(r.categories) as string[],
      season: r.season ?? undefined,
      episode: r.episode ?? undefined,
      cast: JSON.parse(r.cast_json) as string[],
      directors: JSON.parse(r.directors) as string[],
      live: r.live === 1,
      isNew: r.is_new === 1,
    }));
  }

  close(): void {
    this.db.close();
  }

  private row(value: unknown): GuideChannel | undefined {
    if (!value) return undefined;
    const r = value as { id: string; icon: string | null };
    return { id: r.id, icon: r.icon ?? undefined };
  }
}

export interface ImportOptions {
  url: string;
  etag?: string;
  lastModified?: string;
  now: number;
  /** Keep programmes that ended at most this long ago. */
  keepPastMs?: number;
  /** Keep programmes that start at most this far ahead. */
  keepFutureMs?: number;
}

/** Parses an XMLTV file into a new SQLite file at `dbPath`. */
export async function importGuide(sourcePath: string, dbPath: string, options: ImportOptions): Promise<void> {
  await rm(dbPath, { force: true });
  const db = new DatabaseSync(dbPath);
  try {
    db.exec(`
      PRAGMA journal_mode = OFF;
      PRAGMA synchronous = OFF;
      CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT);
      CREATE TABLE channels (id TEXT PRIMARY KEY, id_lower TEXT NOT NULL, icon TEXT);
      CREATE TABLE channel_names (norm TEXT NOT NULL, channel_id TEXT NOT NULL);
      CREATE TABLE programmes (
        channel_id TEXT NOT NULL, start INTEGER NOT NULL, stop INTEGER,
        title TEXT NOT NULL, sub_title TEXT, descr TEXT, icon TEXT, categories TEXT NOT NULL,
        season INTEGER, episode INTEGER, cast_json TEXT NOT NULL, directors TEXT NOT NULL,
        live INTEGER NOT NULL, is_new INTEGER NOT NULL
      );
    `);
    const insertChannel = db.prepare('INSERT OR IGNORE INTO channels (id, id_lower, icon) VALUES (?, ?, ?)');
    const insertName = db.prepare('INSERT INTO channel_names (norm, channel_id) VALUES (?, ?)');
    const insertProgramme = db.prepare(
      'INSERT INTO programmes VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
    );
    const oldest = options.now - (options.keepPastMs ?? 2 * DAY);
    const newest = options.now + (options.keepFutureMs ?? 8 * DAY);
    let channels = 0;
    let programmes = 0;

    db.exec('BEGIN');
    await parseXmltv(await openGuideFile(sourcePath), {
      channel(channel) {
        const result = insertChannel.run(channel.id, channel.id.toLowerCase(), channel.icon ?? null);
        if (Number(result.changes) === 0) return;
        channels++;
        const norms = new Set(channel.names.map(normalizeName).filter(Boolean));
        for (const norm of norms) insertName.run(norm, channel.id);
      },
      programme(p) {
        if (p.start > newest || (p.stop ?? p.start) < oldest) return;
        programmes++;
        insertProgramme.run(
          p.channel,
          p.start,
          p.stop ?? null,
          p.title,
          p.subTitle ?? null,
          p.desc ?? null,
          p.icon ?? null,
          JSON.stringify(p.categories),
          p.season ?? null,
          p.episode ?? null,
          JSON.stringify(p.cast),
          JSON.stringify(p.directors),
          p.live ? 1 : 0,
          p.isNew ? 1 : 0,
        );
      },
    });

    db.exec(`
      CREATE INDEX programmes_channel_start ON programmes (channel_id, start);
      CREATE INDEX channel_names_norm ON channel_names (norm);
      CREATE INDEX channels_id_lower ON channels (id_lower);
      -- Programmes without a stop time end when the next one starts, or after an hour.
      UPDATE programmes SET stop = COALESCE(
        (SELECT MIN(p2.start) FROM programmes p2 WHERE p2.channel_id = programmes.channel_id AND p2.start > programmes.start),
        start + ${HOUR}
      ) WHERE stop IS NULL;
    `);
    const setMeta = db.prepare('INSERT OR REPLACE INTO meta (key, value) VALUES (?, ?)');
    setMeta.run('schema', SCHEMA_VERSION);
    setMeta.run('url', options.url);
    setMeta.run('fetched_at', String(options.now));
    setMeta.run('etag', options.etag ?? '');
    setMeta.run('last_modified', options.lastModified ?? '');
    setMeta.run('channels', String(channels));
    setMeta.run('programmes', String(programmes));
    db.exec('COMMIT');
  } catch (error) {
    db.close();
    await rm(dbPath, { force: true });
    throw error;
  }
  db.close();
}

export interface GuideStoreOptions {
  downloader: Downloader;
  cacheDir: string;
  /** How long a guide counts as fresh. */
  ttlMs?: number;
  maxBytes?: number;
  now?: () => number;
  log?: (message: string) => void;
}

/**
 * Keeps one SQLite file per guide URL in `cacheDir`. Guides survive restarts,
 * stale guides are served while a background refresh runs, and a failed
 * refresh keeps the last good copy.
 */
export class GuideStore {
  private readonly guides = new Map<string, Guide>();
  private readonly inflight = new Map<string, Promise<Guide>>();
  private readonly ttlMs: number;
  private readonly now: () => number;
  private readonly log: (message: string) => void;

  constructor(private readonly options: GuideStoreOptions) {
    mkdirSync(options.cacheDir, { recursive: true });
    this.ttlMs = options.ttlMs ?? 4 * HOUR;
    this.now = options.now ?? Date.now;
    this.log = options.log ?? (() => {});
  }

  async get(url: string): Promise<Guide> {
    let guide = this.guides.get(url) ?? (await this.openFromDisk(url));
    if (!guide) return this.refresh(url);
    if (this.now() - guide.fetchedAt > this.ttlMs) {
      this.refresh(url).catch((error: Error) => this.log(`Guide refresh failed: ${error.message}`));
    }
    return guide;
  }

  close(): void {
    for (const guide of this.guides.values()) guide.close();
    this.guides.clear();
  }

  private paths(url: string) {
    const hash = createHash('sha256').update(url).digest('hex').slice(0, 24);
    const base = join(this.options.cacheDir, `guide-${hash}`);
    return { db: `${base}.sqlite`, download: `${base}.download`, building: `${base}.building` };
  }

  private async openFromDisk(url: string): Promise<Guide | undefined> {
    const { db: path } = this.paths(url);
    try {
      await stat(path);
    } catch {
      return undefined;
    }
    try {
      const db = new DatabaseSync(path, { readOnly: true });
      const schema = db.prepare("SELECT value FROM meta WHERE key = 'schema'").get() as { value: string } | undefined;
      if (schema?.value !== SCHEMA_VERSION) {
        db.close();
        return undefined;
      }
      const guide = new Guide(url, db);
      this.guides.set(url, guide);
      return guide;
    } catch (error) {
      this.log(`Ignoring unreadable cached guide: ${(error as Error).message}`);
      return undefined;
    }
  }

  private refresh(url: string): Promise<Guide> {
    const running = this.inflight.get(url);
    if (running) return running;
    const task = this.load(url).finally(() => this.inflight.delete(url));
    this.inflight.set(url, task);
    return task;
  }

  private async load(url: string): Promise<Guide> {
    const previous = this.guides.get(url);
    const paths = this.paths(url);
    const started = this.now();
    const result = await this.options.downloader(url, paths.download, {
      etag: previous?.etag,
      lastModified: previous?.lastModified,
      maxBytes: this.options.maxBytes,
    });

    if (result.status === 'not-modified' && previous) {
      // Same file upstream: keep the data, but re-import tomorrow anyway so old programmes age out.
      if (started - previous.fetchedAt < DAY) {
        const db = new DatabaseSync(paths.db);
        db.prepare("UPDATE meta SET value = ? WHERE key = 'fetched_at'").run(String(started));
        db.close();
        return this.swap(url, paths.db);
      }
      return this.reload(url);
    }
    if (result.status === 'not-modified') return this.reload(url);

    try {
      await importGuide(paths.download, paths.building, {
        url,
        etag: result.etag,
        lastModified: result.lastModified,
        now: started,
      });
    } finally {
      await rm(paths.download, { force: true });
    }
    await rename(paths.building, paths.db);
    const guide = this.swap(url, paths.db);
    this.log(`Imported guide: ${guide.channelCount} channels, ${guide.programmeCount} programmes in ${this.now() - started} ms`);
    return guide;
  }

  /** Downloads again without conditional headers. */
  private async reload(url: string): Promise<Guide> {
    const previous = this.guides.get(url);
    this.guides.delete(url);
    try {
      return await this.load(url);
    } catch (error) {
      if (previous) this.guides.set(url, previous);
      throw error;
    }
  }

  private swap(url: string, path: string): Guide {
    const old = this.guides.get(url);
    const guide = new Guide(url, new DatabaseSync(path, { readOnly: true }));
    this.guides.set(url, guide);
    // Queries are synchronous, so nothing is mid-read on the old handle.
    old?.close();
    return guide;
  }
}
