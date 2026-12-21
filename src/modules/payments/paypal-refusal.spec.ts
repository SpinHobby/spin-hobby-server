import { describe, expect, it } from 'vitest';
import { AppError } from '../../common/errors.js';
import { PayPalRequestError } from '../../integrations/paypal/paypal.client.js';
import { ProviderTimeoutError } from '../../integrations/provider-fetch.js';
import { paypalCaptureRefused, paypalResultRefused } from './paypal-refusal.js';

const refusal = (status: number, issue?: string) =>
  new PayPalRequestError('PayPal could not capture this payment.', status, issue);

describe('paypalCaptureRefused', () => {
  it('reads a declined funding source or a refused transaction as a refusal', () => {
    expect(paypalCaptureRefused(refusal(422, 'INSTRUMENT_DECLINED'))).toBe('INSTRUMENT_DECLINED');
    expect(paypalCaptureRefused(refusal(422, 'TRANSACTION_REFUSED'))).toBe('TRANSACTION_REFUSED');
  });

  it('never reads an unknown outcome as a refusal', () => {
    // money may have moved, or PayPal's answer says nothing certain
    expect(paypalCaptureRefused(refusal(422, 'ORDER_ALREADY_CAPTURED'))).toBeNull();
    expect(paypalCaptureRefused(refusal(500, 'INSTRUMENT_DECLINED'))).toBeNull();
    expect(paypalCaptureRefused(refusal(422))).toBeNull();
    expect(paypalCaptureRefused(new ProviderTimeoutError('PayPal'))).toBeNull();
    expect(paypalCaptureRefused(new TypeError('fetch failed'))).toBeNull();
    expect(paypalCaptureRefused(new AppError('PayPal authentication failed.', 502))).toBeNull();
  });
});

describe('paypalResultRefused', () => {
  const withCaptures = (...statuses: string[]) => ({
    status: 'COMPLETED',
    purchase_units: [
      { payments: { captures: statuses.map((s, i) => ({ id: `C${i}`, status: s })) } },
    ],
  });

  it('reads captures that were all declined or failed as a refusal', () => {
    expect(paypalResultRefused(withCaptures('DECLINED'))).toBe('capture_declined');
    expect(paypalResultRefused(withCaptures('FAILED', 'DECLINED'))).toBe('capture_failed');
  });

  it('reads an order PayPal never completed, with no capture, as a refusal', () => {
    expect(paypalResultRefused({ status: 'PAYER_ACTION_REQUIRED' })).toBe(
      'order_payer_action_required',
    );
  });

  it('leaves a completed or pending capture, or anything unexpected, alone', () => {
    expect(paypalResultRefused(withCaptures('COMPLETED'))).toBeNull();
    expect(paypalResultRefused(withCaptures('PENDING'))).toBeNull();
    expect(paypalResultRefused(withCaptures('DECLINED', 'COMPLETED'))).toBeNull();
    // the shape the e2e tests' PayPal stand-in uses: a capture id and no status
    expect(
      paypalResultRefused({
        status: 'COMPLETED',
        purchase_units: [{ payments: { captures: [{ id: 'C' }] } }],
      }),
    ).toBeNull();
    expect(paypalResultRefused({ status: 'SOMETHING_NEW' })).toBeNull();
    expect(paypalResultRefused({})).toBeNull();
  });
});
