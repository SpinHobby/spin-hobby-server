import { Logger } from '@nestjs/common';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { LOOKUP_CEILING, REMEMBER_AFTER, UnknownCodes } from './unknown-codes.js';

let now = 1_000_000;
let codes: UnknownCodes;
let looked: string[];
const warn = vi.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
beforeEach(() => {
  now = 1_000_000;
  codes = new UnknownCodes(() => now);
  looked = [];
  warn.mockClear();
});
afterEach(() => {
  delete process.env.THROTTLE_DISABLED;
});

const ask = (code: string, ip = '10.0.0.1') =>
  codes.find(ip, code, () => {
    looked.push(code);
    return Promise.resolve(code.startsWith('REAL') ? code : null);
  });
const askMany = async (count: number, from = 0) => {
  for (let i = from; i < from + count; i++) expect(await ask(`NO${i}`)).toBeNull();
};

describe('UnknownCodes', () => {
  it('counts the same unknown code once, however often the cart sends it', async () => {
    for (let i = 0; i < 100; i++) expect(await ask('NOPE')).toBeNull();
    expect(looked).toHaveLength(100);
    await askMany(REMEMBER_AFTER - 2);
    expect(warn).not.toHaveBeenCalled();
  });

  it('after 15 unknown codes answers those again without a look-up, and still finds a new real one', async () => {
    await askMany(REMEMBER_AFTER);
    expect(warn).toHaveBeenCalledTimes(1);
    expect(String(warn.mock.calls[0][0])).not.toMatch(/NO\d|10\.0/);
    looked = [];
    expect(await ask('NO3')).toBeNull();
    expect(looked).toEqual([]);
    expect(await ask('REAL1')).toBe('REAL1');
    expect(await ask('REAL1')).toBe('REAL1');
  });

  it('stops looking up at 40 unknown codes in an hour, except codes the address had right', async () => {
    await ask('REAL1');
    await askMany(LOOKUP_CEILING + 20);
    expect(looked).toHaveLength(1 + LOOKUP_CEILING);
    expect(await ask('REAL2')).toBeNull();
    expect(await ask('REAL1')).toBe('REAL1');
    expect(await ask('REAL2', '10.0.0.2')).toBe('REAL2');
    now += 60 * 60_000;
    expect(await ask('REAL2')).toBe('REAL2');
  });

  it('holds the ceiling for codes sent at once, and never refuses a real one sent twice at once', async () => {
    await Promise.all(Array.from({ length: 200 }, (_, i) => ask(`NO${i}`)));
    expect(looked).toHaveLength(LOOKUP_CEILING);
    codes.reset();
    await askMany(REMEMBER_AFTER);
    expect(await Promise.all([ask('REAL1'), ask('REAL1')])).toEqual(['REAL1', 'REAL1']);
  });

  it('does not count a look-up that failed', async () => {
    for (let i = 0; i < 60; i++)
      await expect(
        codes.find('10.0.0.1', `X${i}`, () => Promise.reject(new Error('db'))),
      ).rejects.toThrow('db');
    expect(await ask('REAL1')).toBe('REAL1');
  });

  it('does nothing with THROTTLE_DISABLED', async () => {
    process.env.THROTTLE_DISABLED = 'true';
    await askMany(60);
    expect(looked).toHaveLength(60);
  });
});
