import type { UserConfig } from './config.js';

export interface ExistingConfig {
  /** The config path segment being edited. */
  segment: string;
  config: UserConfig;
}

/** JSON that is safe inside a <script> element. */
function scriptJson(value: unknown): string {
  return JSON.stringify(value).replace(/</g, '\\u003c').replace(/\u2028/g, '\\u2028').replace(/\u2029/g, '\\u2029');
}

/**
 * The /configure page: a form that turns settings into a manifest URL. With an
 * existing config the form starts from its settings. The playlist URL is not
 * shown, because it usually holds the provider login; left empty, it is kept.
 */
export function configurePage({ encrypted, existing }: { encrypted: boolean; existing?: ExistingConfig }): string {
  const prefill = existing
    ? { previous: existing.segment, ...existing.config, m3uUrl: undefined }
    : undefined;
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
${
  existing
    ? '<p>Editing your addon. Saving makes a new addon URL: replace the old one in AIOStreams with it.</p>'
    : '<p>Add your own playlist and guide, such as the links from EPGenius, then install the addon in AIOStreams.</p>'
}
${encrypted ? '' : '<p class="warn">This server has no <code>SECRET_KEY</code>, so your playlist URL is stored readable in the addon URL. Set one before sharing the URL.</p>'}
<form id="form">
  <label>M3U playlist URL
    <small>${existing ? 'Hidden because it holds your provider login. Leave empty to keep your current playlist.' : 'Google Drive share links work.'}</small>
    <input type="url" name="m3uUrl"${existing ? ' placeholder="Keep current playlist"' : ' required placeholder="https://..."'}>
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
  <button type="submit">${existing ? 'Save changes' : 'Create addon URL'}</button>
</form>
<div id="result"></div>
<script>
const prefill = ${scriptJson(prefill ?? null)};
const formEl = document.getElementById('form');
if (prefill) {
  const set = (name, value) => { formEl.elements[name].value = value; };
  set('epgUrls', (prefill.epgUrls || []).join('\\n'));
  set('groups', (prefill.groups || []).join('\\n'));
  set('overrides', Object.entries(prefill.overrides || {}).map(([k, v]) => k + ' = ' + v).join('\\n'));
  set('timeShift', prefill.timeShift ? String(prefill.timeShift) : '');
  set('name', prefill.name || '');
  formEl.elements.xtreamHls.checked = prefill.xtreamHls !== false;
  if (!formEl.elements.proxyStreams.disabled) formEl.elements.proxyStreams.checked = Boolean(prefill.proxyStreams);
  formEl.elements.showSeparators.checked = Boolean(prefill.showSeparators);
}
const lines = (text) => text.split('\\n').map((s) => s.trim()).filter(Boolean);
document.getElementById('form').addEventListener('submit', async (event) => {
  event.preventDefault();
  const form = new FormData(event.target);
  const body = {
    m3uUrl: (form.get('m3uUrl') || '').trim() || undefined,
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
  if (prefill) body.previous = prefill.previous;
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
  p.textContent = prefill
    ? 'Your new manifest URL. In AIOStreams, replace the old custom addon URL with it:'
    : 'Paste this manifest URL into AIOStreams as a custom addon:';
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
