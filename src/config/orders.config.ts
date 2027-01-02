import { env, envNumber } from './env.js';

/** How long an unpaid checkout keeps its items out of other shoppers' reach. */
export const orderHoldMinutes = () => {
  const minutes = envNumber('ORDER_HOLD_MINUTES', 30);
  return Number.isFinite(minutes) && minutes >= 1 ? Math.floor(minutes) : 30;
};

/**
 * HOLD_PAYPAL_UNITS=on: units of a Square-stocked product sold through PayPal stay out of other shoppers' reach until the order is
 * shipped (or 30 days after payment; longer beside a pre-order, orders/outside-square.ts). Square never hears of those sales, so
 * without it they can be bought again after Square's next stock update. Off by default: while it is on, staff must not lower Square's
 * count for such an order before it ships, or the unit is taken off twice.
 */
export const holdPaypalUnits = () => env('HOLD_PAYPAL_UNITS')?.trim().toLowerCase() === 'on';

/**
 * ITEM_HOLDS=on: when staff answer "Ask us to find one", they can keep one unit for one of the people who asked, for 1 to 7 days
 * (orders/item-holds.ts). Off by default. Turn it on only with the website's `foundItemHolds` feature, which opens the email's link.
 */
export const itemHoldsOn = () => env('ITEM_HOLDS')?.trim().toLowerCase() === 'on';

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
