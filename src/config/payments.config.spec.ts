import { afterEach, describe, expect, it } from 'vitest';
import { squareListSettledMs } from './payments.config.js';

describe('squareListSettledMs', () => {
  afterEach(() => {
    delete process.env.PAYMENT_PROVIDER_TIMEOUT_SECONDS;
  });

  it('is a minute while the provider time limit plus its margin is shorter', () => {
    expect(squareListSettledMs()).toBe(60_000); // the default limit, 20 s
    process.env.PAYMENT_PROVIDER_TIMEOUT_SECONDS = '45';
    expect(squareListSettledMs()).toBe(60_000);
  });

  it('follows a raised time limit, with a 15 s margin, so a charge still running is never taken for none', () => {
    process.env.PAYMENT_PROVIDER_TIMEOUT_SECONDS = '90';
    expect(squareListSettledMs()).toBe(105_000);
    process.env.PAYMENT_PROVIDER_TIMEOUT_SECONDS = '50';
    expect(squareListSettledMs()).toBe(65_000);
  });
});
