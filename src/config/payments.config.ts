import { envNumber } from './env.js';

/**
 * How long (seconds) a payment call to Square or PayPal (charge, refund, lookup) may take before it is given up. A charge that runs out of time has an unknown outcome:
 * its order keeps its hold and the payment check (PaymentRecoveryService) asks the provider what happened. Fractions are allowed.
 */
export const paymentProviderTimeoutMs = () => {
  const seconds = envNumber('PAYMENT_PROVIDER_TIMEOUT_SECONDS', 20);
  return Number.isFinite(seconds) && seconds > 0 ? Math.round(seconds * 1000) : 20_000;
};

/** How much longer than the time limit above Square may take to list a charge it was still working on when we gave up. */
const SQUARE_LIST_MARGIN_MS = 15_000;

/**
 * How old an attempt to charge must be before Square's payment list saying "no payment for it" is trusted (PaymentsService.askProvider):
 * at least a minute, and always past the time limit above plus a margin, so a charge still running when the limit was raised is
 * never taken for one that never happened.
 */
export const squareListSettledMs = () =>
  Math.max(60_000, paymentProviderTimeoutMs() + SQUARE_LIST_MARGIN_MS);

/** How often (minutes) the payment check runs (0 = never). */
export const paymentRecoveryIntervalMinutes = () => {
  const minutes = envNumber('PAYMENT_RECOVERY_INTERVAL_MINUTES', 2);
  return Number.isFinite(minutes) && minutes > 0 ? minutes : 0;
};

/**
 * How often (minutes) the provider is asked again about refunds it accepted but had not finished (RefundCheckService). Off (0) unless
 * set: staff can then only ask by repeating the refund.
 */
export const refundCheckIntervalMinutes = () => {
  const minutes = envNumber('REFUND_CHECK_INTERVAL_MINUTES', 0);
  return Number.isFinite(minutes) && minutes > 0 ? minutes : 0;
};

/**
 * How long (minutes) after its charge was asked for an order with no answer is checked with the provider. Well past the time limit
 * above, so the charge's own request has always finished by then.
 */
export const paymentRecoveryAfterMinutes = () => {
  const minutes = envNumber('PAYMENT_RECOVERY_AFTER_MINUTES', 5);
  return Number.isFinite(minutes) && minutes >= 1 ? Math.floor(minutes) : 5;
};
