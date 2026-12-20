import { describe, expect, it } from 'vitest';
import { SquareRequestError } from '../../integrations/square/square-http.client.js';
import { ProviderTimeoutError } from '../../integrations/provider-fetch.js';
import { squareRefusedForCertain } from './square-answers.js';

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
