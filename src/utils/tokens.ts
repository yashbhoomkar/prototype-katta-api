import { createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto';

const b64 = (buf: Buffer) => buf.toString('base64url');

// A random 32-byte value for a session cookie, a state or a PKCE verifier.
export const randomToken = () => b64(randomBytes(32));

// What the database stores for a session token (the token itself is never stored).
export const sha256Hex = (value: string) => createHash('sha256').update(value).digest('hex');

// PKCE (RFC 7636), method S256.
export const pkceChallenge = (verifier: string) => b64(createHash('sha256').update(verifier).digest());

// Equal strings, compared in constant time (hashing first hides the length too).
export function safeEqual(a: string, b: string) {
  return timingSafeEqual(createHash('sha256').update(a).digest(), createHash('sha256').update(b).digest());
}

// `payload.signature`: a JSON value we can read back only if we signed it and it has not expired.
export function signValue(value: object, secret: string, ttlSeconds: number, now = Date.now()) {
  const body = b64(Buffer.from(JSON.stringify({ ...value, exp: now + ttlSeconds * 1000 })));
  return `${body}.${hmac(body, secret)}`;
}

export function verifyValue<T extends object>(signed: string | undefined, secret: string, now = Date.now()): T | null {
  const dot = signed?.indexOf('.') ?? -1;
  if (!signed || dot < 1) return null;
  const body = signed.slice(0, dot);
  if (!safeEqual(signed.slice(dot + 1), hmac(body, secret))) return null;
  try {
    const value = JSON.parse(Buffer.from(body, 'base64url').toString()) as T & { exp?: number };
    return typeof value.exp === 'number' && value.exp > now ? value : null;
  } catch {
    return null;
  }
}

const hmac = (body: string, secret: string) => b64(createHmac('sha256', secret).update(body).digest());
