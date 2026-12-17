import { describe, expect, it } from 'vitest';
import { FollowSession, firstVariant, mediaSegments } from '../src/follow.js';

const seg = (name: string) => ({ uri: `http://x/${name}.ts`, duration: 6 });

describe('FollowSession', () => {
  it('appends new segments of the same source and trims the window', () => {
    const s = new FollowSession({ windowSize: 3, joinSegments: 2 });
    s.update('a', [seg('a1'), seg('a2'), seg('a3')]);
    expect(s.update('a', [seg('a2'), seg('a3'), seg('a4')]).map((x) => x.uri)).toEqual([
      'http://x/a2.ts',
      'http://x/a3.ts',
      'http://x/a4.ts',
    ]);
    const text = s.render((x) => x.uri);
    expect(text).toContain('#EXT-X-MEDIA-SEQUENCE:0');
    expect(text).not.toContain('#EXT-X-DISCONTINUITY\n');
  });

  it('joins a new source near its live edge after a discontinuity', () => {
    const s = new FollowSession({ windowSize: 4, joinSegments: 2 });
    s.update('a', [seg('a1'), seg('a2')]);
    const window = s.update('b', [seg('b1'), seg('b2'), seg('b3')]);
    expect(window.map((x) => [x.uri, x.discontinuity])).toEqual([
      ['http://x/a1.ts', false],
      ['http://x/a2.ts', false],
      ['http://x/b2.ts', true],
      ['http://x/b3.ts', false],
    ]);
    expect(s.source).toBe('b');
    // Dropping the discontinuity segment bumps the discontinuity sequence.
    s.update('b', [seg('b3'), seg('b4'), seg('b5'), seg('b6')]);
    const text = s.render((x) => x.uri);
    expect(text).toContain('#EXT-X-DISCONTINUITY-SEQUENCE:1');
    expect(text).toContain('#EXT-X-MEDIA-SEQUENCE:3');
  });
});

describe('playlist helpers', () => {
  it('lists media segments and finds the first variant', () => {
    expect(mediaSegments('#EXTM3U\n#EXTINF:5.5,\nseg.ts\n#EXT-X-ENDLIST\n', 'http://h/p/index.m3u8')).toEqual([
      { uri: 'http://h/p/seg.ts', duration: 5.5 },
    ]);
    expect(firstVariant('#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=1\nlow/i.m3u8\n', 'http://h/p/m.m3u8')).toBe(
      'http://h/p/low/i.m3u8',
    );
    expect(firstVariant('#EXTM3U\n#EXTINF:5,\nseg.ts\n', 'http://h/p/m.m3u8')).toBeUndefined();
  });
});
