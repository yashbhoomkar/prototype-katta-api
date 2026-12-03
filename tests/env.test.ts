import { describe, expect, it } from 'vitest';
import { loadEnv } from '../src/config/env.js';

describe('loadEnv', () => {
  it('applies defaults', () => {
    const env = loadEnv({ DATABASE_URL: 'postgresql://u:p@h:5432/d' });
    expect(env).toMatchObject({ PORT: 5100, HOST: '127.0.0.1', NODE_ENV: 'production', CORS_ORIGINS: [] });
  });
  it('splits web origins', () => {
    const env = loadEnv({
      DATABASE_URL: 'postgresql://u:p@h/d',
      CORS_ORIGINS: 'https://a.katta.cc, https://b.katta.cc',
    });
    expect(env.CORS_ORIGINS).toEqual(['https://a.katta.cc', 'https://b.katta.cc']);
  });
  it('stores web origins the way browsers send Origin, and rejects what is not a web address', () => {
    const base = { DATABASE_URL: 'postgresql://u:p@h/d' };
    expect(loadEnv({ ...base, CORS_ORIGINS: 'https://Katta.cc:443/, http://localhost:5173' }).CORS_ORIGINS).toEqual([
      'https://katta.cc',
      'http://localhost:5173',
    ]);
    expect(() => loadEnv({ ...base, CORS_ORIGINS: 'katta.cc' })).toThrow(/CORS_ORIGINS/);
    expect(() => loadEnv({ ...base, CORS_ORIGINS: 'ftp://katta.cc' })).toThrow(/CORS_ORIGINS/);
    expect(loadEnv({ ...base, CORS_ORIGINS: 'https://katta.cc/app/' }).CORS_ORIGINS).toEqual(['https://katta.cc']);
  });
  it('rejects a missing or non-Postgres DATABASE_URL without printing values', () => {
    expect(() => loadEnv({})).toThrow(/DATABASE_URL/);
    const secret = 'mysql://user:s3cret@h/d';
    try {
      loadEnv({ DATABASE_URL: secret });
      expect.unreachable();
    } catch (e) {
      expect(String(e)).toMatch(/DATABASE_URL/);
      expect(String(e)).not.toContain('s3cret');
    }
  });
});

describe('FEEDBACK_SALT', () => {
  const base = { DATABASE_URL: 'postgresql://u:p@localhost:5432/db' };
  it('may be missing or empty (feedback is then off) but not short', () => {
    expect(loadEnv(base).FEEDBACK_SALT).toBeUndefined();
    expect(loadEnv({ ...base, FEEDBACK_SALT: '' }).FEEDBACK_SALT).toBeUndefined();
    expect(() => loadEnv({ ...base, FEEDBACK_SALT: 'short' })).toThrow(/FEEDBACK_SALT/);
  });
});
