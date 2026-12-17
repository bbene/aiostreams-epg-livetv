import { serve } from '@hono/node-server';
import { createApp } from './addon.js';
import { httpDownloader, httpFetcher } from './fetcher.js';
import { GuideStore } from './guide.js';
import { Relay } from './relay.js';
import { PlaylistStore } from './store.js';

const port = Number(process.env.PORT ?? 7000);
const maxSourceMb = Number(process.env.MAX_SOURCE_MB ?? 300);
const log = (message: string) => console.log(`[${new Date().toISOString()}] ${message}`);

if (!process.env.SECRET_KEY) {
  log('SECRET_KEY is not set: configs are stored readable in addon URLs. Set it before sharing URLs.');
}

const store = new PlaylistStore({
  fetcher: httpFetcher,
  maxBytes: maxSourceMb * 1024 * 1024,
  log,
});

const guides = new GuideStore({
  downloader: httpDownloader,
  cacheDir: process.env.CACHE_DIR ?? './cache',
  maxBytes: maxSourceMb * 1024 * 1024,
  log,
});

const relay = new Relay({ segmentCacheBytes: Number(process.env.RELAY_CACHE_MB ?? 256) * 1024 * 1024 });

const app = createApp({
  store,
  guides,
  relay,
  secret: process.env.SECRET_KEY || undefined,
  baseUrl: process.env.BASE_URL || undefined,
  log,
});

serve({ fetch: app.fetch, port }, (info) => log(`Listening on port ${info.port}`));
