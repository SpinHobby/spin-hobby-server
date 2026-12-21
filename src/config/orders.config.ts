import { envNumber } from './env.js';

/** How long an unpaid checkout keeps its items out of other shoppers' reach. */
export const orderHoldMinutes = () => {
  const minutes = envNumber('ORDER_HOLD_MINUTES', 30);
  return Number.isFinite(minutes) && minutes >= 1 ? Math.floor(minutes) : 30;
};

/** How often (minutes) unpaid orders past their hold are expired. */
export const orderExpiryIntervalMinutes = () => envNumber('ORDER_EXPIRY_INTERVAL_MINUTES', 10);

/**
 * How often (minutes) the shop looks for payments that need a person and emails the owner and staff about them: a charge with no
 * answer from the provider ("Payment unanswered", OrdersService.flagUnanswered), and any such email that reached nobody before (tried
 * again, never to anyone it already reached). Default 2. Its own timer, so it runs whatever ORDER_EXPIRY_INTERVAL_MINUTES says.
 * 0 switches it off: for tests only, never on the live site (nobody would be told of an unanswered payment).
 */
export const paymentAlertIntervalMinutes = () => {
  const minutes = envNumber('PAYMENT_ALERT_INTERVAL_MINUTES', 2);
  return Number.isFinite(minutes) && minutes >= 0 ? minutes : 2;
};
