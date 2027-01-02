import { STOCK_FLAGGED } from './paid-after-cancel.js';
import { CHARGE_UNSURE } from './unsure-charge.js';

/*
 * Hand-entered units a payment bought that the shop no longer had. The shop's own count is the only one for them, so recording a payment
 * takes its units off (OrdersService.recordPayment), never below zero: a payment that arrives after its units were sold again takes fewer
 * than it bought. The `check_stock` event written with the payment keeps what was left at that moment, which is what a refund may put
 * back (OrderRefundsService). A unit a refund frees goes first to a paid order that was short of it and has not shipped, before it goes on
 * sale (MOVE_TO_WAITING, a `stock_moved` event on both orders). Square-stocked units are checked against Square's count instead
 * (OrderAlertsService.checkStock).
 */

/** The `source` of the `check_stock` event written with a payment: an ordinary one, or one that arrived after its order was cancelled. */
export const SHORT_AT_PAYMENT = { ordinary: 'paid', late: 'paid_after_cancel' } as const;

/** Units of `variation` (SQL) that orders other than `order` hold while their own payment is unsure: it may still arrive for them. */
export const UNSURE_ELSEWHERE = (
  order: string,
  variation: string,
) => `(select coalesce(sum(u.quantity), 0)::int
     from public.order_items u
     join public.orders o on o.id = u.order_id
    where u.square_variation_id = ${variation} and not u.is_preorder and o.id <> ${order} and ${CHARGE_UNSURE})`;

/**
 * The hand-entered lines of order $1 that the shop cannot count on having (read before its payment takes them off): fewer are left than
 * it bought, once the units other unsure orders hold are set aside.
 */
export const SHORT_MANUAL_ITEMS = `select it.square_variation_id as variation_id, min(it.name) as name, sum(it.quantity)::int as quantity,
       s.quantity as in_stock
  from public.order_items it
  join public.catalog_products p on p.square_item_id = it.square_item_id and p.source = 'manual'
  join public.inventory_snapshots s on s.square_variation_id = it.square_variation_id and s.quantity is not null
 where it.order_id = $1 and not it.is_preorder
 group by it.square_variation_id, s.quantity
having s.quantity - ${UNSURE_ELSEWHERE('$1', 'it.square_variation_id')} < sum(it.quantity)`;

export interface ShortManualItem {
  variation_id: string;
  name: string;
  quantity: number;
  in_stock: number;
}

/** What was left of `variation` when `order`'s payment took its units off, when that was noted as short; null when nothing was. */
const LEFT_AT_PAYMENT = (order: string, variation: string) => `(select (i ->> 'in_stock')::int
     from public.order_events e
     cross join lateral jsonb_array_elements(e.data -> 'items') i
    where e.order_id = ${order} and e.event_type = 'check_stock'
      and e.data ->> 'source' in ('${SHORT_AT_PAYMENT.ordinary}', '${SHORT_AT_PAYMENT.late}')
      and i ->> 'variation_id' = ${variation}
    order by e.id limit 1)`;

/** Units of `variation` that restocks moved to `order` from others (or, below 0, from it to others). */
const MOVED = (
  order: string,
  variation: string,
) => `(select coalesce(sum((i ->> 'quantity')::int), 0)
     from public.order_events e
     cross join lateral jsonb_array_elements(e.data -> 'items') i
    where e.order_id = ${order} and e.event_type = 'stock_moved' and i ->> 'variation_id' = ${variation})`;

/**
 * Units of `variation` that shipping `order` took off the shop's own count: a pre-order's, which its payment does not take
 * (AdminOrdersService.ship notes them in its `shipped` event). Null for any other line, and for an order shipped before this was noted.
 */
const TAKEN_AT_SHIPPING = (order: string, variation: string) => `(select (i ->> 'quantity')::int
     from public.order_events e
     cross join lateral jsonb_array_elements(e.data -> 'own_preorders') i
    where e.order_id = ${order} and e.event_type = 'shipped' and i ->> 'variation_id' = ${variation}
    limit 1)`;

/** This line (`it`) took its units off the shop's own count: when it was paid, or for a pre-order when it shipped. */
export const TOOK_UNITS = `(not it.is_preorder or ${TAKEN_AT_SHIPPING('it.order_id', 'it.square_variation_id')} is not null)`;

/**
 * The units of the lines (`it`, grouped by variation) of `order` that it has: what its payment (or, for a pre-order, shipping it)
 * really took off the stock, and what restocks have moved to it or from it since. That is what refunding it frees.
 */
export const UNITS_OF = (order: string) =>
  `(least(sum(it.quantity), ${LEFT_AT_PAYMENT(order, 'it.square_variation_id')},
      ${TAKEN_AT_SHIPPING(order, 'it.square_variation_id')})
    + ${MOVED(order, 'it.square_variation_id')})::int`;

/** The orders that order $1's freed units went to (MOVE_TO_WAITING), with how many each got; none when all went on sale. */
export const MOVED_FROM = `select (e.data ->> 'to_order')::bigint as "orderId", -sum((i ->> 'quantity')::int)::int as quantity
  from public.order_events e
  cross join lateral jsonb_array_elements(e.data -> 'items') i
 where e.order_id = $1 and e.event_type = 'stock_moved' and e.data ->> 'to_order' is not null
 group by 1 order by 1`;

/**
 * Of a line's order (`o`) and its product's move to Square (`m`): its payment took the units off our own count, before the move. So did
 * shipping a pre-order that is noted to have taken its own: that is only noted while the product is still here.
 */
export const TAKEN_BEFORE_MOVE = `m.stock_tracked
      and coalesce((o.provider_metadata ->> 'payment_recorded_at')::timestamptz, o.paid_at, o.created_at) < m.moved_at`;

/** Locks the stock of order $1's lines, so two refunds that free the same unit take turns. */
export const LOCK_STOCK_OF = `select 1 from public.inventory_snapshots
  where square_variation_id in (select square_variation_id from public.order_items where order_id = $1)
  order by square_variation_id
    for update`;

/** The same for its products since moved to Square, whose own stock row is gone. Run after LOCK_STOCK_OF. */
export const LOCK_MOVED_OF = `select 1 from public.moved_products
  where old_item_id in (select square_item_id from public.order_items where order_id = $1)
  order by old_item_id
    for update`;

/**
 * Order $1 frees its hand-entered units (a refund that restocks): those that paid, unshipped orders ($2, AWAITING_DECISION) are still
 * short of move to them, the oldest order first, instead of going on sale, here or (for a product since moved there) in Square. Run
 * under LOCK_STOCK_OF and LOCK_MOVED_OF, before UNITS_OF is put back.
 */
export const MOVE_TO_WAITING = `with freed as (
    select it.square_variation_id as variation_id, ${UNITS_OF('$1')} as quantity
      from public.order_items it
      join public.orders o on o.id = it.order_id
      left join public.moved_products m on m.old_item_id = it.square_item_id and m.old_variation_id = it.square_variation_id
     where it.order_id = $1 and ${TOOK_UNITS}
       and case when m.old_item_id is null
                then exists (select 1 from public.catalog_products p
                               join public.inventory_snapshots s on s.square_variation_id = it.square_variation_id
                              where p.square_item_id = it.square_item_id and p.source = 'manual' and s.quantity is not null)
                else ${TAKEN_BEFORE_MOVE}
           end
     group by it.square_variation_id),
  waiting as (
    select o.id as order_id, it.square_variation_id as variation_id, sum(it.quantity) - ${UNITS_OF('o.id')} as short
      from public.orders o
      join public.order_items it on it.order_id = o.id
     where o.id <> $1 and it.square_variation_id in (select variation_id from freed) and not it.is_preorder
       and o.status::text = any($2::text[]) and o.shipped_at is null and ${STOCK_FLAGGED}
     group by o.id, it.square_variation_id),
  queue as (
    select w.order_id, w.variation_id, w.short, f.quantity as freed,
           sum(w.short) over (partition by w.variation_id order by w.order_id) - w.short as before
      from waiting w
      join freed f on f.variation_id = w.variation_id
     where w.short > 0),
  moved as (
    select order_id, variation_id, least(short, freed - before)::int as quantity from queue where freed > before)
  insert into public.order_events (order_id, event_type, data)
  select order_id, 'stock_moved', jsonb_build_object('from_order', $1::bigint,
           'items', jsonb_build_array(jsonb_build_object('variation_id', variation_id, 'quantity', quantity)))
    from moved
  union all
  select $1::bigint, 'stock_moved', jsonb_build_object('to_order', order_id,
           'items', jsonb_build_array(jsonb_build_object('variation_id', variation_id, 'quantity', -quantity)))
    from moved`;
