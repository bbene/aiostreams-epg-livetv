import { Hono, type Context } from 'hono';
import { cors } from 'hono/cors';
import { buildChannels, channelGroups, ID_PREFIX, type Channel } from './channels.js';
import { ConfigError, decodeConfig, encodeConfig, UserConfigSchema, type UserConfig } from './config.js';
import { configurePage } from './configure.js';
import { FetchError } from './fetcher.js';
import type { PlaylistStore } from './store.js';

export const ADDON_ID = 'community.aiostreams.epg-livetv';
export const ADDON_VERSION = '0.1.0';
export const CATALOG_ID = 'channels';
export const PAGE_SIZE = 100;
const DEFAULT_NAME = 'Live TV (M3U + EPG)';

export interface AppOptions {
  store: PlaylistStore;
  /** Encrypts configs when set. */
  secret?: string;
  /** Public base URL, such as https://tv.example.com. Derived from the request when unset. */
  baseUrl?: string;
  log?: (message: string) => void;
}

interface CatalogExtra {
  genre?: string;
  skip: number;
}

/** Parses a Stremio extra segment such as `genre=News&skip=100`. */
export function parseExtra(segment: string | undefined): CatalogExtra {
  const params = new URLSearchParams(segment ?? '');
  const skip = Number(params.get('skip') ?? 0);
  return {
    genre: params.get('genre') || undefined,
    skip: Number.isInteger(skip) && skip > 0 ? skip : 0,
  };
}

function channelMeta(channel: Channel) {
  return {
    id: channel.id,
    type: 'tv',
    name: channel.name,
    logo: channel.logo,
    poster: channel.logo,
    posterShape: 'square',
    genres: channel.group ? [channel.group] : undefined,
    channelNumber: channel.number,
    behaviorHints: { isLive: true },
  };
}

function channelStreams(channel: Channel, addonName: string) {
  return channel.sources.map((source) => {
    const hls = /\.m3u8(\?|$)/i.test(source.url);
    const hasHeaders = Object.keys(source.headers).length > 0;
    return {
      url: source.url,
      name: addonName,
      description: source.title,
      behaviorHints: {
        notWebReady: !hls || hasHeaders ? true : undefined,
        proxyHeaders: hasHeaders ? { request: source.headers } : undefined,
        bingeGroup: `${ADDON_ID}:${channel.id}`,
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
            ],
          },
        ]
      : [],
    behaviorHints: {
      configurable: true,
      configurationRequired: !config,
    },
  };
}

function baseUrlFor(c: Context, configured?: string): string {
  if (configured) return configured.replace(/\/+$/, '');
  const url = new URL(c.req.url);
  const proto = c.req.header('x-forwarded-proto')?.split(',')[0]?.trim() || url.protocol.replace(':', '');
  const host = c.req.header('x-forwarded-host')?.split(',')[0]?.trim() || url.host;
  return `${proto}://${host}`;
}

function cached(c: Context, seconds: number) {
  c.header('Cache-Control', `public, max-age=${seconds}, stale-while-revalidate=${seconds * 4}`);
}

export function createApp(options: AppOptions): Hono {
  const { store, secret } = options;
  const log = options.log ?? (() => {});
  const app = new Hono();

  app.use('*', cors({ origin: '*' }));

  app.onError((error, c) => {
    if (error instanceof ConfigError) return c.json({ error: error.message }, 400);
    if (error instanceof FetchError) return c.json({ error: error.message }, 502);
    log(`Unhandled error on ${c.req.path}: ${error.stack ?? error.message}`);
    return c.json({ error: 'Internal error' }, 500);
  });

  const channelsFor = async (config: UserConfig) => buildChannels(await store.get(config.m3uUrl), config);

  app.get('/', (c) => c.redirect('/configure'));
  app.get('/health', (c) => c.json({ ok: true }));
  app.get('/configure', (c) => c.html(configurePage({ encrypted: Boolean(secret) })));
  app.get('/:config/configure', (c) => c.redirect('/configure'));
  app.get('/manifest.json', (c) => c.json(buildManifest(undefined, [])));

  app.post('/api/config', async (c) => {
    const body = await c.req.json().catch(() => null);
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
    let channels = await channelsFor(config);
    if (extra.genre) channels = channels.filter((channel) => channel.group === extra.genre);
    const page = channels.slice(extra.skip, extra.skip + PAGE_SIZE);
    cached(c, 300);
    return c.json({ metas: page.map(channelMeta) });
  };

  app.get('/:config/catalog/:type/:file{[^/]+\\.json}', (c) =>
    catalog(c, c.req.param('file').replace(/\.json$/, '')),
  );
  app.get('/:config/catalog/:type/:id/:extra{[^/]+\\.json}', (c) =>
    catalog(c, c.req.param('id'), c.req.param('extra').replace(/\.json$/, '')),
  );

  app.get('/:config/meta/:type/:id{[^/]+\\.json}', async (c) => {
    const config = decodeConfig(c.req.param('config'), secret);
    const id = decodeURIComponent(c.req.param('id').replace(/\.json$/, ''));
    const channel = (await channelsFor(config)).find((ch) => ch.id === id);
    if (!channel) return c.json({ meta: null }, 404);
    cached(c, 300);
    return c.json({ meta: channelMeta(channel) });
  });

  app.get('/:config/stream/:type/:id{[^/]+\\.json}', async (c) => {
    const config = decodeConfig(c.req.param('config'), secret);
    const id = decodeURIComponent(c.req.param('id').replace(/\.json$/, ''));
    const channel = (await channelsFor(config)).find((ch) => ch.id === id);
    if (!channel) return c.json({ streams: [] });
    cached(c, 60);
    return c.json({ streams: channelStreams(channel, config.name ?? DEFAULT_NAME) });
  });

  return app;
}
