import { Readable } from 'node:stream';
import { describe, expect, it } from 'vitest';
import { parseEpisodeNum, parseXmltv, parseXmltvTime, type XmltvChannel, type XmltvProgramme } from '../src/xmltv.js';

describe('parseXmltvTime', () => {
  it('handles offsets, missing parts and junk', () => {
    expect(parseXmltvTime('20261217013000 +0100')).toBe(Date.parse('2026-12-17T00:30:00Z'));
    expect(parseXmltvTime('20261217000000 -0600')).toBe(Date.parse('2026-12-17T06:00:00Z'));
    expect(parseXmltvTime('202612170130')).toBe(Date.parse('2026-12-17T01:30:00Z'));
    expect(parseXmltvTime('20261217013000 +05:30')).toBe(Date.parse('2026-12-16T20:00:00Z'));
    expect(parseXmltvTime('soon')).toBeUndefined();
    expect(parseXmltvTime(undefined)).toBeUndefined();
  });
});

describe('parseEpisodeNum', () => {
  it('reads xmltv_ns and onscreen forms', () => {
    expect(parseEpisodeNum('xmltv_ns', '40.11.')).toEqual({ season: 41, episode: 12 });
    expect(parseEpisodeNum('xmltv_ns', '.4/10.')).toEqual({ season: undefined, episode: 5 });
    expect(parseEpisodeNum('onscreen', 'S02E05')).toEqual({ season: 2, episode: 5 });
    expect(parseEpisodeNum('dd_progid', 'EP123')).toEqual({});
  });
});

describe('parseXmltv', () => {
  it('reads channels and programmes in any attribute order', async () => {
    const xml = `<tv>
      <channel id="a"><display-name>A</display-name><display-name>A HD</display-name><icon src="a.png"/></channel>
      <programme start="20261217000000 +0000" channel="a"><title>One</title><icon src="one.jpg"/><credits><actor>X</actor></credits></programme>
      <programme channel="a" start="20261217010000 +0000" stop="20261217020000 +0000"><title>Two</title><live/></programme>
    </tv>`;
    const channels: XmltvChannel[] = [];
    const programmes: XmltvProgramme[] = [];
    await parseXmltv(Readable.from([xml.slice(0, 50), xml.slice(50)]), {
      channel: (c) => channels.push(c),
      programme: (p) => programmes.push(p),
    });
    expect(channels).toEqual([{ id: 'a', names: ['A', 'A HD'], icon: 'a.png' }]);
    expect(programmes.map((p) => [p.title, p.icon, p.cast, p.live, p.stop])).toEqual([
      ['One', 'one.jpg', ['X'], false, undefined],
      ['Two', undefined, [], true, Date.parse('2026-12-17T02:00:00Z')],
    ]);
  });

  it('rejects malformed XML', async () => {
    await expect(parseXmltv(Readable.from(['<tv><channel id="a"></tv>']), { channel() {}, programme() {} })).rejects.toThrow();
  });
});
