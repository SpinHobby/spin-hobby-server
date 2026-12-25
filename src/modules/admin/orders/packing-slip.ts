import { escapeHtml as escape } from '../../../common/html.js';
import { formatShopTime } from '../../../common/shop-time.js';
import type { AddressJson, OrderItemRow, OrderRow } from '../../../database/rows.js';
import { isPickup, type OrderDeliveryColumns } from '../../orders/delivery.js';
import type { OrderStage } from './order-stage.js';

/** The parts of an order the slip prints (an order row with its `order_items` attached). */
export type PackingSlipOrder = Pick<OrderRow, 'id'> &
  Partial<
    Pick<
      OrderRow,
      | 'created_at'
      | 'status'
      | 'shipping_method'
      | 'shipping_carrier'
      | 'shipping_service'
      | 'billing_address'
    >
  > &
  OrderDeliveryColumns & {
    shipping_address?: AddressJson | null;
    order_items?: Pick<OrderItemRow, 'name' | 'quantity'>[] | null;
    /** The order's stage and its label (order-stage.ts), as the Orders screen shows it. */
    stage?: OrderStage;
    stage_label?: string;
    /** A refund of the whole order is on its way (order-stage.ts). */
    refunding?: boolean;
    /** Refunded so far (REFUND_TOTALS_AS_JSON): a checkout let go before payment was never charged, so nothing was refunded. */
    refunded_cents?: number | string | null;
  };

/** Stages where nothing should go in a box: the slip says so at the top. */
const NOT_TO_PACK: Partial<Record<OrderStage, string>> = {
  cancelled: 'Cancelled and refunded: do not pack or hand over.',
  refunded: 'Refunded: do not pack or hand over.',
  pending: 'Not paid: do not pack yet.',
};

/** A checkout cancelled before it was paid (status 'cancelled', nothing refunded): no money was taken, so none went back. */
const NOT_PAID_CANCELLED = 'Cancelled before payment: do not pack.';
const unpaidCancel = (order: PackingSlipOrder) =>
  order.status === 'cancelled' && !(Number(order.refunded_cents ?? 0) > 0);

/** Its money is on its way back (order-stage.ts, refundingRest). */
const REFUNDING = 'Refund in progress: do not pack or hand over.';

/** The countries the shop ships to, by name: a US parcel's slip says so in full. */
const COUNTRY_NAMES: Record<string, string> = { CA: 'Canada', US: 'United States' };

/** "Dec 18, 2026": the day the order was placed on the shop's clock (shop-time.ts), as the admin's order list shows it. */
const orderDate = (at: Date) =>
  formatShopTime(at, { year: 'numeric', month: 'short', day: 'numeric' });

/** "Canada Post Expedited Parcel", else the method the buyer chose. */
const shippingLabel = (order: PackingSlipOrder) =>
  order.shipping_carrier
    ? `${order.shipping_carrier} ${order.shipping_service ?? ''}`.trim()
    : order.shipping_method === 'express'
      ? 'Express'
      : 'Standard';

/** Lines joined with <br>, each escaped, empty ones left out. */
const lines = (...parts: unknown[]) =>
  parts
    .filter((p) => (typeof p === 'string' && p.trim()) || typeof p === 'number')
    .map((p) => escape(p as string | number))
    .join('<br>');

/** One order's slip, without the page around it. */
function slipSection(order: PackingSlipOrder) {
  const s: AddressJson = order.shipping_address ?? {};
  const billing: AddressJson = order.billing_address ?? {};
  const items = (order.order_items ?? [])
    .map((i) => `<tr><td>${escape(i.name)}</td><td>${i.quantity}</td></tr>`)
    .join('');
  const name = `${escape(s.firstName ?? s.name?.first)} ${escape(s.lastName ?? s.name?.last)}`;
  // the carrier may need to call the buyer; a pickup is collected by them
  const phone = s.phone ?? billing.phone;
  const country = typeof s.country === 'string' ? (COUNTRY_NAMES[s.country] ?? s.country) : '';
  const who = isPickup(order)
    ? `<p><strong>Pickup in Calgary</strong> (the buyer collects it)<br>${name}${phone ? `<br>${escape(phone)}` : ''}</p>`
    : `<p><strong>Ship to</strong><br>${name}<br>${lines(
        s.address1 ?? s.address?.primary,
        s.address2 ?? s.address?.secondary,
        `${s.city ?? ''}, ${s.province ?? ''} ${s.postalCode ?? ''}`.trim(),
        country,
        phone,
      )}</p>`;
  const facts = [
    order.created_at ? `Ordered ${escape(orderDate(new Date(order.created_at)))}` : '',
    isPickup(order) ? '' : `Shipping: ${escape(shippingLabel(order))}`,
    order.stage_label ? `Status: ${escape(order.stage_label)}` : '',
  ]
    .filter(Boolean)
    .join(' · ');
  const stop = unpaidCancel(order)
    ? NOT_PAID_CANCELLED
    : order.refunding
      ? REFUNDING
      : order.stage && NOT_TO_PACK[order.stage];
  const warning = stop ? `<p class="stop"><strong>${escape(stop)}</strong></p>` : '';
  const gift = order.gift_hide_prices
    ? `<p class="gift"><strong>Gift order:</strong> leave the receipt and anything priced out of the box.</p>`
    : '';
  const note = order.gift_message
    ? `<div class="note"><strong>Gift note</strong><p>${escape(order.gift_message).replace(/\n/g, '<br>')}</p></div>`
    : '';
  return `<section class="slip"><h1>Spin Hobby · Packing slip #${order.id}</h1>${facts ? `<p class="facts">${facts}</p>` : ''}${warning}${gift}${who}<table><thead><tr><th>Item</th><th>Qty</th></tr></thead><tbody>${items}</tbody></table>${note}<p class="thanks">Thank you for shopping at Spin Hobby!</p></section>`;
}

/**
 * Printable packing slips, one per sheet, in the order given (with `order_items` attached): who to ship to (with the country and a
 * phone number for the carrier), or who collects it in Calgary; the order date (Calgary) and the shipping chosen; and what goes in the
 * box. It never prints prices; a gift order (the buyer ticked "this is a gift") says so at the top, so nothing priced (the receipt)
 * goes in the box, and prints the buyer's gift note, escaped.
 */
export function packingSlipsHtml(orders: PackingSlipOrder[]) {
  const title =
    orders.length === 1 ? `Packing slip #${orders[0].id}` : `Packing slips (${orders.length})`;
  return `<!doctype html><html><head><meta charset="utf-8"><title>${title}</title><style>@page{margin:16mm}body{font:14px system-ui;margin:32px;color:#171a2b}.slip{break-after:page}.slip:last-child{break-after:auto}@media screen{.slip+.slip{margin-top:40px;padding-top:32px;border-top:2px dashed #999}}@media print{body{margin:0}}h1{margin:0 0 8px}.facts{margin:0 0 20px;color:#555}table{width:100%;border-collapse:collapse}td,th{padding:8px;border-bottom:1px solid #ddd;text-align:left}.gift,.stop{padding:8px 12px;border:2px solid #171a2b;border-radius:8px}.note{margin:24px 0 0;padding:12px 16px;border:1px dashed #999;border-radius:8px}.note p{margin:6px 0 0}.thanks{margin:24px 0 0}</style></head><body>${orders.map(slipSection).join('')}</body></html>`;
}

/** One order's printable packing slip. */
export const packingSlipHtml = (order: PackingSlipOrder) => packingSlipsHtml([order]);
