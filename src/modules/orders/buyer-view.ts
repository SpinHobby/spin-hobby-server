import type { OrderEventRow, OrderItemRow, OrderWithDetails } from '../../database/rows.js';
import { orderStage, stageFacts, type OrderStage } from '../admin/orders/order-stage.js';
import type { OrderDeliveryColumns } from './delivery.js';
import { awaitsDecision } from './paid-after-cancel.js';

/*
 * What a buyer may read of their own order: GET /orders and /orders/:id (signed in) and the guest lookup's summary all go through
 * here, so the views agree. Everything left out is the shop's own: the payment provider's ids and receipt, its internal metadata, the
 * review email's stop token, restock marks, who did each step and each step's internal data.
 */

/** An order with its history: what the buyer's stage, refunds and after-cancel fact are read from. */
export type OrderWithHistory = Omit<OrderWithDetails, 'order_items'>;

/**
 * An order (`o`) that got past checkout: paid at some time, or in a status only a paid order reaches. A checkout that was never paid
 * (still open, or let go when the buyer tried again) is not an order to its buyer.
 */
export const PAST_CHECKOUT = `(o.paid_at is not null or o.status not in ('pending', 'cancelled'))`;

/**
 * The steps of an order a buyer is told about. Everything else in its history is the shop's own (the stock check with its counts, a
 * discount code over its limit, a payment recovered, emails sent, restocks).
 */
export const BUYER_EVENT_TYPES: readonly string[] = [
  'created',
  'paid',
  'shipped',
  'pickup_ready',
  'picked_up',
  'refunded',
  'cancelled',
];

/**
 * Why an unpaid checkout was cancelled (OrdersService.cancelPending writes one of these instead of 'cancelled'). The reason is the
 * shop's: the buyer sees a plain 'cancelled' step.
 */
export const CHECKOUT_CANCEL_REASONS: readonly string[] = [
  'sold_out',
  'code_used_up',
  'payment_failed',
  'expired',
  'superseded',
];

/**
 * An order's history as its buyer may read it: only BUYER_EVENT_TYPES, a checkout's cancel reason shown as one 'cancelled' step,
 * no actor, and no data except a refund's amount. A checkout that was cancelled and then paid late (markPaid honours a payment
 * that still lands) shows no cancelled step, whether the cancel was a checkout reason or staff's plain 'cancelled': the order went
 * ahead. A cancel after the payment stays.
 */
export function buyerEvents(events: OrderEventRow[]): OrderEventRow[] {
  const paidAt = events
    .filter((e) => e.event_type === 'paid')
    .map((e) => Date.parse(e.created_at))
    .reduce((latest, t) => Math.max(latest, t), -Infinity);
  let cancelShown = false;
  const out: OrderEventRow[] = [];
  for (const e of events) {
    const reason = CHECKOUT_CANCEL_REASONS.includes(e.event_type);
    if (!reason && !BUYER_EVENT_TYPES.includes(e.event_type)) continue;
    const type = reason ? 'cancelled' : e.event_type;
    if (type === 'cancelled') {
      if (cancelShown || Date.parse(e.created_at) <= paidAt) continue;
      cancelShown = true;
    }
    out.push({
      id: e.id,
      order_id: e.order_id,
      actor_id: null,
      event_type: type,
      data:
        type === 'refunded'
          ? {
              amount_cents: Number((e.data as { amount_cents?: number } | null)?.amount_cents ?? 0),
            }
          : {},
      created_at: e.created_at,
    });
  }
  return out;
}

/**
 * The order columns a buyer gets back, as stored. An explicit list, so a column added later stays the shop's until someone adds it
 * here. Left out on purpose: user_id, provider, provider_payment_id, square_order_id, receipt_url, provider_metadata, updated_at,
 * review_request_at, review_token, restocked_at, shop_restocked_at.
 */
export const BUYER_ORDER_COLUMNS = [
  'id',
  'status',
  'currency',
  'subtotal_cents',
  'discount_code',
  'discount_cents',
  'shipping_cents',
  'tax_cents',
  'total_cents',
  'shipping_method',
  'shipping_carrier',
  'shipping_service',
  'shipping_days',
  'delivery_method',
  'gift_message',
  'gift_hide_prices',
  'carrier',
  'tracking_number',
  'shipped_at',
  'paid_at',
  'billing_email',
  'billing_address',
  'shipping_address',
  'created_at',
] as const;

/** The line-item columns a buyer gets back (all but the row's own created_at). */
export const BUYER_ITEM_COLUMNS = [
  'id',
  'order_id',
  'square_item_id',
  'square_variation_id',
  'name',
  'image_url',
  'unit_price_cents',
  'quantity',
  'is_preorder',
] as const satisfies readonly (keyof OrderItemRow)[];

function pick<T extends object>(row: T, columns: readonly string[]): Record<string, unknown> {
  const source = row as Record<string, unknown>;
  return Object.fromEntries(columns.map((c) => [c, source[c] ?? null]));
}

/** What the buyer has been refunded: the amounts of the order's 'refunded' steps. */
export const buyerRefundedCents = (events: OrderEventRow[]) =>
  events
    .filter((e) => e.event_type === 'refunded')
    .reduce(
      (sum, e) => sum + Number((e.data as { amount_cents?: number } | null)?.amount_cents ?? 0),
      0,
    );

/**
 * The order's stage by the same rule as the admin's (order-stage.ts), so the buyer's page and the shop agree: a pickup order ready
 * on the shelf is 'ready_for_pickup', a collected one 'picked_up', and an order the shop cancelled is 'cancelled' though its
 * status is 'refunded'. The buyer's page words each one for the buyer.
 */
export function buyerStage(order: OrderWithHistory): OrderStage {
  return orderStage(
    {
      ...(order as OrderWithHistory & OrderDeliveryColumns),
      refunded_cents: buyerRefundedCents(order.order_events),
    },
    stageFacts(order.order_events),
  ).stage;
}

/**
 * The payment arrived after the order had been cancelled and the shop is still checking its items (paid-after-cancel.ts): the buyer's
 * pages then promise neither packing nor a pickup, as the receipt email does. A pickup order marked ready has been checked, though
 * its status stays 'paid'. Only the fact goes out, never the event or its data.
 */
export const buyerAfterCancel = (order: OrderWithHistory) =>
  awaitsDecision(order) &&
  order.order_events.some((e) => e.event_type === 'paid_after_cancel') &&
  !order.order_events.some((e) => e.event_type === 'pickup_ready');

/** An order as its buyer reads it in their list (GET /orders): its columns and where it stands. */
export function buyerListOrder(order: OrderWithHistory) {
  return {
    ...pick(order, BUYER_ORDER_COLUMNS),
    stage: buyerStage(order),
    refunded_cents: buyerRefundedCents(order.order_events),
    after_cancel: buyerAfterCancel(order),
    // only on an order with a free-shipping code, whose discount_cents is 0
    ...(order.free_shipping_code ? { free_shipping_code: true as const } : {}),
  };
}

/** One order with its items and history as its buyer may read it (GET /orders/:id for a customer). */
export function buyerOrder(order: OrderWithDetails) {
  return {
    ...buyerListOrder(order),
    order_items: order.order_items.map((i) => pick(i, BUYER_ITEM_COLUMNS)),
    order_events: buyerEvents(order.order_events),
  };
}
