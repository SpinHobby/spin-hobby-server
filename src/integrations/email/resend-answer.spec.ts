import { describe, expect, it } from 'vitest';
import { describeAnswer, refusalOf } from './resend-answer.js';

describe('what a refusal from Resend means for a waiting email', () => {
  it.each([
    [{ status: 429, name: 'daily_quota_exceeded' }, 'wait'],
    [{ status: 401, name: 'missing_api_key' }, 'account'],
    [{ status: 403, name: 'invalid_api_key', message: 'API key is invalid' }, 'account'],
    [
      { status: 403, name: 'validation_error', message: 'The x.com domain is not verified.' },
      'account',
    ],
    [{ status: 422, name: 'invalid_from_address', message: 'Invalid `from` field.' }, 'account'],
    [{ status: 422, name: 'validation_error', message: 'Invalid `to` field.' }, 'email'],
    [{ status: 400, name: 'validation_error' }, 'email'],
    [{ status: 422 }, 'email'],
    [{ status: 409, name: 'concurrent_idempotent_requests' }, 'later'],
    [{ status: 500 }, 'later'],
    [{ status: 0, message: 'socket hang up' }, 'later'],
  ])('%j: %s', (answer, expected) => {
    expect(refusalOf(answer)).toBe(expected);
  });

  it('is written down in words', () => {
    expect(describeAnswer({ status: 422, name: 'validation_error', message: 'Invalid.' })).toBe(
      'Resend 422 validation_error: Invalid.',
    );
    expect(describeAnswer({ status: 500 })).toBe('Resend 500');
  });
});
