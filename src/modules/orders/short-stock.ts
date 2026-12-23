import { CHARGE_UNSURE } from './unsure-charge.js';

/*
 * Hand-entered units a payment bought that the shop no longer had. The shop's own count is the only one for them, so recording a payment
 * takes its units off (OrdersService.recordPayment), never below zero: a payment that arrives after its units were sold again takes fewer
 * than it bought. The `check_stock` event written with the payment keeps what was left at that moment, which is what a refund may put
 * back (OrderRefundsService). Square-stocked units are checked against Square's count instead (OrderAlertsService.checkStock).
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

/** The units of order $1's lines (`it`, grouped by variation) that its payment really took off the stock. */
export const UNITS_TAKEN = `least(sum(it.quantity), ${LEFT_AT_PAYMENT('$1', 'it.square_variation_id')})::int`;
