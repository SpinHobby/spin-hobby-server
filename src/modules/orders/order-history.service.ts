import { Injectable } from '@nestjs/common';
import { AppError, notFound } from '../../common/errors.js';
import { Db } from '../../database/db.service.js';
import type { AppUser } from '../auth/auth.service.js';
import { atLeast } from '../auth/roles.js';
import { localPickupInstructions } from '../../config/pickup.config.js';
import { FREE_SHIPPING_CODE, withFreeShippingCode } from '../discounts/free-shipping-code.js';
import { isPickup, type OrderDeliveryColumns } from './delivery.js';
import { withoutHoldHash } from './own-hold.js';
import type { OrderWithDetails } from '../../database/rows.js';
import {
  buyerAfterCancel,
  buyerEvents,
  buyerListOrder,
  buyerOrder,
  buyerRefundedCents,
  buyerStage,
  PAST_CHECKOUT,
  type OrderWithHistory,
} from './buyer-view.js';

/** Looking up orders as the customer who placed them (or as staff). */

/**
 * SQL fragments that attach an order's line items and history as JSON arrays. Both expect the orders
 * table to be aliased `o`. Used here and by the admin orders screen (AdminOrdersService imports them).
 */
export const ITEMS_AS_JSON = `coalesce((select json_agg(i order by i.id) from public.order_items i where i.order_id = o.id), '[]') as order_items`;
export const EVENTS_AS_JSON = `coalesce((select json_agg(e order by e.created_at) from public.order_events e where e.order_id = o.id), '[]') as order_events`;

@Injectable()
export class OrderHistoryService {
  constructor(private readonly db: Db) {}

  /** All of a customer's orders past checkout, newest first, each with where it stands (buyer-view.ts). */
  async list(userId: string) {
    const orders = await this.db.many<OrderWithHistory>(
      `select o.*, ${FREE_SHIPPING_CODE}, ${EVENTS_AS_JSON}
         from public.orders o
        where o.user_id = $1 and ${PAST_CHECKOUT}
        order by o.created_at desc`,
      [userId],
    );
    return orders.map(buyerListOrder);
  }

  /**
   * Guest lookup: the order number and the email it was placed with (any capitals). Unpaid checkouts don't count. Returns only
   * what the customer needs to follow the order (no payment ids, no street address), and the same answer for a wrong number
   * as for a wrong email, so it says nothing about orders that aren't theirs.
   */
  async lookupAsGuest(orderId: number, email: string) {
    return this.summary(await this.findAsGuest(orderId, email, false));
  }

  /**
   * The checkout's confirmation page, right after paying: the guest lookup's summary plus the full shipping address and the delivery
   * chosen. Same rule as the lookup (the number and the email, paid orders only, rate-limited), and only within a day of the order
   * being placed, so the street address is never there to find later; Order status keeps working without it.
   *
   * A pickup order has no address to ship to and no courier: `shipTo` is null, `delivery.method` is 'pickup', and `pickup` names who
   * collects it with the owner's instructions (the receipt repeats them too, even if the switch went off since). Null when shipped.
   */
  async confirmationAsGuest(orderId: number, email: string) {
    const order = await this.findAsGuest(orderId, email, true);
    const ship = order.shipping_address ?? {};
    const part = (v: unknown) => (typeof v === 'string' && v.trim() ? v.trim() : null);
    if (isPickup(order as OrderDeliveryColumns))
      return {
        ...this.summary(order),
        shipTo: null,
        delivery: { method: 'pickup', carrier: null, service: null, days: null },
        pickup: {
          firstName: part(ship.firstName),
          lastName: part(ship.lastName),
          instructions: localPickupInstructions(),
        },
      };
    return {
      ...this.summary(order),
      shipTo: {
        firstName: part(ship.firstName ?? ship.name?.first),
        lastName: part(ship.lastName ?? ship.name?.last),
        address1: part(ship.address1 ?? ship.address?.primary),
        address2: part(ship.address2 ?? ship.address?.secondary),
        city: part(ship.city),
        province: part(ship.province),
        postalCode: part(ship.postalCode),
        country: part(ship.country),
      },
      delivery: {
        method: order.shipping_method,
        carrier: order.shipping_carrier ?? null,
        service: order.shipping_service ?? null,
        days: order.shipping_days == null ? null : Number(order.shipping_days),
      },
      pickup: null,
    };
  }

  /**
   * An order past checkout (PAST_CHECKOUT) by its number and email (any capitals). `recent` (the confirmation page) only one with a
   * payment time, placed within the last day.
   */
  private async findAsGuest(orderId: number, email: string, recent: boolean) {
    const order = await this.db.one<OrderWithDetails>(
      `select o.*, ${FREE_SHIPPING_CODE}, ${ITEMS_AS_JSON}, ${EVENTS_AS_JSON}
         from public.orders o
        where o.id = $1 and lower(o.billing_email) = $2 and ${PAST_CHECKOUT}
          and (not $3::boolean or (o.paid_at is not null and o.created_at > now() - interval '1 day'))`,
      [orderId, email.toLowerCase(), recent],
    );
    if (!order) throw new AppError("We couldn't find an order with that number and email.", 404);
    return order;
  }

  /** What a shopper needs to follow an order: no payment ids, no street address. */
  private summary(order: OrderWithDetails) {
    const ship = order.shipping_address ?? {};
    const refunded = buyerRefundedCents(order.order_events);
    return {
      id: order.id,
      status: order.status,
      // the order's stage by the admin's rule (buyer-view.ts): cancelled, ready for pickup, picked up...
      stage: buyerStage(order),
      // paid after it had been cancelled, and its items still being checked: the pages promise no packing or pickup yet
      afterCancel: buyerAfterCancel(order),
      createdAt: order.created_at,
      shippingMethod: order.shipping_method,
      // 'pickup' for an order collected in Calgary: the status page words it as a pickup (no tracking, no shipping)
      delivery: isPickup(order as OrderDeliveryColumns) ? 'pickup' : 'ship',
      subtotalCents: Number(order.subtotal_cents),
      discountCode: order.discount_code,
      discountCents: Number(order.discount_cents ?? 0),
      // the code gave free shipping, not money off (left out for every other order)
      ...(order.free_shipping_code ? { freeShippingCode: true as const } : {}),
      shippingCents: Number(order.shipping_cents),
      taxCents: Number(order.tax_cents),
      totalCents: Number(order.total_cents),
      refundedCents: refunded,
      carrier: order.carrier,
      trackingNumber: order.tracking_number,
      shippedAt: order.shipped_at,
      shipTo: {
        city: ship.city ?? null,
        province: ship.province ?? null,
        country: ship.country ?? null,
      },
      items: order.order_items.map((i) => ({
        name: i.name,
        imageUrl: i.image_url,
        quantity: Number(i.quantity),
        unitPriceCents: Number(i.unit_price_cents),
        isPreorder: i.is_preorder,
      })),
      // the same steps as a signed-in buyer reads (buyer-view.ts)
      events: buyerEvents(order.order_events).map((e) => ({
        type: e.event_type,
        at: e.created_at,
      })),
    };
  }

  /**
   * One order with its items and history. Customers only see their own, and only what buyer-view.ts lists (no payment ids, no
   * internal columns, only the steps meant for them); staff and owners see any, whole (but for the checkout proof's hash, own-hold.ts),
   * with its whole history.
   */
  async findFor(user: AppUser, orderId: number) {
    const order = await this.db.one<OrderWithDetails>(
      `select o.*, ${FREE_SHIPPING_CODE}, ${ITEMS_AS_JSON}, ${EVENTS_AS_JSON}
         from public.orders o
        where o.id = $1 and ($2::boolean or o.user_id = $3)`,
      [orderId, atLeast(user.role, 'staff'), user.id],
    );
    if (!order) throw notFound('Order');
    if (!atLeast(user.role, 'staff')) return buyerOrder(order);
    return withFreeShippingCode(withoutHoldHash(order));
  }
}
