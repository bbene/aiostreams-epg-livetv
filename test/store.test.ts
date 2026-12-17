import { describe, expect, it } from 'vitest';
import type { Fetcher } from '../src/fetcher.js';
import { PlaylistStore } from '../src/store.js';

const body = (n: number) => Buffer.from(`#EXTM3U\n#EXTINF:-1,Channel ${n}\nhttp://x.example/${n}\n`);

describe('PlaylistStore', () => {
  it('serves stale copies while refreshing, and keeps them when refresh fails', async () => {
    let now = 0;
    let version = 1;
    let fail = false;
    const fetcher: Fetcher = async () => {
      if (fail) throw new Error('down');
      return { status: 'ok', body: body(version) };
    };
    const store = new PlaylistStore({ fetcher, ttlMs: 1000, now: () => now });

    expect((await store.get('u')).entries[0]!.title).toBe('Channel 1');
    version = 2;
    now = 2000;
    expect((await store.get('u')).entries[0]!.title).toBe('Channel 1');
    await new Promise((r) => setTimeout(r, 0));
    expect((await store.get('u')).entries[0]!.title).toBe('Channel 2');

    fail = true;
    now = 5000;
    expect((await store.get('u')).entries[0]!.title).toBe('Channel 2');
    await new Promise((r) => setTimeout(r, 0));
    expect((await store.get('u')).entries[0]!.title).toBe('Channel 2');
  });

  it('evicts the least recently used playlist', async () => {
    let calls = 0;
    const fetcher: Fetcher = async () => {
      calls++;
      return { status: 'ok', body: body(1) };
    };
    let now = 0;
    const store = new PlaylistStore({ fetcher, maxEntries: 2, now: () => ++now });
    await store.get('a');
    await store.get('b');
    await store.get('a');
    await store.get('c');
    await store.get('a');
    expect(calls).toBe(3);
    await store.get('b');
    expect(calls).toBe(4);
  });
});
