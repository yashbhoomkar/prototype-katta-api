import { describe, expect, it } from 'vitest';
import type { NextFunction, Request, Response } from 'express';
import { simpleRateLimit } from '../src/middleware/simpleRateLimit.js';
import { senderKey as limitKey } from '../src/utils/ipHash.js';

const run = (limit: ReturnType<typeof simpleRateLimit>, ip: string) => {
  let err: unknown;
  const res = { set: () => res } as unknown as Response;
  limit({ ip } as Request, res, ((e?: unknown) => (err = e)) as NextFunction);
  return err;
};

describe('simpleRateLimit', () => {
  it('allows max requests per window per IP, then opens a new window', () => {
    let t = 0;
    const limit = simpleRateLimit({ max: 2, windowMs: 1000, now: () => t });
    expect([run(limit, 'a'), run(limit, 'a')]).toEqual([undefined, undefined]);
    expect(run(limit, 'a')).toMatchObject({ status: 429 });
    expect(run(limit, 'b')).toBeUndefined();
    t = 1000;
    expect(run(limit, 'a')).toBeUndefined();
  });

  it('keeps memory bounded: when full of live windows, new senders are refused and nobody is forgotten', () => {
    const limit = simpleRateLimit({ max: 1, windowMs: 60_000, now: () => 0 });
    for (let i = 0; i < 10_000; i++) run(limit, `ip${i}`);
    expect(run(limit, 'new')).toMatchObject({ status: 429 });
    expect(run(limit, 'ip0')).toMatchObject({ status: 429 }); // still counted, not reset
  });

  it('makes room from expired windows when full', () => {
    let t = 0;
    const limit = simpleRateLimit({ max: 1, windowMs: 1000, now: () => t });
    for (let i = 0; i < 10_000; i++) run(limit, `ip${i}`);
    t = 1000;
    expect(run(limit, 'new')).toBeUndefined();
  });
});

describe('limitKey', () => {
  it('keeps IPv4 as is and groups IPv6 by /64', () => {
    expect(limitKey('203.0.113.7')).toBe('203.0.113.7');
    expect(limitKey('::ffff:203.0.113.7')).toBe('203.0.113.7');
    expect(limitKey('2001:0DB8:0001:0002::9')).toBe('2001:db8:1:2');
    expect(limitKey('::ffff:c000:201')).toBe('192.0.2.1');
    expect(limitKey('2001:db8:1:2:aaaa:bbbb:cccc:dddd')).toBe('2001:db8:1:2');
    expect(limitKey('2001:db8:1:2::9')).toBe('2001:db8:1:2');
    expect(limitKey('2001:db8::1')).toBe('2001:db8:0:0');
    expect(limitKey('::1')).toBe('0:0:0:0');
    expect(limitKey(undefined)).toBe('unknown');
  });
});
