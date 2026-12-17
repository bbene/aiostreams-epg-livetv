# Install on TrueNAS SCALE

These steps use the **Install via YAML** option for custom apps, available in TrueNAS SCALE 24.10 (Electric Eel) and later.

## 1. Create a dataset for the cache

In **Datasets**, create a dataset such as `apps/epg-livetv`. Give the `apps` user (UID 568) read and write access: select the dataset, **Edit** under Permissions, set **Owner** and **Group** to `apps`, and save.

The addon stores downloaded guides here, so they survive restarts and updates.

## 2. Install the app

Go to **Apps**, then **Discover Apps**, open the menu next to **Custom App**, and choose **Install via YAML**. Name it `epg-livetv` and paste:

```yaml
services:
  epg-livetv:
    image: ghcr.io/bbene/aiostreams-epg-livetv:latest
    restart: unless-stopped
    user: "568:568"
    ports:
      - "7000:7000"
    environment:
      # The URL AIOStreams uses to reach the addon. Use your reverse proxy URL if you have one.
      BASE_URL: http://truenas.local:7000
      # Encrypts your playlist URL inside addon URLs. Generate one with: openssl rand -hex 32
      SECRET_KEY: replace-with-a-long-random-string
      MAX_SOURCE_MB: "300"
    volumes:
      - /mnt/tank/apps/epg-livetv:/data
```

Change these before saving:

- `/mnt/tank/apps/epg-livetv`: the path of the dataset from step 1.
- `BASE_URL`: your TrueNAS address and port, or your reverse proxy URL.
- `SECRET_KEY`: a long random string. Keep it the same across updates, because changing it breaks existing addon URLs.
- `7000:7000`: change the first number if port 7000 is taken on your server.

## 3. Add it to AIOStreams

Open `BASE_URL/configure` (for example `http://truenas.local:7000/configure`), paste your playlist link, and copy the manifest URL into AIOStreams as a custom addon.

If AIOStreams also runs on the TrueNAS box, `BASE_URL` must be an address the AIOStreams container can reach. The server's LAN IP works; `localhost` does not.

## Updating

The `latest` tag follows the main branch. To update, open the app in **Apps** and choose **Update**, or stop and start it to pull the newest image. To stay on a release, replace `latest` with a version such as `1.0.0`.
