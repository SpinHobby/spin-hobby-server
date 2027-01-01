/*
 * Units sold on the website that Square's stock count never takes off. Only a payment through Square carries the order's lines into
 * Square's stock; one made another way (PayPal, a test payment) does not, so Square's count still includes those units whenever it
 * reaches us. The oversell alerts (OrderAlertsService) always allow for them, and quotes do when HOLD_PAYPAL_UNITS is on
 * (QuoteService.held): both read the rule from here, so they cannot disagree about which units those are.
 */

/**
 * Until when an unshipped order (`o`) with a pre-order in it holds its units. Like any other it counts for 30 days after its payment, but
 * it honestly waits for its pre-orders: 30 days after the end of the latest release month among them (product_metadata.release_month,
 * the only arrival date the shop stores, read as it is now, so a delayed release counts), and 180 days after payment for one with no
 * month.
 */
const PREORDER_HELD_UNTIL = `(select greatest(o.paid_at + interval '30 days',
           max(coalesce(date_trunc('month', pm.release_month::timestamp) + interval '1 month 30 days', o.paid_at + interval '180 days')))
      from public.order_items pre
      left join public.product_metadata pm on pm.square_item_id = pre.square_item_id
     where pre.order_id = o.id and pre.is_preorder)`;

/**
 * The order (`o`) is paid and not shipped, refunded or cancelled, its items were not recorded as back on sale (`restocked_at`), and it
 * was paid in the last 30 days: an older one was most likely sent without being marked shipped, and must not count for ever. An order
 * with a pre-order in it ('preorder_reserved') ships as a whole once that arrives, so it counts longer (PREORDER_HELD_UNTIL).
 *
 * A part refund does not say which units it was for, so the order keeps holding all of them: a unit held for nothing is better than one
 * sold twice.
 */
export const UNSHIPPED = `(o.restocked_at is null
  and ((o.status = 'paid' and o.paid_at > now() - interval '30 days')
       or (o.status = 'preorder_reserved' and ${PREORDER_HELD_UNTIL} > now())))`;

/**
 * This line (`oi`) of an unshipped order (`o`) holds units Square's count leaves out. Pre-order lines never do: they are not sold from
 * the stock; in-stock lines bought beside one do. Meant for Square-stocked products only: a hand-entered one has its sales taken off the
 * shop's own count when paid.
 */
export const OUTSIDE_SQUARE = `(o.square_order_id is null and not oi.is_preorder and ${UNSHIPPED})`;
