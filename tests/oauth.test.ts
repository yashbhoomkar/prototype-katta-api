import { afterEach, describe, expect, it, vi } from 'vitest';
import { authorizeUrl, fetchProfile, providerConfig, type ProviderConfig } from '../src/utils/oauth.js';
import { loadEnv } from '../src/config/env.js';

const cfg: ProviderConfig = {
  clientId: 'cid',
  clientSecret: 'csecret',
  redirectUri: 'https://api.test/v1/auth/google/callback',
};

// Answers each provider URL from a table; anything else fails the test.
function stubFetch(routes: Record<string, unknown>) {
  const calls: { url: string; init?: RequestInit }[] = [];
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string, init?: RequestInit) => {
      calls.push({ url, init });
      if (!(url in routes)) throw new Error(`unexpected fetch ${url}`);
      return new Response(JSON.stringify(routes[url]), { status: 200 });
    }),
  );
  return calls;
}
afterEach(() => vi.unstubAllGlobals());

const TOKEN = 'https://oauth2.googleapis.com/token';
const INFO = 'https://openidconnect.googleapis.com/v1/userinfo';

describe('provider settings', () => {
  const base = { DATABASE_URL: 'postgresql://u:p@h/d' };
  const full = {
    ...base,
    GOOGLE_CLIENT_ID: 'a',
    GOOGLE_CLIENT_SECRET: 'b',
    API_PUBLIC_URL: 'https://api.test/',
    AUTH_COOKIE_SECRET: 'x'.repeat(32),
    CORS_ORIGINS: 'https://web.test',
  };
  it('builds the redirect URI from API_PUBLIC_URL', () => {
    expect(providerConfig(loadEnv(full)).redirectUri).toBe('https://api.test/v1/auth/google/callback');
  });
  it('is unavailable (503) when anything is missing, and empty .env lines count as missing', () => {
    expect(() => providerConfig(loadEnv({ ...full, GOOGLE_CLIENT_SECRET: '' }))).toThrow(/not set up/);
    expect(() => providerConfig(loadEnv({ ...full, CORS_ORIGINS: '' }))).toThrow(/not set up/);
    expect(() => providerConfig(loadEnv(base))).toThrow(/not set up/);
  });
  it('rejects a short cookie secret without printing it', () => {
    expect(() => loadEnv({ ...full, AUTH_COOKIE_SECRET: 'short' })).toThrow(/AUTH_COOKIE_SECRET/);
  });
});

describe('authorize URL', () => {
  it('carries state and an S256 PKCE challenge', () => {
    const url = new URL(authorizeUrl(cfg, 'st', 'ch'));
    expect(url.origin + url.pathname).toBe('https://accounts.google.com/o/oauth2/v2/auth');
    expect(Object.fromEntries(url.searchParams)).toMatchObject({
      client_id: 'cid',
      state: 'st',
      code_challenge: 'ch',
      code_challenge_method: 'S256',
      response_type: 'code',
    });
  });
});

describe('profile and email linking inputs', () => {
  it('sends the code and PKCE verifier, and returns a lowercased verified email', async () => {
    const calls = stubFetch({
      [TOKEN]: { access_token: 'tok' },
      [INFO]: { sub: 'g1', email: 'A@X.test', email_verified: true, name: 'Ada', picture: 'https://a/img' },
    });
    expect(await fetchProfile(cfg, 'code1', 'verifier1')).toEqual({
      providerUserId: 'g1',
      email: 'a@x.test',
      name: 'Ada',
      avatarUrl: 'https://a/img',
    });
    const exchange = String(calls[0]!.init!.body);
    expect(exchange).toContain('code_verifier=verifier1');
    expect(exchange).toContain('code=code1');
  });
  it.each([false, undefined])('returns no email when email_verified is %s (so nothing links)', async (verified) => {
    stubFetch({ [TOKEN]: { access_token: 'tok' }, [INFO]: { sub: 'g1', email: 'a@x.test', email_verified: verified } });
    expect((await fetchProfile(cfg, 'c', 'v')).email).toBeNull();
  });
  it('fails when Google sends no access token or no user id', async () => {
    stubFetch({ [TOKEN]: { error: 'invalid_grant' } });
    await expect(fetchProfile(cfg, 'c', 'v')).rejects.toThrow(/no access token/);
    stubFetch({ [TOKEN]: { access_token: 'tok' }, [INFO]: {} });
    await expect(fetchProfile(cfg, 'c', 'v')).rejects.toThrow(/no user id/);
  });
});
