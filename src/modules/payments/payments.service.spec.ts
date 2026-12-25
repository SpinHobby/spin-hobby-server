import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { SquareRequestError } from '../../integrations/square/square-http.client.js';
import { ProviderTimeoutError } from '../../integrations/provider-fetch.js';
import { PaymentsService } from './payments.service.js';

const STARTED_AT = '2026-12-01T10:00:00+00:00';
const answered = (status: number, code = 'INVALID_VALUE') =>
  new SquareRequestError('Refused.', status, 'INVALID_REQUEST_ERROR', code);

/**
 * A checkout whose charge Square answers with `error`; `again`: an earlier attempt of it had no definite answer; `first`: there was no
 * earlier attempt.
 */
const setup = (
  error: Error,
  {
    again = false,
    first = !again,
    released = true,
  }: { again?: boolean; first?: boolean; released?: boolean } = {},
) => {
  const order = {
    id: 7,
    status: 'pending',
    provider: 'square',
    billing_email: 'fan@example.com',
    total_cents: 5000,
    square_order_id: 'SQ-ORDER-7',
    provider_metadata: {},
  };
  const orders = {
    assertCapturable: vi.fn(async () => undefined),
    beginCapture: vi.fn(async () => ({ startedAt: STARTED_AT, again, first })),
    noteAnsweredFailure: vi.fn(async () => undefined),
    releaseFailedCapture: vi.fn(async () => released),
  };
  const closer = { closeLater: vi.fn() };
  const service = new PaymentsService(
    { one: async (sql: string) => (sql.startsWith('select *') ? order : null) } as never,
    orders as never,
    {} as never,
    { request: vi.fn().mockRejectedValue(error) } as never,
    {} as never,
    {} as never,
    closer as never,
  );
  return { orders, closer, pay: () => service.captureSquare(7, 'fan@example.com', 'cnon:card') };
};

describe('a Square charge that is refused, though not as a declined card', () => {
  const saved = process.env.SQUARE_LOCATION_ID;
  beforeEach(() => {
    process.env.SQUARE_LOCATION_ID = 'LOC1';
  });
  afterEach(() => {
    if (saved === undefined) delete process.env.SQUARE_LOCATION_ID;
    else process.env.SQUARE_LOCATION_ID = saved;
  });

  it('lets go of exactly this attempt and says nothing was charged, when the refusal is certain', async () => {
    const { orders, closer, pay } = setup(answered(400));
    await expect(pay()).rejects.toMatchObject({
      status: 402,
      code: 'PAYMENT_DECLINED',
      message: expect.stringContaining('You have not been charged'),
    });
    expect(orders.releaseFailedCapture).toHaveBeenCalledExactlyOnceWith(
      7,
      { square_code: 'INVALID_VALUE' },
      { ifCaptureStartedAt: STARTED_AT },
    );
    expect(closer.closeLater).toHaveBeenCalledExactlyOnceWith(7);
  });

  it('keeps the order while an earlier attempt is unsure: only this one is noted as refused', async () => {
    const error = answered(400);
    const { orders, closer, pay } = setup(error, { again: true });
    await expect(pay()).rejects.toBe(error);
    expect(orders.noteAnsweredFailure).toHaveBeenCalledExactlyOnceWith(7, STARTED_AT);
    expect(orders.releaseFailedCapture).not.toHaveBeenCalled();
    expect(closer.closeLater).not.toHaveBeenCalled();
  });

  it('keeps the order after an earlier attempt that was answered but did not let it go', async () => {
    const error = answered(400);
    const { orders, closer, pay } = setup(error, { first: false });
    await expect(pay()).rejects.toBe(error);
    expect(orders.releaseFailedCapture).not.toHaveBeenCalled();
    expect(closer.closeLater).not.toHaveBeenCalled();
  });

  it('never says "not charged" when the order was not let go (a newer attempt started)', async () => {
    const error = answered(400);
    const { closer, pay } = setup(error, { released: false });
    await expect(pay()).rejects.toBe(error);
    expect(closer.closeLater).not.toHaveBeenCalled();
  });

  const notFinal: [string, SquareRequestError][] = [
    ['an API_ERROR', new SquareRequestError('Refused.', 400, 'API_ERROR', 'SOME_CODE')],
    ['no category', new SquareRequestError('Refused.', 400, undefined, 'SOME_CODE')],
    ['a temporary code', answered(400, 'TEMPORARY_ERROR')],
    [
      'an API_ERROR after a final error',
      new SquareRequestError(
        'Refused.',
        400,
        'INVALID_REQUEST_ERROR',
        'INVALID_VALUE',
        ['INVALID_VALUE', 'SOME_CODE'],
        ['INVALID_REQUEST_ERROR', 'API_ERROR'],
      ),
    ],
  ];
  it.each(notFinal)('leaves it to the payment check after a 400 with %s', async (_what, error) => {
    const { orders, closer, pay } = setup(error);
    await expect(pay()).rejects.toBe(error);
    expect(orders.noteAnsweredFailure).toHaveBeenCalledExactlyOnceWith(7, STARTED_AT);
    expect(orders.releaseFailedCapture).not.toHaveBeenCalled();
    expect(closer.closeLater).not.toHaveBeenCalled();
  });

  const unsure: [string, Error][] = [
    ...[408, 409, 425, 429, 500, 502, 503, 504].map((status): [string, Error] => [
      `a ${status}`,
      answered(status),
    ]),
    ['a key used for another request', answered(400, 'IDEMPOTENCY_KEY_REUSED')],
    [
      "a 400 that is not Square's own answer",
      new SquareRequestError('Refused.', 400, undefined, undefined, []),
    ],
    ['a lost connection', new TypeError('fetch failed')],
  ];
  it.each(unsure)('leaves the order as it is after %s', async (_what, error) => {
    const { orders, pay } = setup(error);
    await expect(pay()).rejects.toBe(error);
    expect(orders.noteAnsweredFailure).not.toHaveBeenCalled();
    expect(orders.releaseFailedCapture).not.toHaveBeenCalled();
  });

  it('leaves the order as it is after a timeout, and asks the buyer not to pay again yet', async () => {
    const { orders, pay } = setup(new ProviderTimeoutError('Square'));
    await expect(pay()).rejects.toMatchObject({ status: 504, code: 'PAYMENT_UNCONFIRMED' });
    expect(orders.noteAnsweredFailure).not.toHaveBeenCalled();
    expect(orders.releaseFailedCapture).not.toHaveBeenCalled();
  });
});
