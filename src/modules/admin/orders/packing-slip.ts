import { escapeHtml as escape } from '../../../common/html.js';
import type { AddressJson, OrderItemRow, OrderRow } from '../../../database/rows.js';
import { isPickup, type OrderDeliveryColumns } from '../../orders/delivery.js';

/** The parts of an order the slip prints (an order row with its `order_items` attached). */
export type PackingSlipOrder = Pick<OrderRow, 'id'> &
  OrderDeliveryColumns & {
    shipping_address?: AddressJson | null;
    order_items?: Pick<OrderItemRow, 'name' | 'quantity'>[] | null;
  };

/**
 * The printable packing slip for an order (with `order_items` attached): who to ship to, or who collects it in Calgary, and what goes
 * in the box. It never prints prices; a gift order (the buyer ticked "this is a gift") says so at the top, so nothing priced (the
 * receipt) goes in the box, and prints the buyer's gift note, escaped.
 */
export function packingSlipHtml(order: PackingSlipOrder) {
  const s: AddressJson = order.shipping_address ?? {};
  const items = (order.order_items ?? [])
    .map((i) => `<tr><td>${escape(i.name)}</td><td>${i.quantity}</td></tr>`)
    .join('');
  const name = `${escape(s.firstName ?? s.name?.first)} ${escape(s.lastName ?? s.name?.last)}`;
  const who = isPickup(order)
    ? `<p><strong>Pickup in Calgary</strong> (the buyer collects it)<br>${name}${s.phone ? `<br>${escape(s.phone)}` : ''}</p>`
    : `<p><strong>Ship to</strong><br>${name}<br>${escape(s.address1 ?? s.address?.primary)}<br>${escape(s.address2 ?? s.address?.secondary)}<br>${escape(s.city)}, ${escape(s.province)} ${escape(s.postalCode)}</p>`;
  const gift = order.gift_hide_prices
    ? `<p class="gift"><strong>Gift order:</strong> leave the receipt and anything priced out of the box.</p>`
    : '';
  const note = order.gift_message
    ? `<div class="note"><strong>Gift note</strong><p>${escape(order.gift_message).replace(/\n/g, '<br>')}</p></div>`
    : '';
  return `<!doctype html><html><head><meta charset="utf-8"><title>Packing slip #${order.id}</title><style>body{font:14px system-ui;margin:32px;color:#171a2b}h1{margin:0 0 24px}table{width:100%;border-collapse:collapse}td,th{padding:8px;border-bottom:1px solid #ddd;text-align:left}.gift{padding:8px 12px;border:2px solid #171a2b;border-radius:8px}.note{margin:24px 0 0;padding:12px 16px;border:1px dashed #999;border-radius:8px}.note p{margin:6px 0 0}</style></head><body><h1>Spin Hobby · Packing slip #${order.id}</h1>${gift}${who}<table><thead><tr><th>Item</th><th>Qty</th></tr></thead><tbody>${items}</tbody></table>${note}</body></html>`;
}
