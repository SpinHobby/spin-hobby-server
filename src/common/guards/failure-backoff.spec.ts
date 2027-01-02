import { describe, expect, it } from 'vitest';
import { networkOf, secretKey } from './caller-key.js';
import { FailureBackoff, PASSWORD_RULE, type BackoffRule } from './failure-backoff.js';

const MINUTE = 60_000;
const T0 = 1_000_000;
const failTimes = (b: FailureBackoff, key: string, times: number, now = T0) => {
  for (let i = 0; i < times; i++) {
    expect(b.start(key, now).allowed).toBe(true);
    b.fail(key, now);
  }
};

describe('FailureBackoff', () => {
  it('lets ten failures through, then waits 1, 2, 5, 15 and again 15 minutes with one try after each', () => {
    const b = new FailureBackoff(PASSWORD_RULE);
    failTimes(b, 'a', 9);
    b.start('a', T0);
    expect(b.fail('a', T0)).toBe(true); // the first wait, reported once
    let now = T0;
    for (const minutes of [1, 2, 5, 15, 15]) {
      expect(b.start('a', now)).toEqual({ allowed: false, retryAfterSeconds: minutes * 60 });
      now += minutes * MINUTE;
      expect(b.start('a', now - 1).allowed).toBe(false);
      expect(b.start('a', now).allowed).toBe(true);
      expect(b.fail('a', now)).toBe(false);
    }
  });

  it('counts each key on its own, and only failures of the last 15 minutes', () => {
    const b = new FailureBackoff(PASSWORD_RULE);
    failTimes(b, 'a', 9);
    failTimes(b, 'b', 1);
    failTimes(b, 'a', 9, T0 + 15 * MINUTE);
    expect(b.start('a', T0 + 15 * MINUTE).allowed).toBe(true);
  });

  it('never lets tries sent at once pass the limit together', () => {
    const b = new FailureBackoff(PASSWORD_RULE);
    const allowed = Array.from({ length: 50 }, () => b.start('a', T0).allowed);
    expect(allowed.filter(Boolean)).toHaveLength(10);
    for (let i = 0; i < 10; i++) b.release('a');
    expect(b.start('a', T0).allowed).toBe(true);
  });

  it('forgets a success at once, and a quiet key after an hour', () => {
    const b = new FailureBackoff(PASSWORD_RULE);
    failTimes(b, 'a', 9);
    b.succeed('a');
    failTimes(b, 'a', 10);
    const quiet = T0 + MINUTE + 60 * MINUTE;
    failTimes(b, 'a', 10, quiet);
    expect(b.start('a', quiet)).toEqual({ allowed: false, retryAfterSeconds: 60 });
  });

  it('bounds its memory without ending a wait early', () => {
    const small: BackoffRule = { ...PASSWORD_RULE, limit: 2, maxKeys: 10 };
    const b = new FailureBackoff(small);
    failTimes(b, 'target', 2);
    for (let i = 0; i < 100; i++) failTimes(b, `other${i}`, 1);
    expect(b.size).toBeLessThanOrEqual(10);
    expect(b.start('target', T0).allowed).toBe(false);
    for (let i = 0; i < 100; i++) failTimes(b, `waiting${i}`, 2);
    expect(b.size).toBeLessThanOrEqual(10);
  });
});

describe('the keys', () => {
  it('hide what they are made of and keep its parts apart', () => {
    expect(secretKey('a', 'b')).toBe(secretKey('a', 'b'));
    expect(secretKey('a', 'b')).not.toBe(secretKey('ab'));
    expect(secretKey('fan@example.com')).not.toContain('fan');
  });

  it.each([
    ['203.0.113.7', '203.0.113.7'],
    ['::ffff:203.0.113.7', '203.0.113.7'],
    ['2001:db8:1:2:aaaa:bbbb:cccc:dddd', '2001:db8:1:2::/64'],
    ['2001:0db8:1:2::1', '2001:db8:1:2::/64'],
    ['2001:db8::1', '2001:db8:0:0::/64'],
    ['::1', '0:0:0:0::/64'],
    ['fe80::1%eth0', 'fe80:0:0:0::/64'],
    ['64:ff9b::192.0.2.1', '64:ff9b:0:0::/64'],
    ['', 'unknown'],
    [undefined, 'unknown'],
  ])('take %s as the network %s', (ip, network) => {
    expect(networkOf(ip)).toBe(network);
  });
});
