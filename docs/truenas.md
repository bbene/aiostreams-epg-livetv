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
    # Check for a newer image every time the app starts.
    pull_policy: always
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

The `latest` tag follows the main branch. TrueNAS does not show an update badge for custom YAML apps that use `latest`. With `pull_policy: always` in the YAML, stopping and starting the app pulls the newest image. A plain restart may reuse the running container, so use Stop, then Start.

If your app was installed without `pull_policy: always`, open it in **Apps**, choose **Edit**, add that line under `image:`, and save. Saving redeploys the app and pulls the image.

To stay on a release, replace `latest` with a version such as `1.0.0`.

## Playing in browsers (https)

To play channels in the AIOStreams web client, the addon must be reachable over `https` and the stream relay must be on:

1. Point your reverse proxy (Nginx Proxy Manager, Traefik, Caddy and so on) at `http://<truenas-ip>:7000`, for example as `https://livetv.example.com`. No special settings are needed; streaming responses work with the defaults.
2. Set `BASE_URL` in the app's YAML to that https address and save.
3. Open `https://livetv.example.com/configure`, tick **Relay streams through this server**, and install the new manifest URL in AIOStreams in place of the old one.
