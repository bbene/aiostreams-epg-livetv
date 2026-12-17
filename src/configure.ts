/** The /configure page: a form that turns settings into a manifest URL. */
export function configurePage({ encrypted }: { encrypted: boolean }): string {
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Live TV (M3U + EPG) setup</title>
<style>
  :root { color-scheme: light dark; font-family: system-ui, sans-serif; }
  body { max-width: 640px; margin: 2rem auto; padding: 0 1rem; line-height: 1.5; }
  label { display: block; margin-top: 1rem; font-weight: 600; }
  small { display: block; font-weight: 400; opacity: .75; }
  input[type=url], input[type=text], textarea { width: 100%; box-sizing: border-box; padding: .5rem; font: inherit; }
  textarea { min-height: 4rem; }
  button { margin-top: 1.5rem; padding: .6rem 1.2rem; font: inherit; cursor: pointer; }
  #result { margin-top: 1.5rem; word-break: break-all; }
  .warn { padding: .75rem; border-radius: 6px; background: #f5a62322; }
  .error { color: #d33; }
</style>
</head>
<body>
<h1>Live TV (M3U + EPG)</h1>
<p>Add your own playlist and guide, such as the links from EPGenius, then install the addon in AIOStreams.</p>
${encrypted ? '' : '<p class="warn">This server has no <code>SECRET_KEY</code>, so your playlist URL is stored readable in the addon URL. Set one before sharing the URL.</p>'}
<form id="form">
  <label>M3U playlist URL
    <small>Google Drive share links work.</small>
    <input type="url" name="m3uUrl" required placeholder="https://...">
  </label>
  <label>XMLTV guide URLs (optional)
    <small>One per line. Leave empty to use the guide named in the playlist.</small>
    <textarea name="epgUrls" placeholder="https://.../epg.xml.gz"></textarea>
  </label>
  <label>Groups to include (optional)
    <small>One group-title per line. Leave empty for all groups.</small>
    <textarea name="groups"></textarea>
  </label>
  <label>Guide overrides (optional)
    <small>One per line, as <code>channel name = guide channel id</code>. Use the debug page to find channels with no guide.</small>
    <textarea name="overrides" placeholder="NBC [Chicago] 1080p = wmaqdt.us"></textarea>
  </label>
  <label>Time shift in hours (optional)
    <small>Added to every guide time, for guides in the wrong time zone.</small>
    <input type="text" name="timeShift" inputmode="decimal" placeholder="0">
  </label>
  <label><input type="checkbox" name="xtreamHls" checked> Offer HLS (.m3u8) streams first for Xtream playlists
    <small>Most providers serve both. HLS plays on more devices; the original .ts stream stays as a fallback.</small>
  </label>
  <label><input type="checkbox" name="proxyStreams"${encrypted ? '' : ' disabled'}> Relay streams through this server
    <small>Needed for browser players such as the AIOStreams web client: adds the headers browsers require and hides your provider login from clients, and lets TVs watching the same channel share one provider connection. Serve this addon over https for it to work in browsers.${encrypted ? '' : ' Needs SECRET_KEY on the server.'}</small>
  </label>
  <label><input type="checkbox" name="showSeparators"> Show separator rows and info channels</label>
  <label>Addon name (optional)
    <input type="text" name="name" maxlength="60" placeholder="Live TV (M3U + EPG)">
  </label>
  <button type="submit">Create addon URL</button>
</form>
<div id="result"></div>
<script>
const lines = (text) => text.split('\\n').map((s) => s.trim()).filter(Boolean);
document.getElementById('form').addEventListener('submit', async (event) => {
  event.preventDefault();
  const form = new FormData(event.target);
  const body = {
    m3uUrl: form.get('m3uUrl'),
    epgUrls: lines(form.get('epgUrls') || ''),
    groups: lines(form.get('groups') || ''),
    showSeparators: form.get('showSeparators') === 'on',
    xtreamHls: form.get('xtreamHls') === 'on',
    proxyStreams: form.get('proxyStreams') === 'on',
    timeShift: Number(form.get('timeShift') || 0),
    overrides: Object.fromEntries(
      lines(form.get('overrides') || '')
        .map((line) => line.split('='))
        .filter((parts) => parts.length >= 2)
        .map((parts) => [parts.slice(0, -1).join('=').trim(), parts.at(-1).trim()]),
    ),
  };
  const name = (form.get('name') || '').trim();
  if (name) body.name = name;
  const result = document.getElementById('result');
  result.textContent = 'Working...';
  const response = await fetch('/api/config', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
  const data = await response.json();
  result.replaceChildren();
  if (!response.ok) {
    const p = document.createElement('p');
    p.className = 'error';
    p.textContent = [].concat(data.error).join('; ');
    result.append(p);
    return;
  }
  const p = document.createElement('p');
  p.textContent = 'Paste this manifest URL into AIOStreams as a custom addon:';
  const code = document.createElement('code');
  code.textContent = data.manifestUrl;
  const stremio = document.createElement('a');
  stremio.href = data.manifestUrl.replace(/^https?:/, 'stremio:');
  stremio.textContent = 'Or install in Stremio';
  const debug = document.createElement('a');
  debug.href = data.manifestUrl.replace(/manifest\.json$/, 'debug');
  debug.textContent = 'Check guide matching';
  result.append(p, code, document.createElement('br'), stremio, document.createTextNode(' · '), debug);
});
</script>
</body>
</html>`;
}
