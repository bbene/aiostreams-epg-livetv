import { createCipheriv, createDecipheriv, createHash, randomBytes } from 'node:crypto';
import { z } from 'zod';

/** User settings carried in the `{config}` path segment of every addon URL. */
export const UserConfigSchema = z.object({
  /** M3U playlist URL. Google Drive share links are accepted. */
  m3uUrl: z.url({ protocol: /^https?$/ }),
  /** XMLTV guide URLs. When empty, the playlist's `url-tvg` header is used. */
  epgUrls: z.array(z.url({ protocol: /^https?$/ })).max(5).default([]),
  /** Only list channels whose `group-title` is in this list. Empty means all groups. */
  groups: z.array(z.string().min(1)).default([]),
  /**
   * Relay streams through this server: adds CORS headers so browser players
   * work, and keeps provider logins out of the URLs clients see. Needs SECRET_KEY.
   */
  proxyStreams: z.boolean().default(false),
  /** Show separator rows (such as `### LOCAL NETWORKS ###`) and info channels. */
  showSeparators: z.boolean().default(false),
  /** For Xtream-style `/live/user/pass/id.ts` URLs, also offer the provider's HLS (.m3u8) version, first. */
  xtreamHls: z.boolean().default(true),
  /** Hours added to every guide time. */
  timeShift: z.number().min(-24).max(24).default(0),
  /** Manual matches from an M3U channel name to an XMLTV channel id. */
  overrides: z.record(z.string(), z.string()).default({}),
  /** Display name of the addon in AIOStreams. */
  name: z.string().trim().min(1).max(60).optional(),
});

export type UserConfig = z.infer<typeof UserConfigSchema>;
export type UserConfigInput = z.input<typeof UserConfigSchema>;

const ENCRYPTED_PREFIX = 'e.';
const PLAIN_PREFIX = 'p.';

export class ConfigError extends Error {}

function keyFrom(secret: string): Buffer {
  return createHash('sha256').update(secret, 'utf8').digest();
}

/**
 * Encodes a config for use in a URL. With a secret the config is encrypted with
 * AES-256-GCM, because playlists usually embed provider credentials. Without
 * one it is plain base64url JSON, which is only meant for local testing.
 */
export function encodeConfig(input: UserConfigInput, secret?: string): string {
  const config = UserConfigSchema.parse(input);
  const json = Buffer.from(JSON.stringify(config), 'utf8');
  if (!secret) return PLAIN_PREFIX + json.toString('base64url');

  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', keyFrom(secret), iv);
  const body = Buffer.concat([cipher.update(json), cipher.final()]);
  const tag = cipher.getAuthTag();
  return ENCRYPTED_PREFIX + Buffer.concat([iv, tag, body]).toString('base64url');
}

/** Decodes and validates a config segment. Throws ConfigError on any problem. */
export function decodeConfig(segment: string, secret?: string): UserConfig {
  let json: string;
  if (segment.startsWith(ENCRYPTED_PREFIX)) {
    if (!secret) throw new ConfigError('This config is encrypted but the server has no SECRET_KEY');
    const raw = Buffer.from(segment.slice(ENCRYPTED_PREFIX.length), 'base64url');
    if (raw.length < 29) throw new ConfigError('Config is too short');
    try {
      const decipher = createDecipheriv('aes-256-gcm', keyFrom(secret), raw.subarray(0, 12));
      decipher.setAuthTag(raw.subarray(12, 28));
      json = Buffer.concat([decipher.update(raw.subarray(28)), decipher.final()]).toString('utf8');
    } catch {
      throw new ConfigError('Config could not be decrypted');
    }
  } else if (segment.startsWith(PLAIN_PREFIX)) {
    if (secret) throw new ConfigError('Plain configs are disabled because the server has a SECRET_KEY');
    json = Buffer.from(segment.slice(PLAIN_PREFIX.length), 'base64url').toString('utf8');
  } else {
    throw new ConfigError('Unrecognised config format');
  }

  let data: unknown;
  try {
    data = JSON.parse(json);
  } catch {
    throw new ConfigError('Config is not valid JSON');
  }
  const result = UserConfigSchema.safeParse(data);
  if (!result.success) throw new ConfigError(`Invalid config: ${z.prettifyError(result.error)}`);
  return result.data;
}

/** Encrypts a short string (such as an upstream stream URL) into a URL-safe token. */
export function seal(text: string, secret: string): string {
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', keyFrom(secret), iv);
  const body = Buffer.concat([cipher.update(text, 'utf8'), cipher.final()]);
  return Buffer.concat([iv, cipher.getAuthTag(), body]).toString('base64url');
}

/** Reverses seal(). Returns undefined for any token this server did not make. */
export function unseal(token: string, secret: string): string | undefined {
  const raw = Buffer.from(token, 'base64url');
  if (raw.length < 29) return undefined;
  try {
    const decipher = createDecipheriv('aes-256-gcm', keyFrom(secret), raw.subarray(0, 12));
    decipher.setAuthTag(raw.subarray(12, 28));
    return Buffer.concat([decipher.update(raw.subarray(28)), decipher.final()]).toString('utf8');
  } catch {
    return undefined;
  }
}
