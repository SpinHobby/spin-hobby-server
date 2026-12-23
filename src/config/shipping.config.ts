import { env } from './env.js';

/** EasyPost API key (test keys start with EZTK, live with EZAK): live courier rates at checkout. Without it, flat shipping prices. */
export const easypostApiKey = () => env('EASYPOST_API_KEY');

/**
 * Buying shipping labels from Admin > Orders. SHIPPING_LABELS=on turns it on; anything else, or nothing, leaves it off: each label
 * spends the shop's money at EasyPost, so the live site only starts once the owner sets it on Render's environment page.
 */
export const shippingLabelsEnabled = () => env('SHIPPING_LABELS')?.trim().toLowerCase() === 'on';

/**
 * The part of the return address printed on labels that Admin > Settings does not hold (it has the ship-from city, province and postal
 * code): who sends the parcel, the street and a phone number couriers can call.
 */
export const shipFrom = () => ({
  name: env('SHIP_FROM_NAME') ?? 'Spin Hobby',
  street: env('SHIP_FROM_STREET'),
  phone: env('SHIP_FROM_PHONE'),
});
