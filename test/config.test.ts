import { describe, expect, it } from 'vitest';
import { ConfigError, decodeConfig, encodeConfig } from '../src/config.js';

const input = { m3uUrl: 'https://example.com/list.m3u', name: 'My TV' };

describe('config', () => {
  it('round-trips encrypted configs and fills defaults', () => {
    const segment = encodeConfig(input, 'secret');
    expect(segment.startsWith('e.')).toBe(true);
    expect(segment).not.toContain('example');
    expect(decodeConfig(segment, 'secret')).toEqual({
      m3uUrl: 'https://example.com/list.m3u',
      epgUrls: [],
      groups: [],
      showSeparators: false,
      xtreamHls: true,
      proxyStreams: false,
      timeShift: 0,
      overrides: {},
      name: 'My TV',
    });
  });

  it('rejects the wrong key and tampering', () => {
    const segment = encodeConfig(input, 'secret');
    expect(() => decodeConfig(segment, 'other')).toThrow(ConfigError);
    const tampered = segment.slice(0, -2) + (segment.endsWith('A') ? 'BB' : 'AA');
    expect(() => decodeConfig(tampered, 'secret')).toThrow(ConfigError);
  });

  it('uses plain configs only without a secret', () => {
    const plain = encodeConfig(input);
    expect(plain.startsWith('p.')).toBe(true);
    expect(decodeConfig(plain).m3uUrl).toBe(input.m3uUrl);
    expect(() => decodeConfig(plain, 'secret')).toThrow(ConfigError);
  });

  it('rejects invalid configs', () => {
    expect(() => decodeConfig('p.' + Buffer.from('{"m3uUrl":"ftp://x"}').toString('base64url'))).toThrow(ConfigError);
    expect(() => decodeConfig('garbage')).toThrow(ConfigError);
  });
});
