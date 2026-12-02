import { describe, expect, it } from 'vitest';
import { loadEnv } from '../src/config/env.js';

describe('loadEnv', () => {
  it('applies defaults', () => {
    const env = loadEnv({ DATABASE_URL: 'postgresql://u:p@h:5432/d' });
    expect(env).toMatchObject({ PORT: 5100, HOST: '127.0.0.1', NODE_ENV: 'production', CORS_ORIGINS: [] });
  });
  it('splits CORS origins', () => {
    const env = loadEnv({
      DATABASE_URL: 'postgresql://u:p@h/d',
      CORS_ORIGINS: 'https://a.katta.cc, https://b.katta.cc',
    });
    expect(env.CORS_ORIGINS).toEqual(['https://a.katta.cc', 'https://b.katta.cc']);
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
