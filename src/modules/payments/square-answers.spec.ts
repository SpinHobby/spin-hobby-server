import { describe, expect, it } from 'vitest';
import { SquareRequestError } from '../../integrations/square/square-http.client.js';
import { ProviderTimeoutError } from '../../integrations/provider-fetch.js';
import { squareRefusalIsFinal, squareRefusedForCertain } from './square-answers.js';

const answered = (status: number, code?: string) =>
  new SquareRequestError('Refused.', status, 'INVALID_REQUEST_ERROR', code);

describe('squareRefusedForCertain', () => {
  it('is true for a 4xx whose meaning is final', () => {
    for (const status of [400, 401, 403, 404, 422])
      expect(squareRefusedForCertain(answered(status, 'INVALID_VALUE'))).toBe(true);
  });

  it('is false for answers that do not prove no payment was made', () => {
    for (const status of [408, 409, 425, 429, 500, 502, 503, 504])
      expect(squareRefusedForCertain(answered(status))).toBe(false);
    expect(squareRefusedForCertain(answered(400, 'IDEMPOTENCY_KEY_REUSED'))).toBe(false);
  });

  it('reads every error code of the answer: an unsettled one anywhere makes it unsure', () => {
    const both = new SquareRequestError('Refused.', 400, 'INVALID_REQUEST_ERROR', 'INVALID_VALUE', [
      'INVALID_VALUE',
      'IDEMPOTENCY_KEY_REUSED',
    ]);
    expect(squareRefusedForCertain(both)).toBe(false);
    const final = new SquareRequestError(
      'Refused.',
      400,
      'INVALID_REQUEST_ERROR',
      'INVALID_VALUE',
      ['INVALID_VALUE', 'MISSING_REQUIRED_PARAMETER'],
    );
    expect(squareRefusedForCertain(final)).toBe(true);
  });

  it('is false for a 4xx that is not a Square error body (a proxy page, an empty body)', () => {
    for (const status of [400, 403, 404])
      expect(
        squareRefusedForCertain(
          new SquareRequestError('Refused.', status, undefined, undefined, []),
        ),
      ).toBe(false);
  });

  it('is false for anything that is not an answer from Square', () => {
    expect(squareRefusedForCertain(new ProviderTimeoutError('Square'))).toBe(false);
    expect(squareRefusedForCertain(new Error('socket hang up'))).toBe(false);
  });
});

describe('squareRefusalIsFinal', () => {
  /** A 400 whose error list has these [category, code] pairs. */
  const listing = (...errors: [string | undefined, string][]) =>
    new SquareRequestError(
      'Refused.',
      400,
      errors[0]?.[0],
      errors[0]?.[1],
      errors.map(([, code]) => code),
      errors.map(([category]) => category),
    );

  it.each(['INVALID_REQUEST_ERROR', 'AUTHENTICATION_ERROR'])('is true for %s', (category) => {
    expect(squareRefusalIsFinal(listing([category, 'SOME_CODE']))).toBe(true);
  });

  it.each([
    'API_ERROR',
    'RATE_LIMIT_ERROR',
    'PAYMENT_METHOD_ERROR',
    'REFUND_ERROR',
    'A_NEW_CATEGORY',
    undefined,
  ])('is false for %s, though squareRefusedForCertain still says yes', (category) => {
    const error = listing([category, 'SOME_CODE']);
    expect(squareRefusalIsFinal(error)).toBe(false);
    expect(squareRefusedForCertain(error)).toBe(true);
  });

  it('needs every error of the answer to be final, in whatever order they come', () => {
    const invalid: [string, string] = ['INVALID_REQUEST_ERROR', 'INVALID_VALUE'];
    const both = listing(invalid, ['AUTHENTICATION_ERROR', 'UNAUTHORIZED']);
    expect(squareRefusalIsFinal(both)).toBe(true);
    for (const category of ['API_ERROR', 'RATE_LIMIT_ERROR', 'A_NEW_CATEGORY', undefined]) {
      expect(squareRefusalIsFinal(listing(invalid, [category, 'SOME_CODE']))).toBe(false);
      expect(squareRefusalIsFinal(listing([category, 'SOME_CODE'], invalid))).toBe(false);
    }
  });

  it.each([
    'TEMPORARY_ERROR',
    'BAD_GATEWAY',
    'GATEWAY_TIMEOUT',
    'REQUEST_TIMEOUT',
    'CONFLICT',
    'RATE_LIMITED',
    'INTERNAL_SERVER_ERROR',
    'SERVICE_UNAVAILABLE',
    'IDEMPOTENCY_KEY_REUSED',
  ])('is false for the code %s, even in a final category', (code) => {
    expect(squareRefusalIsFinal(listing(['INVALID_REQUEST_ERROR', code]))).toBe(false);
  });

  it('is false with no error list, for an unsettled status, and for anything that is not an answer from Square', () => {
    expect(squareRefusalIsFinal(listing())).toBe(false);
    for (const status of [408, 409, 425, 429, 500, 502, 503, 504])
      expect(squareRefusalIsFinal(answered(status, 'INVALID_VALUE'))).toBe(false);
    expect(squareRefusalIsFinal(new ProviderTimeoutError('Square'))).toBe(false);
    expect(squareRefusalIsFinal(new Error('socket hang up'))).toBe(false);
  });
});
