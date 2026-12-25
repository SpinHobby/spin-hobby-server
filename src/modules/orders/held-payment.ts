/*
 * Money the provider holds for a cancelled order that the shop never records by itself: a payment of another amount, or one already
 * refunded there in part (PaymentRecoveryService). Nobody is waiting for that order any more, so the owner and staff are told: one
 * "Payment to settle" email (a `payment_held_alert` event, OrderAlertsService), and it counts on the stuck-payment alert (GET
 * /health) while the payment check keeps asking, until the provider says the rest was returned, for a month at most.
 */

/** The order (`o`) is cancelled and the provider's last real answer (`payment_held_since`) was that it still holds such money. */
export const HELD_FOR_CANCELLED = `(o.status = 'cancelled' and o.provider_payment_id is null
   and coalesce((o.provider_metadata ->> 'payment_held_since')::timestamptz > now() - interval '31 days', false))`;

/**
 * The provider holds such money for order $1: if it is cancelled, that is noted once, with the alert to send, and it no longer counts as
 * checked with nothing taken. A pending order is not touched: it has its own alert (unsure-charge.ts).
 */
export const NOTE_HELD = `with held as (
    update public.orders
       set provider_metadata = (provider_metadata - 'payment_checked_at') || jsonb_build_object('payment_held_since', now())
     where id = $1 and status = 'cancelled' and provider_payment_id is null
       and provider_metadata ->> 'payment_held_since' is null
    returning id)
  insert into public.order_events (order_id, event_type, data)
  select id, 'payment_held_alert', '{"delivered": false}'::jsonb from held`;
