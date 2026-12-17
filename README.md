# AIOStreams EPG Live TV

A self-hosted [AIOStreams Live TV](https://aiostreams.org/reference/addon-protocol/live-tv/) addon for your own M3U playlist and XMLTV guide, such as the links [EPGenius](https://epgenius.org) generates. It also works as a plain Stremio TV addon.

> **Status:** milestone 1 of 4. Channels list and play. The TV guide (XMLTV) arrives in milestone 2.

## What it does

- Lists every channel in your playlist, grouped by `group-title`, with logos and channel numbers.
- Merges entries that share a `tvg-id` (for example 1080p and 720p feeds) into one channel with several sources, so players fall back to the next one.
- Hides separator rows such as `### LOCAL NETWORKS ###` and generator info channels, unless you turn them on.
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
| `CACHE_DIR` | `/data` in Docker | Where downloaded guides are cached (from milestone 2) |

## Using it with EPGenius

1. Set up your playlist on EPGenius and copy the Google Drive link it gives you.
2. Paste that link into the M3U field on `/configure`. Leave the guide field empty: the playlist's `url-tvg` header already points at the right guide.
3. Install the manifest URL in AIOStreams.

EPGenius does not supply stream credentials. They come from your own provider.

## Endpoints

| Path | Purpose |
| --- | --- |
| `/configure` | Settings page |
| `/{config}/manifest.json` | Addon manifest |
| `/{config}/catalog/tv/channels[/genre=..&skip=..].json` | Channel list, 100 per page |
| `/{config}/meta/tv/{id}.json` | One channel |
| `/{config}/stream/tv/{id}.json` | The channel's streams |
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
2. TV guide from XMLTV, with `date` and `ids` extras
3. Background refresh, disk cache, scale testing against a 180 MB guide
4. Docker image on GHCR and 1.0 release

## License

MIT
