import { readFileSync } from 'node:fs';
import { Hono, type Context } from 'hono';
import { cors } from 'hono/cors';
import { buildChannels, channelGroups, ID_PREFIX, type Channel, type ChannelSource } from './channels.js';
import { ConfigError, decodeConfig, encodeConfig, UserConfigSchema, type UserConfig } from './config.js';
import { configurePage } from './configure.js';
import { debugPage } from './debug.js';
import { FetchError } from './fetcher.js';
import type { Guide, GuideStore, Programme } from './guide.js';
import { headerGuideUrls, type M3uPlaylist } from './m3u.js';
import { MatchCache, type GuideMatch } from './matcher.js';
import { getConnInfo } from '@hono/node-server/conninfo';
import { FollowSession, firstVariant, mediaSegments, type SourceSegment } from './follow.js';
import { guessKind, isPlaylistUrl, proxyFileName, rewritePlaylist, sealTarget, unsealTarget, type ProxyTarget } from './proxy.js';
import { Relay, RelayError, type BodyResult } from './relay.js';
import type { PlaylistStore } from './store.js';

export const ADDON_ID = 'community.aiostreams.epg-livetv';
export const ADDON_VERSION = '0.7.4';
export const CATALOG_ID = 'channels';
export const PAGE_SIZE = 100;
const DEFAULT_NAME = 'Live TV (M3U + EPG)';
/** A virtual channel that plays whatever another TV is watching through the relay. */
export const WATCHING_ID = `${ID_PREFIX}_watching`;
const WATCHING_NAME = '▶ Watching now';
/** A channel counts as watched for this long after its last relayed request. */
const WATCHING_WINDOW_MS = 30_000;
/** A channel with no relay requests for this long has stopped; its next request means a TV tuned in. */
const STARTED_GAP_MS = 15_000;
/** Length of the "nothing is playing" slate segment, in seconds. */
const SLATE_SECONDS = 10;
const SLATE_SEGMENT = readFileSync(new URL('../assets/nothing-playing.ts', import.meta.url));
const WATCHING_LOGO = readFileSync(new URL('../assets/watching-now.png', import.meta.url));

/** A live playlist that repeats the slate forever, so players never reach an end. */
export function slatePlaylist(now: number): string {
  const sequence = Math.floor(now / (SLATE_SECONDS * 1000));
  const lines = [
    '#EXTM3U',
    '#EXT-X-VERSION:3',
    `#EXT-X-TARGETDURATION:${SLATE_SECONDS}`,
    `#EXT-X-MEDIA-SEQUENCE:${sequence}`,
    `#EXT-X-DISCONTINUITY-SEQUENCE:${sequence}`,
  ];
  for (let i = 0; i < 3; i++) {
    lines.push('#EXT-X-DISCONTINUITY', `#EXTINF:${SLATE_SECONDS}.0,`, `segment.ts?n=${sequence + i}`);
  }
  return `${lines.join('\n')}\n`;
}
const HOUR = 60 * 60 * 1000;
const DAY = 24 * HOUR;

export interface AppOptions {
  store: PlaylistStore;
  guides: GuideStore;
  /** Shares upstream connections between viewers. One is made when not given. */
  relay?: Relay;
  /** Encrypts configs when set. */
  secret?: string;
  /** Public base URL, such as https://tv.example.com. Derived from the request when unset. */
  baseUrl?: string;
  log?: (message: string) => void;
}

export interface CatalogExtra {
  genre?: string;
  skip: number;
  /** Start of the requested UTC day, in Unix milliseconds. */
  date?: number;
  ids?: string[];
}

/** Parses a Stremio extra segment such as `genre=News&skip=100&date=2026-11-05`. */
export function parseExtra(segment: string | undefined): CatalogExtra {
  const params = new URLSearchParams(segment ?? '');
  const skip = Number(params.get('skip') ?? 0);
  const dateText = params.get('date') ?? '';
  const date = /^\d{4}-\d{2}-\d{2}$/.test(dateText) ? Date.parse(`${dateText}T00:00:00Z`) : NaN;
  const ids = (params.get('ids') ?? '')
    .split(',')
    .map((id) => id.trim())
    .filter(Boolean);
  return {
    genre: params.get('genre') || undefined,
    skip: Number.isInteger(skip) && skip > 0 ? skip : 0,
    date: Number.isFinite(date) ? date : undefined,
    ids: ids.length > 0 ? ids : undefined,
  };
}

function channelMeta(channel: Channel, match?: GuideMatch | null) {
  const logo = channel.logo ?? match?.channel.icon;
  return {
    id: channel.id,
    type: 'tv',
    name: channel.name,
    logo,
    poster: logo,
    posterShape: 'square',
    genres: channel.group ? [channel.group] : undefined,
    channelNumber: channel.number,
    behaviorHints: { isLive: true },
  };
}

function programmeVideo(channel: Channel, p: Programme, shiftMs: number) {
  const start = new Date(p.start + shiftMs).toISOString();
  const overview = [p.subTitle, p.desc].filter(Boolean).join(': ') || undefined;
  return {
    id: `${channel.id}:${Math.floor((p.start + shiftMs) / 1000)}`,
    title: p.title,
    released: start,
    startTime: start,
    endTime: new Date(p.stop + shiftMs).toISOString(),
    overview,
    thumbnail: p.icon,
    genres: p.categories.length > 0 ? p.categories : undefined,
    season: p.season,
    episode: p.episode,
    cast: p.cast.length > 0 ? p.cast : undefined,
    directors: p.directors.length > 0 ? p.directors : undefined,
  };
}

const XTREAM_TS = /^(https?:\/\/[^/]+\/live\/[^/]+\/[^/]+\/[^/.]+)\.ts$/i;

/** The HLS version of an Xtream live URL, which most providers serve alongside .ts. */
export function xtreamHlsUrl(url: string): string | undefined {
  const match = url.match(XTREAM_TS);
  return match ? `${match[1]}.m3u8` : undefined;
}

interface StreamOptions {
  addonName: string;
  xtreamHls: boolean;
  /** Turns an upstream URL into a proxied one; undefined means streams go direct. */
  proxy?: (target: ProxyTarget) => string;
}

function channelStreams(channel: Channel, options: StreamOptions) {
  const variants = channel.sources.flatMap((source): { source: ChannelSource; url: string; format?: string }[] => {
    const hls = options.xtreamHls ? xtreamHlsUrl(source.url) : undefined;
    return hls
      ? [
          { source, url: hls, format: 'HLS' },
          { source, url: source.url, format: 'TS' },
        ]
      : [{ source, url: source.url, format: undefined }];
  });
  return variants.map(({ source, url, format }) => {
    const hls = /\.m3u8(\?|$)/i.test(url);
    const hasHeaders = Object.keys(source.headers).length > 0;
    const description = format ? `${source.title}\n${format}` : source.title;
    const behaviorHints = { bingeGroup: `${ADDON_ID}:${channel.id}` };
    if (options.proxy) {
      // The proxy sends the provider's headers itself and adds CORS, so HLS is web-ready.
      return {
        url: options.proxy({ url, headers: source.headers, channel: channel.id }),
        name: options.addonName,
        description,
        behaviorHints: { ...behaviorHints, notWebReady: hls ? undefined : true },
      };
    }
    return {
      url,
      name: options.addonName,
      description,
      behaviorHints: {
        ...behaviorHints,
        notWebReady: !hls || hasHeaders ? true : undefined,
        proxyHeaders: hasHeaders ? { request: source.headers } : undefined,
      },
    };
  });
}

export function buildManifest(config: UserConfig | undefined, genres: string[]) {
  return {
    id: ADDON_ID,
    version: ADDON_VERSION,
    name: config?.name ?? DEFAULT_NAME,
    description: 'Live TV channels from your own M3U playlist and XMLTV guide, such as those from EPGenius.',
    types: ['tv'],
    idPrefixes: [ID_PREFIX],
    resources: [
      'catalog',
      { name: 'meta', types: ['tv'], idPrefixes: [ID_PREFIX] },
      { name: 'stream', types: ['tv'], idPrefixes: [ID_PREFIX] },
    ],
    catalogs: config
      ? [
          {
            type: 'tv',
            id: CATALOG_ID,
            name: config.name ?? 'Channels',
            extra: [
              { name: 'genre', options: genres, isRequired: false },
              { name: 'skip', isRequired: false },
              { name: 'date', isRequired: false },
              { name: 'ids', isRequired: false },
            ],
          },
        ]
      : [],
    behaviorHints: {
      configurable: true,
      configurationRequired: !config,
      epgProvider: config ? true : undefined,
    },
  };
}

/** Tidies BASE_URL: adds http:// when no scheme is given and drops trailing slashes. */
export function normalizeBaseUrl(value: string): string {
  const trimmed = value.trim().replace(/\/+$/, '');
  return /^https?:\/\//i.test(trimmed) ? trimmed : `http://${trimmed}`;
}

function baseUrlFor(c: Context, configured?: string): string {
  if (configured) return normalizeBaseUrl(configured);
  const url = new URL(c.req.url);
  const proto = c.req.header('x-forwarded-proto')?.split(',')[0]?.trim() || url.protocol.replace(':', '');
  const host = c.req.header('x-forwarded-host')?.split(',')[0]?.trim() || url.host;
  return `${proto}://${host}`;
}

function cached(c: Context, seconds: number) {
  c.header('Cache-Control', `public, max-age=${seconds}, stale-while-revalidate=${seconds * 4}`);
}

function stripJson(segment: string): string {
  return decodeURIComponent(segment.replace(/\.json$/, ''));
}

export interface Lineup {
  playlist: M3uPlaylist;
  channels: Channel[];
  guideUrls: string[];
  guides: Guide[];
  guideErrors: { url: string; error: string }[];
  matches: Map<string, GuideMatch | null>;
}

export function createApp(options: AppOptions): Hono {
  const { store, secret } = options;
  const log = options.log ?? (() => {});
  const matchCache = new MatchCache();
  const relay = options.relay ?? new Relay();

  // Which channels are playing through the relay, per playlist.
  const lastSeen = new Map<string, number>();
  const openStreams = new Map<string, number>();
  /** Which devices asked for each channel recently: "address · player" → time. */
  const clientsSeen = new Map<string, Map<string, number>>();
  const clientOf = (c: Context): string => {
    let address = c.req.header('x-forwarded-for')?.split(',')[0]?.trim() || c.req.header('x-real-ip');
    if (!address) {
      try {
        address = getConnInfo(c).remote.address;
      } catch {
        // Not running under the Node server (tests).
      }
    }
    return `${address ?? 'unknown address'} · ${c.req.header('user-agent') ?? 'unknown player'}`;
  };
  const watchKey = (config: UserConfig, channelId: string) => `${config.m3uUrl}\n${channelId}`;
  /**
   * When a TV tuned to a channel: when it asked for the channel's streams, or
   * when the relay saw the channel start after a pause. The second matters
   * because AIOStreams reuses resolved streams for a few minutes, so a quick
   * channel change may never ask this addon for streams.
   */
  const tunedAt = new Map<string, number>();
  const relayOn = (config: UserConfig) => config.proxyStreams && Boolean(secret);
  /**
   * The channel Watching now should show: of the channels playing through the
   * relay now, the one a TV tuned to most recently.
   */
  const primaryChannel = (config: UserConfig, channels: Channel[]): Channel | undefined => {
    let best: Channel | undefined;
    let bestAt = -1;
    for (const channel of channels) {
      const key = watchKey(config, channel.id);
      const playing = (openStreams.get(key) ?? 0) > 0 || Date.now() - (lastSeen.get(key) ?? 0) < WATCHING_WINDOW_MS;
      if (!playing) continue;
      const at = tunedAt.get(key) ?? 0;
      if (at > bestAt) {
        best = channel;
        bestAt = at;
      }
    }
    return best;
  };
  const followSessions = new Map<string, FollowSession>();
  const followHeaders = new Map<string, Record<string, string>>();
  /** Puts the Watching now channel first when the relay is on. */
  const withWatching = (config: UserConfig, base: string, channels: Channel[]): Channel[] =>
    relayOn(config)
      ? [
          {
            id: WATCHING_ID,
            name: WATCHING_NAME,
            logo: `${base}/static/watching-now.png`,
            tvgShift: 0,
            sources: [],
          },
          ...channels,
        ]
      : channels;
  const byGenre = (channels: Channel[], genre?: string) =>
    genre ? channels.filter((channel) => channel.group === genre) : channels;
  const app = new Hono();

  // Lets browser pages on public sites (such as a hosted AIOStreams) call an
  // addon on the local network, under Chrome's Private Network Access rules.
  app.use('*', async (c, next) => {
    await next();
    if (c.req.header('access-control-request-private-network') === 'true') {
      c.res.headers.set('Access-Control-Allow-Private-Network', 'true');
    }
  });
  app.use('*', cors({ origin: '*' }));
  // Name the charset: without it some browsers and viewers read UTF-8 JSON as
  // Windows-1252 and show emoji group names as mojibake.
  app.use('*', async (c, next) => {
    await next();
    const type = c.res.headers.get('content-type');
    if (type?.startsWith('application/json') && !/charset=/i.test(type)) {
      c.res.headers.set('content-type', 'application/json; charset=utf-8');
    }
  });

  app.onError((error, c) => {
    if (error instanceof ConfigError) return c.json({ error: error.message }, 400);
    if (error instanceof FetchError) return c.json({ error: error.message }, 502);
    log(`Unhandled error on ${c.req.path}: ${error.stack ?? error.message}`);
    return c.json({ error: 'Internal error' }, 500);
  });

  const channelsFor = async (config: UserConfig) => buildChannels(await store.get(config.m3uUrl), config);

  /** Playlist, channels and guide matches. A guide that fails to load is skipped. */
  const lineupFor = async (config: UserConfig): Promise<Lineup> => {
    const playlist = await store.get(config.m3uUrl);
    const channels = buildChannels(playlist, config);
    const guideUrls = config.epgUrls.length > 0 ? config.epgUrls : headerGuideUrls(playlist);
    const results = await Promise.allSettled(guideUrls.map((url) => options.guides.get(url)));
    const guides: Guide[] = [];
    const guideErrors: Lineup['guideErrors'] = [];
    results.forEach((result, i) => {
      if (result.status === 'fulfilled') guides.push(result.value);
      else {
        const error = (result.reason as Error).message;
        guideErrors.push({ url: guideUrls[i]!, error });
        log(`Guide unavailable: ${error}`);
      }
    });
    const matches = matchCache.matches(playlist, channels, guides, config.overrides);
    return { playlist, channels, guideUrls, guides, guideErrors, matches };
  };

  app.get('/', (c) => c.redirect('/configure'));
  app.get('/health', (c) => c.json({ ok: true }));
  app.get('/static/watching-now.png', (c) => {
    c.header('Cache-Control', 'public, max-age=86400');
    return c.body(new Uint8Array(WATCHING_LOGO), 200, { 'content-type': 'image/png' });
  });
  app.get('/slate/index.m3u8', (c) =>
    c.body(slatePlaylist(Date.now()), 200, {
      'content-type': 'application/vnd.apple.mpegurl',
      'cache-control': 'no-store',
    }),
  );
  app.get('/slate/segment.ts', (c) =>
    c.body(new Uint8Array(SLATE_SEGMENT), 200, {
      'content-type': 'video/mp2t',
      'cache-control': 'public, max-age=86400',
    }),
  );
  app.get('/configure', (c) => c.html(configurePage({ encrypted: Boolean(secret) })));
  app.get('/:config/configure', (c) => {
    const segment = c.req.param('config');
    try {
      const config = decodeConfig(segment, secret);
      return c.html(configurePage({ encrypted: Boolean(secret), existing: { segment, config } }));
    } catch {
      return c.redirect('/configure');
    }
  });
  app.get('/manifest.json', (c) => c.json(buildManifest(undefined, [])));

  app.post('/api/config', async (c) => {
    const body = (await c.req.json().catch(() => null)) as Record<string, unknown> | null;
    // Editing: keep the previous playlist URL when none was entered.
    if (body && typeof body.previous === 'string') {
      const previous = body.previous;
      delete body.previous;
      if (!body.m3uUrl) {
        try {
          body.m3uUrl = decodeConfig(previous, secret).m3uUrl;
        } catch {
          return c.json({ error: ['The config being edited could not be read. Enter the playlist URL.'] }, 400);
        }
      }
    }
    const result = UserConfigSchema.safeParse(body);
    if (!result.success) return c.json({ error: result.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`) }, 400);
    const segment = encodeConfig(result.data, secret);
    return c.json({ config: segment, manifestUrl: `${baseUrlFor(c, options.baseUrl)}/${segment}/manifest.json` });
  });

  app.get('/:config/manifest.json', async (c) => {
    const config = decodeConfig(c.req.param('config'), secret);
    let genres: string[] = [];
    try {
      genres = channelGroups(await channelsFor(config));
    } catch (error) {
      // Still serve the manifest so the addon installs; the catalog reports the error.
      log(`Manifest built without groups: ${(error as Error).message}`);
    }
    cached(c, 300);
    return c.json(buildManifest(config, genres));
  });

  const catalog = async (c: Context, id: string, extraSegment?: string) => {
    const config = decodeConfig(c.req.param('config')!, secret);
    if (c.req.param('type') !== 'tv' || id !== CATALOG_ID) return c.json({ metas: [] }, 404);
    const extra = parseExtra(extraSegment);

    const base = baseUrlFor(c, options.baseUrl);
    if (extra.date === undefined) {
      const channels = byGenre(withWatching(config, base, await channelsFor(config)), extra.genre);
      cached(c, 300);
      return c.json({ metas: channels.slice(extra.skip, extra.skip + PAGE_SIZE).map((ch) => channelMeta(ch)) });
    }

    // Guide request: the same channels and pages as the list, each with that UTC day's programmes.
    const lineup = await lineupFor(config);
    let channels = withWatching(config, base, lineup.channels);
    if (extra.ids) {
      const wanted = new Set(extra.ids);
      channels = channels.filter((channel) => wanted.has(channel.id));
    } else {
      channels = byGenre(channels, extra.genre).slice(extra.skip, extra.skip + PAGE_SIZE);
    }
    const dayStart = extra.date;
    const dayEnd = dayStart + DAY;
    const metasDetailed = channels.map((channel) => {
      if (channel.id === WATCHING_ID) {
        const start = new Date(dayStart).toISOString();
        const videos = [
          {
            id: `${WATCHING_ID}:${Math.floor(dayStart / 1000)}`,
            title: 'Whatever another TV is watching',
            released: start,
            startTime: start,
            endTime: new Date(dayEnd).toISOString(),
            overview: 'Plays the channel another TV is watching through this addon, sharing its connection.',
          },
        ];
        return { ...channelMeta(channel), videos };
      }
      const match = lineup.matches.get(channel.id);
      const shiftMs = (config.timeShift + channel.tvgShift) * HOUR;
      const videos = match
        ? match.guide
            .programmes(match.channel.id, dayStart - shiftMs, dayEnd - shiftMs)
            .map((p) => programmeVideo(channel, p, shiftMs))
        : [];
      return { ...channelMeta(channel, match), videos };
    });
    cached(c, 900);
    return c.json({ metasDetailed });
  };

  app.get('/:config/catalog/:type/:file{[^/]+\\.json}', (c) =>
    catalog(c, c.req.param('file').replace(/\.json$/, '')),
  );
  app.get('/:config/catalog/:type/:id/:extra{[^/]+\\.json}', (c) =>
    catalog(c, c.req.param('id'), c.req.param('extra').replace(/\.json$/, '')),
  );

  app.get('/:config/meta/:type/:id{[^/]+\\.json}', async (c) => {
    const config = decodeConfig(c.req.param('config'), secret);
    const id = stripJson(c.req.param('id'));
    const channels = withWatching(config, baseUrlFor(c, options.baseUrl), await channelsFor(config));
    const channel = channels.find((ch) => ch.id === id);
    if (!channel) return c.json({ meta: null }, 404);
    cached(c, 300);
    return c.json({ meta: channelMeta(channel) });
  });

  const streamOptions = (c: Context, config: UserConfig): StreamOptions => {
    const base = baseUrlFor(c, options.baseUrl);
    const configSegment = c.req.param('config')!;
    let proxy: StreamOptions['proxy'];
    if (config.proxyStreams && secret) {
      proxy = (target) =>
        `${base}/${configSegment}/proxy/${sealTarget({ ...target, kind: guessKind(target.url) }, secret)}/${proxyFileName(target.url)}`;
    } else if (config.proxyStreams) {
      log('Stream proxy is on in the config but the server has no SECRET_KEY: serving direct streams');
    }
    return { addonName: config.name ?? DEFAULT_NAME, xtreamHls: config.xtreamHls, proxy };
  };

  app.get('/:config/stream/:type/:id{[^/]+\\.json}', async (c) => {
    const config = decodeConfig(c.req.param('config'), secret);
    const id = stripJson(c.req.param('id'));
    const channels = await channelsFor(config);

    if (relayOn(config) && (id === WATCHING_ID || id.startsWith(`${WATCHING_ID}:`))) {
      c.header('Cache-Control', 'no-store');
      const primary = primaryChannel(config, channels);
      log(`Streams requested for Watching now (would show ${primary?.name ?? 'nothing'})`);
      return c.json({
        streams: [
          {
            url: `${baseUrlFor(c, options.baseUrl)}/${c.req.param('config')}/follow/index.m3u8`,
            name: config.name ?? DEFAULT_NAME,
            description: primary
              ? `Following the newest channel on another TV (now ${primary.name})`
              : 'Follows the newest channel on another TV (nothing is playing right now)',
          },
        ],
      });
    }

    const channel = channels.find((ch) => ch.id === id);
    if (channel) {
      tunedAt.set(watchKey(config, channel.id), Date.now());
      log(`Streams requested for ${channel.name}`);
      c.header('Cache-Control', 'no-store');
      return c.json({ streams: channelStreams(channel, streamOptions(c, config)) });
    }

    // A programme id (`{channelId}:{startEpoch}`): without catch-up, a programme
    // within a day of now plays as the live channel.
    const programme = id.match(/^(.*):(\d{9,11})$/);
    const parent = programme && channels.find((ch) => ch.id === programme[1]);
    if (parent) {
      const start = Number(programme[2]) * 1000;
      if (start <= Date.now() + DAY && start + DAY >= Date.now()) {
        tunedAt.set(watchKey(config, parent.id), Date.now());
        c.header('Cache-Control', 'no-store');
        return c.json({ streams: channelStreams(parent, streamOptions(c, config)) });
      }
    }
    return c.json({ streams: [] });
  });

  // Relays a stream. Playlists are rewritten so every segment also comes through
  // here; segments and plain streams are piped through unchanged.
  app.get('/:config/proxy/:token/:file', async (c) => {
    const config = decodeConfig(c.req.param('config'), secret);
    if (!secret || !config.proxyStreams) return c.json({ error: 'Stream proxy is off' }, 403);
    const target = unsealTarget(c.req.param('token'), secret);
    if (!target) return c.json({ error: 'Invalid stream token' }, 400);

    // Marks a continuous stream as open until the viewer disconnects or it ends.
    let streamDone: (() => void) | undefined;
    if (target.channel) {
      const key = watchKey(config, target.channel);
      const idle = (openStreams.get(key) ?? 0) === 0 && Date.now() - (lastSeen.get(key) ?? 0) > STARTED_GAP_MS;
      if (idle) {
        tunedAt.set(key, Math.max(tunedAt.get(key) ?? 0, Date.now()));
        const channelId = target.channel;
        const client = clientOf(c);
        void channelsFor(config)
          .then((all) => log(`Relay: ${client} started ${all.find((ch) => ch.id === channelId)?.name ?? channelId}`))
          .catch(() => {});
      }
      lastSeen.set(key, Date.now());
      const seenBy = clientsSeen.get(key) ?? new Map<string, number>();
      seenBy.set(clientOf(c), Date.now());
      for (const [client, at] of seenBy) if (Date.now() - at > WATCHING_WINDOW_MS) seenBy.delete(client);
      clientsSeen.set(key, seenBy);
      if (target.kind === 'stream') {
        openStreams.set(key, (openStreams.get(key) ?? 0) + 1);
        let finished = false;
        streamDone = () => {
          if (finished) return;
          finished = true;
          const left = (openStreams.get(key) ?? 1) - 1;
          if (left > 0) openStreams.set(key, left);
          else openStreams.delete(key);
          lastSeen.set(key, Date.now());
        };
        if (c.req.raw.signal.aborted) streamDone();
        else c.req.raw.signal.addEventListener('abort', streamDone, { once: true });
      }
    }
    if (lastSeen.size > 1000) {
      for (const [key, at] of lastSeen) if (Date.now() - at > WATCHING_WINDOW_MS) lastSeen.delete(key);
    }

    const cors = { 'access-control-allow-origin': '*', 'cache-control': 'no-store' };
    const range = c.req.header('range');
    try {
      if (target.kind === 'playlist') {
        const playlist = await relay.playlist(target);
        const base = baseUrlFor(c, options.baseUrl);
        const configSegment = c.req.param('config');
        const text = rewritePlaylist(playlist.text, playlist.url, (url, kind) => {
          const token = sealTarget({ url, headers: target.headers, kind, channel: target.channel }, secret);
          return `${base}/${configSegment}/proxy/${token}/${kind === 'playlist' ? 'index.m3u8' : proxyFileName(url)}`;
        });
        return new Response(text, { headers: { ...cors, 'content-type': 'application/vnd.apple.mpegurl' } });
      }
      const result: BodyResult =
        target.kind === 'segment'
          ? await relay.segment(target, range, c.req.raw.signal)
          : await relay.stream(target, range, c.req.raw.signal);
      for (const [name, value] of Object.entries(cors)) result.headers.set(name, value);
      let body = result.body as BodyInit | null;
      if (streamDone && result.body instanceof ReadableStream) {
        const onEnd = streamDone;
        body = result.body.pipeThrough(new TransformStream({ flush: onEnd }));
      }
      return new Response(body, { status: result.status, headers: result.headers });
    } catch (error) {
      streamDone?.();
      if (error instanceof RelayError) return c.json({ error: error.message }, 502);
      throw error;
    }
  });

  // The Watching now channel's playlist: the newest channel another TV is
  // playing, switching with a discontinuity when that changes, or the slate.
  app.get('/:config/follow/index.m3u8', async (c) => {
    const config = decodeConfig(c.req.param('config'), secret);
    if (!secret || !relayOn(config)) return c.json({ error: 'Stream proxy is off' }, 403);
    const channels = await channelsFor(config);
    const primary = primaryChannel(config, channels);
    const base = baseUrlFor(c, options.baseUrl);
    const configSegment = c.req.param('config');

    let session = followSessions.get(config.m3uUrl);
    if (!session || Date.now() - session.polledAt > WATCHING_WINDOW_MS) {
      // Nobody has watched it for a while: start fresh rather than resume an old channel.
      session = new FollowSession();
      followSessions.set(config.m3uUrl, session);
    }
    session.polledAt = Date.now();
    session.polledBy = clientOf(c);
    // When the other TV stops, keep showing its last channel rather than the slate.
    const followed = primary ?? channels.find((ch) => ch.id === session.source);

    let sourceId = 'slate';
    let segments: SourceSegment[] | undefined;
    let headers: Record<string, string> = {};
    const source = followed?.sources.find((src) => xtreamHlsUrl(src.url) || isPlaylistUrl(src.url));
    if (followed && source) {
      headers = source.headers;
      const url = (config.xtreamHls && xtreamHlsUrl(source.url)) || (isPlaylistUrl(source.url) ? source.url : xtreamHlsUrl(source.url)!);
      try {
        let playlist = await relay.playlist({ url, headers });
        const variant = firstVariant(playlist.text, playlist.url);
        if (variant) playlist = await relay.playlist({ url: variant, headers });
        segments = mediaSegments(playlist.text, playlist.url);
        sourceId = followed.id;
      } catch (error) {
        log(`Watching now could not load ${followed.name}: ${(error as Error).message}`);
      }
    }
    if (!segments || segments.length === 0) {
      sourceId = 'slate';
      headers = {};
      const n = Math.floor(Date.now() / (SLATE_SECONDS * 1000));
      segments = [n - 2, n - 1, n].map((i) => ({ uri: `slate:${i}`, duration: SLATE_SECONDS }));
    }

    const previousSource = session.source;
    session.update(sourceId, segments);
    if (previousSource !== sourceId) {
      log(`Watching now: ${previousSource ? 'switched' : 'started'} on ${sourceId === 'slate' ? 'the nothing-playing screen' : (followed?.name ?? sourceId)}`);
    }
    followHeaders.set(`${config.m3uUrl}\n${sourceId}`, headers);
    const text = session.render((segment) => {
      if (segment.source === 'slate') return `${base}/slate/segment.ts?n=${segment.uri.slice('slate:'.length)}`;
      const token = sealTarget(
        {
          url: segment.uri,
          headers: followHeaders.get(`${config.m3uUrl}\n${segment.source}`) ?? {},
          // No channel: Watching now's own requests must not keep a channel
          // counted as playing, or it could never move off it.
          kind: 'segment',
        },
        secret,
      );
      return `${base}/${configSegment}/proxy/${token}/${proxyFileName(segment.uri)}`;
    });
    return new Response(text, {
      headers: {
        'content-type': 'application/vnd.apple.mpegurl',
        'cache-control': 'no-store',
        'access-control-allow-origin': '*',
      },
    });
  });

  // What the addon thinks each TV is doing, for checking Watching now.
  app.get('/:config/watching', async (c) => {
    const config = decodeConfig(c.req.param('config'), secret);
    const channels = await channelsFor(config);
    const now = Date.now();
    const ago = (at: number | undefined) => (at ? `${Math.round((now - at) / 1000)}s ago` : 'never');
    const active = channels
      .filter((ch) => tunedAt.has(watchKey(config, ch.id)) || lastSeen.has(watchKey(config, ch.id)))
      .map((ch) => {
        const key = watchKey(config, ch.id);
        return {
          channel: ch.name,
          tunedIn: ago(tunedAt.get(key)),
          lastRequest: ago(lastSeen.get(key)),
          openTsStreams: openStreams.get(key) ?? 0,
          recentDevices: [...(clientsSeen.get(key) ?? new Map<string, number>())]
            .filter(([, at]) => now - at <= WATCHING_WINDOW_MS)
            .map(([client, at]) => `${client} (${ago(at)})`),
        };
      })
      .sort((a, b) => a.tunedIn.localeCompare(b.tunedIn, undefined, { numeric: true }));
    const session = followSessions.get(config.m3uUrl);
    c.header('Cache-Control', 'no-store');
    return c.json({
      version: ADDON_VERSION,
      relay: relayOn(config),
      watchingNowShouldShow: primaryChannel(config, channels)?.name ?? 'nothing (slate)',
      watchingNowIsOn: session
        ? {
            source: channels.find((ch) => ch.id === session.source)?.name ?? session.source,
            lastPolled: ago(session.polledAt),
            by: session.polledBy,
          }
        : 'not opened yet',
      channels: active,
    });
  });

  app.get('/:config/debug', async (c) => {
    const config = decodeConfig(c.req.param('config'), secret);
    const lineup = await lineupFor(config);
    c.header('Cache-Control', 'no-store');
    return c.html(debugPage(lineup));
  });

  return app;
}
