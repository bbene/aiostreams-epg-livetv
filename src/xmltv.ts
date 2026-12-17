import { createReadStream } from 'node:fs';
import { open } from 'node:fs/promises';
import type { Readable } from 'node:stream';
import { createGunzip } from 'node:zlib';
import { SaxesParser, type SaxesTagPlain } from 'saxes';

export interface XmltvChannel {
  id: string;
  names: string[];
  icon?: string;
}

export interface XmltvProgramme {
  channel: string;
  /** Unix milliseconds. */
  start: number;
  /** Unix milliseconds, or undefined when the guide gives no stop time. */
  stop?: number;
  title: string;
  subTitle?: string;
  desc?: string;
  icon?: string;
  categories: string[];
  season?: number;
  episode?: number;
  cast: string[];
  directors: string[];
  live: boolean;
  isNew: boolean;
}

export interface XmltvHandlers {
  channel(channel: XmltvChannel): void;
  programme(programme: XmltvProgramme): void;
}

/**
 * Parses an XMLTV time such as `20261216050000 +0000`. Missing parts count as
 * zero and a missing offset means UTC. Returns undefined for anything else.
 */
export function parseXmltvTime(value: string | undefined): number | undefined {
  if (!value) return undefined;
  const match = value.trim().match(/^(\d{4})(\d{2})?(\d{2})?(\d{2})?(\d{2})?(\d{2})?\s*([+-]\d{2}:?\d{2}|Z)?/);
  if (!match) return undefined;
  const [, y, mo = '01', d = '01', h = '00', mi = '00', s = '00', tz] = match;
  let ms = Date.UTC(Number(y), Number(mo) - 1, Number(d), Number(h), Number(mi), Number(s));
  if (tz && tz !== 'Z') {
    const sign = tz.startsWith('-') ? -1 : 1;
    const digits = tz.slice(1).replace(':', '');
    ms -= sign * (Number(digits.slice(0, 2)) * 60 + Number(digits.slice(2, 4))) * 60_000;
  }
  return Number.isFinite(ms) ? ms : undefined;
}

/** Reads season and episode from an `<episode-num>` value. */
export function parseEpisodeNum(system: string | undefined, value: string): { season?: number; episode?: number } {
  const text = value.trim();
  if (system === 'xmltv_ns') {
    // Zero-based "season.episode.part", each optionally "n/total".
    const [s, e] = text.split('.').map((part) => part.split('/')[0]!.trim());
    const season = s ? Number(s) + 1 : undefined;
    const episode = e ? Number(e) + 1 : undefined;
    return {
      season: Number.isFinite(season) ? season : undefined,
      episode: Number.isFinite(episode) ? episode : undefined,
    };
  }
  const match = text.match(/S(\d+)\s*E(\d+)/i);
  if (match) return { season: Number(match[1]), episode: Number(match[2]) };
  return {};
}

/**
 * Streams an XMLTV document and calls the handlers for each channel and
 * programme. Memory stays flat however large the guide is.
 */
export async function parseXmltv(stream: Readable, handlers: XmltvHandlers): Promise<void> {
  const parser = new SaxesParser({ xmlns: false });

  let channel: XmltvChannel | null = null;
  let programme: XmltvProgramme | null = null;
  let text = '';
  let episodeSystem: string | undefined;
  let error: Error | null = null;

  parser.on('opentag', (tag: SaxesTagPlain) => {
    text = '';
    const attrs = tag.attributes as Record<string, string>;
    switch (tag.name) {
      case 'channel':
        if (!programme && attrs.id) channel = { id: attrs.id, names: [] };
        break;
      case 'programme': {
        const start = parseXmltvTime(attrs.start);
        if (attrs.channel && start !== undefined) {
          programme = {
            channel: attrs.channel,
            start,
            stop: parseXmltvTime(attrs.stop),
            title: '',
            categories: [],
            cast: [],
            directors: [],
            live: false,
            isNew: false,
          };
        }
        break;
      }
      case 'icon':
        if (programme && !programme.icon && attrs.src) programme.icon = attrs.src;
        else if (channel && !channel.icon && attrs.src) channel.icon = attrs.src;
        break;
      case 'episode-num':
        episodeSystem = attrs.system;
        break;
      case 'live':
        if (programme) programme.live = true;
        break;
      case 'new':
        if (programme) programme.isNew = true;
        break;
    }
  });

  parser.on('text', (value) => {
    text += value;
  });
  parser.on('cdata', (value) => {
    text += value;
  });

  parser.on('closetag', (tag) => {
    const value = text.trim();
    text = '';
    if (programme) {
      switch (tag.name) {
        case 'title':
          if (!programme.title) programme.title = value;
          break;
        case 'sub-title':
          if (!programme.subTitle && value) programme.subTitle = value;
          break;
        case 'desc':
          if (!programme.desc && value) programme.desc = value;
          break;
        case 'category':
          if (value && !programme.categories.includes(value)) programme.categories.push(value);
          break;
        case 'actor':
          if (value) programme.cast.push(value);
          break;
        case 'director':
          if (value) programme.directors.push(value);
          break;
        case 'episode-num': {
          const parsed = parseEpisodeNum(episodeSystem, value);
          programme.season ??= parsed.season;
          programme.episode ??= parsed.episode;
          break;
        }
        case 'programme':
          if (programme.title) handlers.programme(programme);
          programme = null;
          break;
      }
    } else if (channel) {
      if (tag.name === 'display-name' && value && !channel.names.includes(value)) channel.names.push(value);
      else if (tag.name === 'channel') {
        handlers.channel(channel);
        channel = null;
      }
    }
  });

  parser.on('error', (err) => {
    error ??= err;
  });

  for await (const chunk of stream) {
    parser.write(typeof chunk === 'string' ? chunk : (chunk as Buffer).toString('utf8'));
    if (error) throw error;
  }
  parser.close();
  if (error) throw error;
}

/** Opens a guide file for parsing, un-gzipping it when it starts with the gzip magic bytes. */
export async function openGuideFile(path: string): Promise<Readable> {
  const handle = await open(path, 'r');
  const magic = Buffer.alloc(2);
  await handle.read(magic, 0, 2, 0);
  await handle.close();
  const file = createReadStream(path);
  if (magic[0] === 0x1f && magic[1] === 0x8b) {
    const gunzip = createGunzip();
    file.on('error', (err) => gunzip.destroy(err));
    const out = file.pipe(gunzip);
    out.setEncoding('utf8');
    return out;
  }
  file.setEncoding('utf8');
  return file;
}
