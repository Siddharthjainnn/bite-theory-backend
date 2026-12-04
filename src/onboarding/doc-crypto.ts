import * as crypto from 'crypto';

/**
 * Encryption for rider KYC data (AES-256-GCM) and blind indexes (HMAC) for
 * duplicate checks without storing numbers in the clear.
 *
 * Env RIDER_DOC_KEY: 32 random bytes, base64 or hex. Generate once with
 *   node -e "console.log(require('crypto').randomBytes(32).toString('base64'))"
 * and keep a copy somewhere safe: without it the stored documents can't be read.
 * No key → onboarding refuses to store anything (never falls back to plain text).
 */

function key(): Buffer | null {
  const raw = process.env.RIDER_DOC_KEY || '';
  if (!raw) return null;
  const k = /^[0-9a-f]{64}$/i.test(raw) ? Buffer.from(raw, 'hex') : Buffer.from(raw, 'base64');
  return k.length === 32 ? k : null;
}

export function docKeyReady(): boolean {
  return key() !== null;
}

function need(): Buffer {
  const k = key();
  if (!k) throw new Error('RIDER_DOC_KEY is not set (32 bytes, base64 or hex)');
  return k;
}

export type Sealed = { iv: Buffer; tag: Buffer; data: Buffer };

export function seal(plain: Buffer, aad: string): Sealed {
  const iv = crypto.randomBytes(12);
  const c = crypto.createCipheriv('aes-256-gcm', need(), iv);
  c.setAAD(Buffer.from(aad));
  const data = Buffer.concat([c.update(plain), c.final()]);
  return { iv, tag: c.getAuthTag(), data };
}

export function open(s: Sealed, aad: string): Buffer {
  const d = crypto.createDecipheriv('aes-256-gcm', need(), s.iv);
  d.setAAD(Buffer.from(aad));
  d.setAuthTag(s.tag);
  return Buffer.concat([d.update(s.data), d.final()]);
}

/** A short text field → "v1:<iv>:<tag>:<data>" (base64). */
export function sealText(text: string, aad: string): string {
  const s = seal(Buffer.from(text, 'utf8'), aad);
  return `v1:${s.iv.toString('base64')}:${s.tag.toString('base64')}:${s.data.toString('base64')}`;
}

export function openText(v: string, aad: string): string {
  const [ver, iv, tag, data] = String(v || '').split(':');
  if (ver !== 'v1') throw new Error('Unknown sealed format');
  return open({ iv: Buffer.from(iv, 'base64'), tag: Buffer.from(tag, 'base64'), data: Buffer.from(data, 'base64') }, aad).toString('utf8');
}

/** Blind index: same input → same value, can't be reversed without the key. */
export function blindIndex(kind: string, value: string): string {
  return crypto.createHmac('sha256', need()).update(`${kind}:${value}`).digest('hex');
}

/** True when the bytes really are a JPEG / PNG / WebP image (magic numbers). */
export function imageType(b: Buffer): 'image/jpeg' | 'image/png' | 'image/webp' | null {
  if (b.length > 3 && b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return 'image/jpeg';
  if (b.length > 8 && b.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return 'image/png';
  if (b.length > 12 && b.subarray(0, 4).toString('ascii') === 'RIFF' && b.subarray(8, 12).toString('ascii') === 'WEBP') return 'image/webp';
  return null;
}
