import { describe, expect, it } from 'vitest';
import { pkceChallenge, randomToken, safeEqual, sha256Hex, signValue, verifyValue } from '../src/utils/tokens.js';
import { safeReturnTo } from '../src/controllers/authController.js';

const secret = 'x'.repeat(32);

describe('PKCE and tokens', () => {
  it('matches the RFC 7636 S256 example', () => {
    expect(pkceChallenge('dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk')).toBe(
      'E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM',
    );
  });
  it('makes unique 43-character tokens and a stable hash', () => {
    const a = randomToken();
    expect(a).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(randomToken()).not.toBe(a);
    expect(sha256Hex('abc')).toBe('ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad');
  });
  it('compares in constant time, equal strings only', () => {
    expect(safeEqual('abc', 'abc')).toBe(true);
    expect(safeEqual('abc', 'abd')).toBe(false);
    expect(safeEqual('abc', 'abcd')).toBe(false);
  });
});

describe('signed cookie values', () => {
  it('reads back what was signed', () => {
    const signed = signValue({ state: 's1' }, secret, 60);
    expect(verifyValue<{ state: string }>(signed, secret)).toMatchObject({ state: 's1' });
  });
  it('rejects a tampered body, a wrong secret, junk and an expired value', () => {
    const signed = signValue({ state: 's1' }, secret, 60);
    const [body, sig] = signed.split('.');
    const forged = Buffer.from(JSON.stringify({ state: 'evil', exp: Date.now() + 60_000 })).toString('base64url');
    expect(verifyValue(`${forged}.${sig}`, secret)).toBeNull();
    expect(verifyValue(`${body}.${sig}`, 'y'.repeat(32))).toBeNull();
    expect(verifyValue('nodot', secret)).toBeNull();
    expect(verifyValue(undefined, secret)).toBeNull();
    expect(verifyValue(signValue({ a: 1 }, secret, 60, Date.now() - 120_000), secret)).toBeNull();
  });
});

describe('safeReturnTo', () => {
  const origins = ['https://katta.cc', 'http://localhost:5173'];
  it('keeps a URL on an allowed origin', () => {
    expect(safeReturnTo('https://katta.cc/courses/x', origins)).toBe('https://katta.cc/courses/x');
    expect(safeReturnTo('http://localhost:5173/a?b=1', origins)).toBe('http://localhost:5173/a?b=1');
  });
  it.each([
    'https://evil.test/',
    'https://katta.cc.evil.test/',
    'https://katta.cc@evil.test/',
    'https://evil.test\\@katta.cc/',
    '//evil.test',
    '/relative',
    'javascript:alert(1)',
    'http://katta.cc/',
    '',
    undefined,
    ['https://katta.cc/'],
  ])('falls back to the first origin for %s', (bad) => {
    expect(safeReturnTo(bad, origins)).toBe('https://katta.cc/');
  });
});
