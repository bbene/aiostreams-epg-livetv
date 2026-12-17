/**
 * Builds one continuous live HLS playlist out of whichever source is current.
 *
 * The Watching now channel plays the channel another TV started most
 * recently. When that changes, the playlist moves to the new channel's
 * segments after an EXT-X-DISCONTINUITY, so players keep going without a
 * restart, and the old channel is no longer requested, which frees its
 * provider connection.
 */

export interface SourceSegment {
  /** Absolute upstream URL, or any stable key for generated segments. */
  uri: string;
  duration: number;
}

export interface FollowedSegment extends SourceSegment {
  sequence: number;
  /** A different source starts here. */
  discontinuity: boolean;
  /** Which source the segment came from. */
  source: string;
}

/** Segments listed in a media playlist, with relative URIs resolved. */
export function mediaSegments(text: string, playlistUrl: string): SourceSegment[] {
  const segments: SourceSegment[] = [];
  let duration: number | undefined;
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line) continue;
    if (line.startsWith('#EXTINF:')) {
      duration = Number.parseFloat(line.slice('#EXTINF:'.length));
      continue;
    }
    if (line.startsWith('#')) continue;
    if (duration === undefined) continue;
    try {
      segments.push({ uri: new URL(line, playlistUrl).toString(), duration: Number.isFinite(duration) ? duration : 6 });
    } catch {
      // Skip a URI that can't be resolved.
    }
    duration = undefined;
  }
  return segments;
}

/** The first variant of a master playlist, or undefined for a media playlist. */
export function firstVariant(text: string, playlistUrl: string): string | undefined {
  const lines = text.split(/\r?\n/).map((l) => l.trim());
  const at = lines.findIndex((l) => l.startsWith('#EXT-X-STREAM-INF'));
  if (at === -1) return undefined;
  const uri = lines.slice(at + 1).find((l) => l && !l.startsWith('#'));
  if (!uri) return undefined;
  try {
    return new URL(uri, playlistUrl).toString();
  } catch {
    return undefined;
  }
}

export interface FollowOptions {
  /** Segments kept in the playlist window. */
  windowSize?: number;
  /** Segments taken from a newly joined source, counted back from its live edge. */
  joinSegments?: number;
}

export class FollowSession {
  private window: FollowedSegment[] = [];
  private nextSequence = 0;
  private discontinuitySequence = 0;
  private current: string | undefined;
  private seen = new Set<string>();
  private readonly windowSize: number;
  private readonly joinSegments: number;
  /** When a player last asked for the playlist. */
  polledAt = 0;
  /** Which device asked, for the status page. */
  polledBy = '';

  constructor(options: FollowOptions = {}) {
    this.windowSize = options.windowSize ?? 8;
    this.joinSegments = options.joinSegments ?? 3;
  }

  /** The source the playlist is on now. */
  get source(): string | undefined {
    return this.current;
  }

  /**
   * Adds the latest segments of `source` and returns the window. A new source
   * joins near its live edge, after a discontinuity.
   */
  update(source: string, segments: SourceSegment[]): FollowedSegment[] {
    let fresh: SourceSegment[];
    let discontinuity = false;
    if (source !== this.current) {
      discontinuity = this.window.length > 0;
      this.current = source;
      this.seen = new Set();
      fresh = segments.slice(-this.joinSegments);
    } else {
      fresh = segments.filter((s) => !this.seen.has(s.uri));
    }

    for (const segment of fresh) {
      this.seen.add(segment.uri);
      this.window.push({ ...segment, sequence: this.nextSequence++, discontinuity, source });
      discontinuity = false;
    }
    // Remember only recent URIs; older ones have left the upstream playlist.
    if (this.seen.size > 64) this.seen = new Set(segments.map((s) => s.uri));

    while (this.window.length > this.windowSize) {
      const dropped = this.window.shift()!;
      if (dropped.discontinuity) this.discontinuitySequence++;
    }
    return this.window;
  }

  /** The playlist text, with each segment URI produced by `uriFor`. */
  render(uriFor: (segment: FollowedSegment) => string): string {
    const target = Math.max(1, ...this.window.map((s) => Math.ceil(s.duration)));
    const lines = [
      '#EXTM3U',
      '#EXT-X-VERSION:3',
      `#EXT-X-TARGETDURATION:${target}`,
      `#EXT-X-MEDIA-SEQUENCE:${this.window[0]?.sequence ?? this.nextSequence}`,
      `#EXT-X-DISCONTINUITY-SEQUENCE:${this.discontinuitySequence}`,
    ];
    for (const segment of this.window) {
      if (segment.discontinuity) lines.push('#EXT-X-DISCONTINUITY');
      lines.push(`#EXTINF:${segment.duration.toFixed(3)},`, uriFor(segment));
    }
    return `${lines.join('\n')}\n`;
  }
}
