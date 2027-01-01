import { Logger } from '@nestjs/common';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AppError, WrongPasswordError } from '../../common/errors.js';
import { PasswordTries } from './password-tries.js';

const DAY = 86_400_000;
let now = 1_000_000;
let tries: PasswordTries;
const warn = vi.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
beforeEach(() => {
  now = 1_000_000;
  tries = new PasswordTries(() => now);
  warn.mockClear();
});
afterEach(() => {
  delete process.env.THROTTLE_DISABLED;
});

const right = () => Promise.resolve('session');
const wrong = () => Promise.reject(new WrongPasswordError());
const attempt = (ip: string, signIn: () => Promise<string> = wrong, account = 'boss@shop.com') =>
  tries.run(account, ip, signIn).catch((e: AppError) => e.status);
const guess = async (count: number, account?: string) => {
  for (let i = 0; i < count; i++) expect(await attempt(`10.0.0.${i}`, wrong, account)).toBe(401);
};

describe('PasswordTries', () => {
  it('stops after ten wrong passwords from any number of addresses, without asking again', async () => {
    await guess(10);
    const signIn = vi.fn(right);
    await expect(tries.run('Boss@Shop.com', '10.9.9.9', signIn)).rejects.toMatchObject({
      status: 429,
      code: 'TOO_MANY_TRIES',
      message: expect.stringContaining('Forgot password'),
      extra: { retryAfterSeconds: 60 },
    });
    expect(signIn).not.toHaveBeenCalled();
    expect(await attempt('10.9.9.9', right, 'other@shop.com')).toBe('session');
    now += 60_000;
    expect(await attempt('10.9.9.9', right)).toBe('session');
  });

  it('lets an address that signed in before through, with ten tries of its own', async () => {
    expect(await attempt('192.0.2.1', right)).toBe('session');
    await guess(10);
    for (let i = 0; i < 9; i++) expect(await attempt('192.0.2.1')).toBe(401);
    expect(await attempt('192.0.2.1', right)).toBe('session'); // clears its count
    for (let i = 0; i < 10; i++) expect(await attempt('192.0.2.1')).toBe(401);
    expect(await attempt('192.0.2.1', right)).toBe(429);
    // known for this account only
    await guess(10, 'other@shop.com');
    expect(await attempt('192.0.2.1', right, 'other@shop.com')).toBe(429);
  });

  it('forgets an address 30 days after its last sign-in', async () => {
    await attempt('192.0.2.1', right);
    now += 30 * DAY;
    await guess(10);
    expect(await attempt('192.0.2.1', right)).toBe(429);
  });

  it('takes an address that set a new password as the account’s own', async () => {
    await guess(10);
    expect(await attempt('192.0.2.1', right)).toBe(429);
    tries.remember('boss@shop.com', '192.0.2.1');
    expect(await attempt('192.0.2.1', right)).toBe('session');
  });

  it('takes an address with a session as the account’s own, without clearing its count', async () => {
    await guess(10);
    tries.recognise('Boss@Shop.com', '192.0.2.1');
    for (let i = 0; i < 9; i++) expect(await attempt('192.0.2.1')).toBe(401);
    tries.recognise('boss@shop.com', '192.0.2.1');
    expect(await attempt('192.0.2.1')).toBe(401);
    tries.recognise('boss@shop.com', '192.0.2.1');
    expect(await attempt('192.0.2.1', right)).toBe(429);
  });

  it('says how long the wait really is', async () => {
    await guess(10);
    await expect(tries.run('boss@shop.com', '10.0.0.1', right)).rejects.toThrow(
      'Wait 1 minute and',
    );
    now += 60_000;
    expect(await attempt('10.0.0.1')).toBe(401);
    await expect(tries.run('boss@shop.com', '10.0.0.1', right)).rejects.toThrow(
      'Wait 2 minutes and',
    );
  });

  it('never counts an outage, a provider limit or a refused account', async () => {
    for (const status of [429, 500, 502, 403])
      for (let i = 0; i < 12; i++)
        expect(await attempt('10.0.0.1', () => Promise.reject(new AppError('no', status)))).toBe(
          status,
        );
    expect(await attempt('10.0.0.1', () => Promise.reject(new Error('fetch failed')))).toBe(
      undefined,
    );
    expect(await attempt('10.0.0.1', right)).toBe('session');
  });

  it('logs once, with no email or address', async () => {
    await guess(10);
    for (let i = 0; i < 5; i++) await attempt('10.0.0.1');
    now += 60_000;
    await attempt('10.0.0.1');
    expect(warn).toHaveBeenCalledTimes(1);
    expect(String(warn.mock.calls[0][0])).not.toMatch(/@|\d+\.\d+/);
  });

  it('does nothing with THROTTLE_DISABLED', async () => {
    process.env.THROTTLE_DISABLED = 'true';
    for (let i = 0; i < 30; i++) expect(await attempt('10.0.0.1')).toBe(401);
  });
});
