/*
 * Units sold on the website that Square's stock count never takes off. Only a payment through Square carries the order's lines into
 * Square's stock; one made another way (PayPal, a test payment) does not, so Square's count still includes those units whenever it
 * reaches us. The oversell alerts (OrderAlertsService) always allow for them, and quotes do when HOLD_PAYPAL_UNITS is on
 * (QuoteService.held): both read the rule from here, so they cannot disagree about which units those are.
 */

/**
 * The order (`o`) is paid and not shipped, refunded or cancelled, and was paid in the last 30 days: an older one was most likely sent
 * without being marked shipped, and must not count for ever. An order with a pre-order in it is 'preorder_reserved', not 'paid', so
 * an in-stock unit bought together with a pre-order is not covered.
 */
export const UNSHIPPED = `(o.status = 'paid' and o.paid_at > now() - interval '30 days')`;

/**
 * This line (`oi`) of an unshipped order (`o`) holds units Square's count leaves out. Pre-order lines never do: they are not sold from
 * the stock. Meant for Square-stocked products only: a hand-entered one has its sales taken off the shop's own count when paid.
 */
export const OUTSIDE_SQUARE = `(o.square_order_id is null and not oi.is_preorder and ${UNSHIPPED})`;
