import type { Env } from '../config/env.js';
import type { ProviderProfile } from '../models/userModel.js';
import { AppError } from './AppError.js';

// Google is the only sign-in provider. The provider name is stored with each account (as text), so
// another one can be added later without a migration.
export const PROVIDER = 'google';

const AUTHORIZE_URL = 'https://accounts.google.com/o/oauth2/v2/auth';
const TOKEN_URL = 'https://oauth2.googleapis.com/token';
const USERINFO_URL = 'https://openidconnect.googleapis.com/v1/userinfo';

export interface ProviderConfig {
  clientId: string;
  clientSecret: string;
  redirectUri: string;
}

// The Google settings, or a 503 when sign-in is not set up.
export function providerConfig(env: Env): ProviderConfig {
  const { GOOGLE_CLIENT_ID: clientId, GOOGLE_CLIENT_SECRET: clientSecret, API_PUBLIC_URL, AUTH_COOKIE_SECRET } = env;
  if (!clientId || !clientSecret || !API_PUBLIC_URL || !AUTH_COOKIE_SECRET || env.CORS_ORIGINS.length === 0) {
    throw new AppError(503, 'sign_in_unavailable', 'Sign in is not set up');
  }
  return { clientId, clientSecret, redirectUri: `${API_PUBLIC_URL}/v1/auth/${PROVIDER}/callback` };
}

export function authorizeUrl(cfg: ProviderConfig, state: string, challenge: string) {
  const url = new URL(AUTHORIZE_URL);
  url.search = new URLSearchParams({
    client_id: cfg.clientId,
    redirect_uri: cfg.redirectUri,
    response_type: 'code',
    scope: 'openid email profile',
    state,
    code_challenge: challenge,
    code_challenge_method: 'S256',
  }).toString();
  return url.toString();
}

// Trades the code for the user's profile. `email` is set only when Google says it is verified.
export async function fetchProfile(cfg: ProviderConfig, code: string, verifier: string): Promise<ProviderProfile> {
  const token = await request<{ access_token?: unknown }>(TOKEN_URL, {
    method: 'POST',
    headers: { Accept: 'application/json', 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      client_id: cfg.clientId,
      client_secret: cfg.clientSecret,
      redirect_uri: cfg.redirectUri,
      grant_type: 'authorization_code',
      code,
      code_verifier: verifier,
    }),
  });
  if (typeof token.access_token !== 'string' || !token.access_token) throw new Error('provider sent no access token');

  const info = await request<{
    sub?: string;
    email?: string;
    email_verified?: boolean;
    name?: string;
    picture?: string;
  }>(USERINFO_URL, { headers: { Authorization: `Bearer ${token.access_token}` } });
  if (!info.sub) throw new Error('provider sent no user id');
  return {
    providerUserId: info.sub,
    email: info.email_verified === true && info.email ? info.email.toLowerCase() : null,
    name: info.name ?? null,
    avatarUrl: info.picture ?? null,
  };
}

async function request<T>(url: string, init: RequestInit): Promise<T> {
  const res = await fetch(url, { ...init, signal: AbortSignal.timeout(8_000) });
  if (!res.ok) throw new Error(`${new URL(url).host} answered ${res.status}`);
  return (await res.json()) as T;
}
