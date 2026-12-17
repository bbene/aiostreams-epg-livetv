# AIOStreams EPG Live TV

A self-hosted [AIOStreams Live TV](https://aiostreams.org/reference/addon-protocol/live-tv/) addon for your own M3U playlist and XMLTV guide, such as the links [EPGenius](https://epgenius.org) generates. It also works as a plain Stremio TV addon.

> **Status:** milestone 2 of 4. Channels list and play, with a TV guide from XMLTV.

## What it does

- Lists every channel in your playlist, grouped by `group-title`, with logos and channel numbers.
- Merges entries that share a `tvg-id` (for example 1080p and 720p feeds) into one channel with several sources, so players fall back to the next one.
- Hides separator rows such as `### LOCAL NETWORKS ###` and generator info channels, unless you turn them on.
- Shows a TV guide from one or more XMLTV files, matched to channels by `tvg-id`, then by name, with manual overrides.
- Imports large guides (a 180 MB EPGenius guide imports in about 4 seconds) into a SQLite cache that survives restarts, and refreshes them every 4 hours in the background.
- Offers the HLS (`.m3u8`) version of Xtream live streams first, with the original `.ts` as a fallback.
- Optional stream relay for browser players (see below).
- Accepts Google Drive share links and gzipped files.
- Passes `#EXTVLCOPT` user-agent and referrer lines to players as proxy headers.
- Encrypts your settings in the addon URL, because playlists usually contain provider credentials.

## Run it

A multi-arch image (amd64 and arm64) is published to `ghcr.io/bbene/aiostreams-epg-livetv` on every push to `main` and every version tag.

- **TrueNAS SCALE:** see [docs/truenas.md](docs/truenas.md).
- **Docker Compose:** copy [`compose.example.yaml`](compose.example.yaml), set `BASE_URL` and `SECRET_KEY`, then run `docker compose up -d`.

Or with Node 22:

```sh
npm ci
npm run build
SECRET_KEY=$(openssl rand -hex 32) npm start
```

Open `http://localhost:7000/configure`, paste your playlist URL, and copy the manifest URL it gives you into AIOStreams as a custom addon.

### Environment variables

| Name | Default | Purpose |
| --- | --- | --- |
| `PORT` | `7000` | Port to listen on |
| `BASE_URL` | from the request | Public URL used in generated manifest URLs |
| `SECRET_KEY` | none | Encrypts configs in addon URLs. Without it, configs are readable base64, which is only meant for local testing |
| `MAX_SOURCE_MB` | `300` | Largest playlist or guide the addon will download, after unzipping |
| `RELAY_CACHE_MB` | `256` | Memory for shared HLS segments |
| `CACHE_DIR` | `/data` in Docker, `./cache` otherwise | Where imported guides are kept |

## Browser players and the stream relay

Native apps (Stremio, Jellyfin, VLC) play provider streams directly. Browser players, such as the AIOStreams web client, can't: providers don't send CORS headers, and an `https` page won't load `http` video.

Turn on **Relay streams through this server** on `/configure` to fix this. Streams then go through the addon, which:

- rewrites HLS playlists so every segment also comes through the addon,
- sends the provider's required headers (user agent, referrer) itself,
- adds CORS headers,
- replaces provider URLs (which contain your login) with encrypted tokens.

With the relay on, viewers of the same channel also **share one provider connection**:

- HLS: each playlist is fetched once per refresh, the provider's redirect is remembered so it sees one session, and each segment is downloaded once and served to every viewer from memory.
- Raw `.ts` streams: one upstream connection per channel is copied to every viewer and closed 5 seconds after the last one leaves.
- A **▶ Watching now** channel at the top of the list plays the channel another TV started most recently, sharing its connection. When that TV changes channel, Watching now follows it within a few seconds and drops the old channel, so a single-connection provider never sees two streams. It follows HLS channels; when nothing is playing (or the channel is TS only) it shows a "Nothing is playing right now" screen. It works in every client, including Jellyfin apps.

Two TVs on *different* channels still need two provider connections.

The relay needs `SECRET_KEY`, and for browsers the addon must be served over `https`, usually through your reverse proxy with `BASE_URL` set to that address. All video passes through your server, so it uses your server's bandwidth.

## Using it with EPGenius

1. Set up your playlist on EPGenius and copy the Google Drive link it gives you.
2. Paste that link into the M3U field on `/configure`. Leave the guide field empty: the playlist's `url-tvg` header already points at the right guide.
3. Install the manifest URL in AIOStreams.
4. Open the debug link to see which channels have no guide, and add overrides for them if needed.

EPGenius does not supply stream credentials. They come from your own provider.

## Endpoints

| Path | Purpose |
| --- | --- |
| `/configure` | Settings page |
| `/{config}/manifest.json` | Addon manifest |
| `/{config}/catalog/tv/channels[/genre=..&skip=..].json` | Channel list, 100 per page |
| `/{config}/catalog/tv/channels/date=YYYY-MM-DD[&genre=..&skip=..].json` | Guide for one UTC day (`metasDetailed`) |
| `/{config}/catalog/tv/channels/ids=a,b&date=YYYY-MM-DD.json` | Guide for specific channels |
| `/{config}/meta/tv/{id}.json` | One channel |
| `/{config}/stream/tv/{id}.json` | The channel's streams |
| `/{config}/debug` | Which channels matched a guide, and how |
| `/{config}/proxy/{token}/{file}` | Stream relay, when turned on |
| `/health` | Health check |

## Development

```sh
npm ci
npm run dev        # watch mode
npm test           # Vitest
npm run typecheck
```

## Roadmap

1. Channels play (done)
2. TV guide from XMLTV, with `date` and `ids` extras (done)
3. Polish the configure page, response caching and scale testing
4. Docker image on GHCR and 1.0 release

## License

MIT
