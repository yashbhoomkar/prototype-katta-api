import { cpSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { isProduction, main } from '../src/content/cli.js';

const FIXTURE = path.resolve('tests/fixtures/course');
const dirs: string[] = [];
const tmp = () => {
  const d = mkdtempSync(path.join(tmpdir(), 'tk-cli-'));
  dirs.push(d);
  return d;
};
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

describe('content:import --emit-sql', () => {
  it('writes a script without DATABASE_URL, and --publish-at fills drafts', async () => {
    vi.stubEnv('DATABASE_URL', '');
    vi.spyOn(console, 'log').mockImplementation(() => undefined);
    const out = path.join(tmp(), 'lessons.sql');
    expect(await main([FIXTURE, '--emit-sql', out, '--publish-at', '2027-01-01T00:00:00Z'])).toBe(0);
    const text = readFileSync(out, 'utf8');
    expect(text).toMatch(/\nBEGIN;\n/);
    expect(text.trimEnd().endsWith('COMMIT;')).toBe(true);
    expect(text).toContain('2027-01-01T00:00:00.000Z');
    expect(text).not.toMatch(/^\\/m); // no psql meta-commands
  });

  it('rejects a bad --publish-at, --dry-run with --emit-sql, and a problem folder', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const out = path.join(tmp(), 'x.sql');
    expect(await main([FIXTURE, '--emit-sql', out, '--publish-at', 'tomorrow'])).toBe(2);
    expect(await main([FIXTURE, '--emit-sql', out, '--dry-run'])).toBe(2);
    expect(await main(['--emit-sql', out])).toBe(2);
    const bad = tmp();
    cpSync(FIXTURE, bad, { recursive: true });
    rmSync(path.join(bad, 'course.yaml'));
    expect(await main([bad, '--emit-sql', out])).toBe(1);
  });
});

describe('isProduction', () => {
  const env = (url: string, NODE_ENV = 'development') => ({ NODE_ENV, DATABASE_URL: url });
  it('treats only a local database outside production as safe', () => {
    expect(isProduction(env('postgresql://u:p@localhost:5432/x'))).toBe(false);
    expect(isProduction(env('postgresql://u:p@127.0.0.1/x'))).toBe(false);
    expect(isProduction(env('postgresql://u:p@db.internal.example.com/x'))).toBe(true);
    expect(isProduction(env('postgresql://u:p@db.abc.supabase.co/x'))).toBe(true);
    expect(isProduction(env('postgresql://u:p@localhost/x', 'production'))).toBe(true);
    expect(isProduction(env('postgresql://u:p@/postgres?host=db.abc.supabase.co'))).toBe(true);
    expect(isProduction(env('postgresql:///postgres'))).toBe(true);
    expect(isProduction(env('not a url'))).toBe(true);
  });
});
