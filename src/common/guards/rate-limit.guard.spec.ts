import { describe, expect, it } from 'vitest';
import { RateLimiter } from './rate-limit.guard.js';

describe('RateLimiter', () => {
  it('allows up to the limit inside the window and reports when to retry', () => {
    const limiter = new RateLimiter();
    for (let i = 0; i < 3; i++) expect(limiter.hit('ip', 3, 60_000, 1_000 + i).allowed).toBe(true);
    const blocked = limiter.hit('ip', 3, 60_000, 10_000);
    expect(blocked.allowed).toBe(false);
    expect(blocked.retryAfterSeconds).toBe(51); // oldest hit at 1s ages out at 61s
  });

  it('forgives old hits as the window slides', () => {
    const limiter = new RateLimiter();
    limiter.hit('ip', 1, 1_000, 0);
    expect(limiter.hit('ip', 1, 1_000, 500).allowed).toBe(false);
    expect(limiter.hit('ip', 1, 1_000, 1_001).allowed).toBe(true);
  });

  it('counts each key separately and can be reset', () => {
    const limiter = new RateLimiter();
    expect(limiter.hit('a', 1, 60_000).allowed).toBe(true);
    expect(limiter.hit('b', 1, 60_000).allowed).toBe(true);
    expect(limiter.hit('a', 1, 60_000).allowed).toBe(false);
    limiter.reset();
    expect(limiter.hit('a', 1, 60_000).allowed).toBe(true);
  });

  describe('when it holds more keys than it may', () => {
    const MINUTE = 60_000;
    const HOUR = 60 * MINUTE;
    /** How many keys it holds now. */
    const size = (limiter: RateLimiter) =>
      (limiter as unknown as { hits: Map<string, unknown> }).hits.size;
    const flood = (limiter: RateLimiter, keys: number, now: number, from = 0) => {
      for (let i = from; i < from + keys; i++) limiter.hit(`ip${i}`, 300, MINUTE, now);
    };

    it('keeps an hour-long count through short-window traffic, idle or still active', () => {
      const limiter = new RateLimiter(20);
      for (let i = 0; i < 5; i++) expect(limiter.hit('reset', 5, HOUR, i).allowed).toBe(true);
      flood(limiter, 19, 1_000); // idle by the time of the next lot
      flood(limiter, 100, 2 * MINUTE, 100); // all active at once
      expect(limiter.hit('reset', 5, HOUR, 2 * MINUTE)).toEqual({
        allowed: false,
        retryAfterSeconds: 58 * 60,
      });
    });

    it('drops the keys past their own window, and only those when that is enough', () => {
      const limiter = new RateLimiter(20);
      limiter.hit('old hour', 5, HOUR, 0);
      flood(limiter, 10, HOUR - MINUTE);
      flood(limiter, 10, HOUR + 1, 100); // the 21st key: the old hour and the first ten are past their windows
      expect(size(limiter)).toBe(10);
      expect(limiter.hit('ip100', 1, MINUTE, HOUR + 2).allowed).toBe(false);
    });

    it('never holds more than the maximum, and makes room for a while', () => {
      const limiter = new RateLimiter(20);
      for (let i = 0; i < 200; i++) {
        limiter.hit(`ip${i}`, 300, MINUTE, 1_000);
        expect(size(limiter)).toBeLessThanOrEqual(20);
      }
      const full = new RateLimiter(20);
      flood(full, 21, 1_000);
      expect(size(full)).toBe(18);
    });

    it('drops the least recently used first among equal windows', () => {
      const limiter = new RateLimiter(20);
      for (let i = 0; i < 20; i++) limiter.hit(`k${i}`, 2, HOUR, i);
      limiter.hit('k0', 2, HOUR, 50); // the first key is used again: k1, k2 and k3 are now the oldest
      limiter.hit('k20', 2, HOUR, 100);
      expect(limiter.hit('k0', 2, HOUR, 101).allowed).toBe(false);
      for (const key of ['k4', 'k20']) {
        limiter.hit(key, 2, HOUR, 102);
        expect(limiter.hit(key, 2, HOUR, 103).allowed).toBe(false);
      }
      expect(limiter.hit('k1', 1, HOUR, 104).allowed).toBe(true); // forgotten
    });
  });
});
