import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { headerGuideUrls, parseM3u } from '../src/m3u.js';

const sample = readFileSync(new URL('./fixtures/sample.m3u', import.meta.url), 'utf8');

describe('parseM3u', () => {
  const playlist = parseM3u(sample);

  it('reads header attributes and guide URLs', () => {
    expect(headerGuideUrls(playlist)).toEqual(['https://example.com/epg6.xml.gz']);
  });

  it('reads every entry with its attributes', () => {
    expect(playlist.entries).toHaveLength(7);
    const nbc = playlist.entries[2]!;
    expect(nbc.title).toBe('NBC [Scranton] 1080p');
    expect(nbc.attrs).toMatchObject({ cuid: '3170147', 'tvg-id': 'wbredt.us', 'group-title': '🇺🇸 TV Guide (USA)' });
    expect(nbc.url).toBe('http://provider.example/live/USER/PASS/1820347.ts');
  });

  it('keeps commas inside quoted attributes out of the title', () => {
    const sky = playlist.entries[5]!;
    expect(sky.attrs['tvg-name']).toBe('Sky Sports, Main Event');
    expect(sky.title).toBe('UK: Sky Sports, Main Event HD');
  });

  it('turns EXTVLCOPT lines into headers', () => {
    expect(playlist.entries[4]!.headers).toEqual({ 'User-Agent': 'TestAgent/1.0', Referer: 'https://ref.example/' });
  });

  it('never keeps the credentials directive', () => {
    expect(JSON.stringify(playlist)).not.toContain('EXT-X-CREDENTIALS');
    expect(playlist.header).not.toHaveProperty('username');
  });

  it('handles CRLF line endings, a BOM and EXTGRP', () => {
    const parsed = parseM3u('\uFEFF#EXTM3U\r\n#EXTINF:-1,Plain\r\n#EXTGRP:News\r\nhttp://x.example/1\r\n');
    expect(parsed.entries).toEqual([
      { title: 'Plain', attrs: { 'group-title': 'News' }, url: 'http://x.example/1', headers: {}, index: 0 },
    ]);
  });
});
