import { AppError } from '../../common/errors.js';
import type { AddressJson } from '../../database/rows.js';

/*
 * How an order reaches the buyer, and the gift note that may go with it (migration 20261218120000_order_pickup_and_gift.sql).
 *
 * Local pickup ('pickup') is free, asks no shipping address and is taxed as a sale in Alberta, where the shop hands it over. It is
 * offered only while the server's switch is on and the owner's instructions are set (src/config/pickup.config.ts). Pre-orders are
 * never picked up: they ship on release, months away, and the shop would have to hold them and chase the buyer, so a cart with one
 * must be shipped (QuoteService refuses pickup for it).
 */

export type DeliveryMethod = 'ship' | 'pickup';

/** Where a pickup order changes hands: its tax is Alberta's, and reports by province count it there. */
export const PICKUP_PLACE = { city: 'Calgary', province: 'AB', country: 'CA' } as const;

export const PICKUP_OFF_MESSAGE =
  "Pickup in Calgary isn't offered right now. Please choose a shipping option.";
export const PICKUP_PREORDER_MESSAGE =
  'Pre-order items ship when they are released, so they cannot be picked up. Please choose a shipping option.';

/** The ship step refuses a pickup order: staff hand it over with the pickup steps instead. */
export const PICKUP_NOT_SHIPPED_MESSAGE =
  'This order is picked up in Calgary: use Ready for pickup, then Picked up.';

export const GIFT_MESSAGE_MAX = 200;

/** The delivery and gift columns of an order (not in rows.ts's OrderRow yet; `select *` returns them). */
export interface OrderDeliveryColumns {
  delivery_method?: DeliveryMethod | null;
  gift_message?: string | null;
  gift_hide_prices?: boolean | null;
}

export const isPickup = (order: OrderDeliveryColumns | null | undefined) =>
  order?.delivery_method === 'pickup';

/** `ship` (also when left out) or `pickup`. */
export function deliveryMethod(value: unknown): DeliveryMethod {
  if (value === undefined || value === null || value === '' || value === 'ship') return 'ship';
  if (value === 'pickup') return 'pickup';
  throw new AppError('Choose shipping or pickup.');
}

/**
 * The buyer's gift note as plain text: control characters other than line breaks removed, blank lines squeezed, trimmed; null when
 * empty. Longer than 200 characters is refused rather than cut, so the buyer sees what will be printed. Escaped wherever it is shown.
 */
export function giftMessage(value: unknown): string | null {
  if (value === undefined || value === null) return null;
  if (typeof value !== 'string') throw new AppError('The gift message must be text.');
  const text = value
    .replace(/\r\n?/g, '\n')
    // eslint-disable-next-line no-control-regex
    .replace(/[\u0000-\u0009\u000b-\u001f\u007f]/g, '')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
  if (text.length > GIFT_MESSAGE_MAX)
    throw new AppError(`Keep the gift message to ${GIFT_MESSAGE_MAX} characters.`);
  return text || null;
}

const text = (value: unknown, max: number) =>
  typeof value === 'string' && value.trim() ? value.trim().slice(0, max) : undefined;

/**
 * What a pickup order stores as its "shipping address": who collects it (name and phone, from the shipping details or else the
 * billing ones) and the place it changes hands. Never a street: a pickup order has nothing to ship, whatever the browser sent.
 */
export function pickupContact(shipping: unknown, billing: unknown): AddressJson {
  const s = (shipping && typeof shipping === 'object' ? shipping : {}) as Record<string, unknown>;
  const b = (billing && typeof billing === 'object' ? billing : {}) as Record<string, unknown>;
  const firstName = text(s.firstName, 80) ?? text(b.firstName, 80);
  const lastName = text(s.lastName, 80) ?? text(b.lastName, 80);
  const phone = text(s.phone, 40) ?? text(b.phone, 40);
  if (!firstName || !lastName)
    throw new AppError('Add the name of the person picking up the order.');
  if (!phone) throw new AppError('Add a phone number so we can reach you about your pickup.');
  return { firstName, lastName, phone, ...PICKUP_PLACE };
}
