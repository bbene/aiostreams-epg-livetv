import type { Lineup } from './addon.js';

function escape(text: string): string {
  return text.replace(/[&<>"']/g, (ch) => `&#${ch.charCodeAt(0)};`);
}

/** Shows a URL without its query string or credentials, which can hold provider logins. */
export function redactUrl(url: string): string {
  try {
    const parsed = new URL(url);
    return `${parsed.protocol}//${parsed.host}${parsed.pathname}${parsed.search ? '?…' : ''}`;
  } catch {
    return 'invalid URL';
  }
}

/** A page listing each channel's guide match, to help fix mappings. Never shows stream URLs. */
export function debugPage(lineup: Lineup): string {
  const counts = { override: 0, 'tvg-id': 0, 'tvg-id-case': 0, name: 0, none: 0 };
  for (const channel of lineup.channels) counts[lineup.matches.get(channel.id)?.rule ?? 'none']++;

  const guides = lineup.guideUrls
    .map((url) => {
      const guide = lineup.guides.find((g) => g.url === url);
      const error = lineup.guideErrors.find((e) => e.url === url);
      const detail = guide
        ? `${guide.channelCount} channels, ${guide.programmeCount} programmes, fetched ${new Date(guide.fetchedAt).toISOString()}`
        : `failed: ${error?.error ?? 'unknown error'}`;
      return `<li><code>${escape(redactUrl(url))}</code>: ${escape(detail)}</li>`;
    })
    .join('');

  // Unmatched channels first: they are the ones to fix.
  const rows = [...lineup.channels]
    .sort((a, b) => Number(Boolean(lineup.matches.get(a.id))) - Number(Boolean(lineup.matches.get(b.id))))
    .map((channel) => {
      const match = lineup.matches.get(channel.id);
      return `<tr class="${match ? '' : 'miss'}"><td>${escape(channel.name)}</td><td>${escape(channel.group ?? '')}</td><td><code>${escape(channel.tvgId ?? '')}</code></td><td>${match ? escape(match.rule) : 'no match'}</td><td><code>${escape(match?.channel.id ?? '')}</code></td><td>${channel.sources.length}</td><td><code>${escape(channel.id)}</code></td></tr>`;
    })
    .join('');

  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>Guide matching</title>
<style>
  :root { color-scheme: light dark; font-family: system-ui, sans-serif; }
  body { margin: 2rem; }
  table { border-collapse: collapse; font-size: .9rem; }
  th, td { text-align: left; padding: .3rem .6rem; border-bottom: 1px solid #8884; }
  tr.miss td { background: #d3333318; }
</style></head><body>
<h1>Guide matching</h1>
<p>${lineup.channels.length} channels. Matched by tvg-id: ${counts['tvg-id']}, tvg-id ignoring case: ${counts['tvg-id-case']}, name: ${counts.name}, override: ${counts.override}. <strong>No guide: ${counts.none}.</strong></p>
<h2>Guides</h2>
<ul>${guides || '<li>No guide URL in the config or the playlist header.</li>'}</ul>
<p>To fix a channel with no guide, add an override from its name to a guide channel id in the config.</p>
<h2>Channels</h2>
<table><thead><tr><th>Channel</th><th>Group</th><th>tvg-id</th><th>Matched by</th><th>Guide channel</th><th>Sources</th><th>Addon id</th></tr></thead>
<tbody>${rows}</tbody></table>
</body></html>`;
}
