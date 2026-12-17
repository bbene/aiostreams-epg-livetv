import type { Channel } from './channels.js';
import type { Guide, GuideChannel } from './guide.js';

export type MatchRule = 'override' | 'tvg-id' | 'tvg-id-case' | 'name';

export interface GuideMatch {
  guide: Guide;
  channel: GuideChannel;
  rule: MatchRule;
}

/**
 * Finds the guide channel for a playlist channel. Rules run in order and the
 * first hit wins: a manual override, the exact `tvg-id`, the `tvg-id` ignoring
 * case, then the normalised channel or source name against every
 * `display-name`. Guides are tried in the order given for each rule.
 */
export function matchChannel(
  channel: Channel,
  guides: Guide[],
  overrides: Record<string, string>,
): GuideMatch | undefined {
  const names = [channel.name, ...channel.sources.map((s) => s.title)];

  for (const name of names) {
    const target = overrides[name];
    if (!target) continue;
    for (const guide of guides) {
      const hit = guide.channel(target);
      if (hit) return { guide, channel: hit, rule: 'override' };
    }
  }

  if (channel.tvgId) {
    for (const guide of guides) {
      const hit = guide.channel(channel.tvgId);
      if (hit) return { guide, channel: hit, rule: 'tvg-id' };
    }
    for (const guide of guides) {
      const hit = guide.channelIgnoringCase(channel.tvgId);
      if (hit) return { guide, channel: hit, rule: 'tvg-id-case' };
    }
  }

  for (const name of new Set(names)) {
    for (const guide of guides) {
      const hit = guide.channelByName(name);
      if (hit) return { guide, channel: hit, rule: 'name' };
    }
  }
  return undefined;
}

/**
 * Caches matches per playlist object (a refresh makes a new one), guide
 * versions and overrides. Channels are matched on first use.
 */
export class MatchCache {
  private readonly byPlaylist = new WeakMap<object, Map<string, Map<string, GuideMatch | null>>>();

  matches(
    playlist: object,
    channels: Channel[],
    guides: Guide[],
    overrides: Record<string, string>,
  ): Map<string, GuideMatch | null> {
    let perPlaylist = this.byPlaylist.get(playlist);
    if (!perPlaylist) {
      perPlaylist = new Map();
      this.byPlaylist.set(playlist, perPlaylist);
    }
    const key = JSON.stringify([guides.map((g) => g.version), overrides]);
    let result = perPlaylist.get(key);
    if (!result) {
      // Guides changed: forget matches made against older versions.
      perPlaylist.clear();
      result = new Map();
      perPlaylist.set(key, result);
    }
    for (const channel of channels) {
      if (!result.has(channel.id)) result.set(channel.id, matchChannel(channel, guides, overrides) ?? null);
    }
    return result;
  }
}
