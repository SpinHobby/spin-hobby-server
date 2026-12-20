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

  it('is false for anything that is not an answer from Square', () => {
    expect(squareRefusedForCertain(new ProviderTimeoutError('Square'))).toBe(false);
    expect(squareRefusedForCertain(new Error('socket hang up'))).toBe(false);
  });
});
