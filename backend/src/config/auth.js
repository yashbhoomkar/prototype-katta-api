// Sign-in with Google, accounts in MongoDB. Turned on only when all three settings exist:
//   GOOGLE_CLIENT_ID, MONGODB_URI, SESSION_SECRET (32+ characters)
// Optional: ACCOUNTS_DB (default techkatta_app), GOOGLE_JWKS_URL (tests), COOKIE_SECURE=0 (local http).
export { AuthError, googleVerifier } from '../services/google-auth.service.js';
export { openAccounts, SESSION_DAYS, MAX_SESSION_DAYS, errorKind } from '../repositories/accounts.repo.js';

export function authConfig(env = process.env) {
  const clientId = (env.GOOGLE_CLIENT_ID || '').trim();
  const uri = (env.MONGODB_URI || '').trim();
  const secret = env.SESSION_SECRET || '';
  const missing = [
    !clientId && 'GOOGLE_CLIENT_ID',
    !uri && 'MONGODB_URI',
    secret.length < 32 && 'SESSION_SECRET (32+ characters)',
  ].filter(Boolean);
  return {
    enabled: missing.length === 0,
    missing,
    clientId,
    uri,
    secret,
    dbName: env.ACCOUNTS_DB || 'techkatta_app',
    jwksUrl: env.GOOGLE_JWKS_URL || undefined,
    secureCookie: env.COOKIE_SECURE !== '0',
  };
}
