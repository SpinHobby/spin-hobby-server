/*
 * A payment that arrived for an order that was already cancelled (OrdersService.recordPayment, `paid_after_cancel` event): by staff
 * while its payment was unanswered, by the hold before the unsure-charge rule, or otherwise. In between, its units and its code were
 * free for anyone, and its buyer may have paid again in another order, so a person must decide: ship it if the units are still
 * there, else refund it. The admin marks it (admin/orders/payment-facts.ts) and the owner and staff get one "Paid after it was
 * cancelled" email (OrderAlertsService) until it is refunded or shipped.
 */

/** The order statuses in which a payment after a cancel still waits for that decision (paid, not shipped, not refunded). */
export const AWAITING_DECISION = ['paid', 'fulfilled', 'preorder_reserved'];

/** Whether an order paid after a cancel still waits for that decision: neither shipped nor refunded. */
export const awaitsDecision = (order: { status: string; shipped_at?: string | null }) =>
  AWAITING_DECISION.includes(order.status) && !order.shipped_at;

/**
 * Other orders the same buyer (`o`'s email) paid for any of `o`'s items within a week of it, as a JSON array of order numbers: the
 * buyer may have paid twice.
 */
export const ALSO_PAID_IDS = `(select coalesce(jsonb_agg(o2.id order by o2.id), '[]'::jsonb)
   from public.orders o2
  where o2.id <> o.id and lower(o2.billing_email) = lower(o.billing_email)
    and o2.paid_at is not null and o2.status not in ('cancelled', 'refunded')
    and o2.created_at between o.created_at - interval '7 days' and o.created_at + interval '7 days'
    and exists (select 1 from public.order_items a
                  join public.order_items b on b.square_variation_id = a.square_variation_id
                 where a.order_id = o.id and b.order_id = o2.id))`;

/** The order (`o`) has a `check_stock` event: some of its units may already be gone. */
export const STOCK_FLAGGED = `exists (select 1 from public.order_events e where e.order_id = o.id and e.event_type = 'check_stock')`;
