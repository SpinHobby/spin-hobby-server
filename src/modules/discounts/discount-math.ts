import { moneyText } from '../../common/money.js';

/** `percent` or `amount` off the goods, or `shipping`: the order's cheapest shipping option is free and nothing comes off the goods. */
export type DiscountKind = 'percent' | 'amount' | 'shipping';

/** The value stored with every `shipping` code, which has none of its own (the column asks for one above 0). */
export const SHIPPING_CODE_VALUE = 1;

/** A discount code as the pricing rules need it. */
export interface DiscountRule {
  code: string;
  kind: DiscountKind;
  /** Percent (1 to 100) or cents; means nothing for a `shipping` code (SHIPPING_CODE_VALUE). */
  value: number;
  min_subtotal_cents: number;
  starts_at: string | null;
  ends_at: string | null;
  max_uses: number | null;
  uses: number;
  /** Each customer may use it on one paid order only (DiscountsService.usedBy). */
  once_per_customer: boolean;
  active: boolean;
}

/** Codes are typed any way and stored upper-case, without spaces. */
export const normalizeCode = (raw: string) => raw.trim().toUpperCase().replace(/\s+/g, '');

/**
 * What a code takes off a cart with this goods subtotal (cents), or why it can't be used. Never more than the goods: shipping and
 * tax aren't discounted. A `shipping` code that works takes 0 off: the caller makes the shipping free (shipping-math.ts), and since an
 * order picked up has no shipping, the code is refused there (`pickup`) instead of being used up for nothing. So is a code that covers
 * all of a pickup order's goods: no payment can be taken for it. `usedByBuyer`: it is once per customer and this buyer has used it.
 * `now` is a parameter so tests can fix it.
 */
export function applyDiscount(
  rule: DiscountRule | null,
  subtotalCents: number,
  {
    usedByBuyer = false,
    pickup = false,
    now = Date.now(),
  }: { usedByBuyer?: boolean; pickup?: boolean; now?: number } = {},
): { cents: number; message: null } | { cents: 0; message: string } {
  if (!rule || !rule.active) return { cents: 0, message: "That code isn't valid." };
  if (rule.starts_at && new Date(rule.starts_at).getTime() > now)
    return { cents: 0, message: "That code isn't active yet." };
  if (rule.ends_at && new Date(rule.ends_at).getTime() <= now)
    return { cents: 0, message: 'That code has expired.' };
  if (usedByBuyer) return { cents: 0, message: "You've already used this code." };
  if (rule.max_uses != null && rule.uses >= rule.max_uses)
    return { cents: 0, message: 'That code has been used up.' };
  if (pickup && rule.kind === 'shipping')
    return {
      cents: 0,
      message: 'That code is for free shipping, and pickup is already free.',
    };
  if (subtotalCents < rule.min_subtotal_cents)
    return {
      cents: 0,
      message: `That code needs an order of ${moneyText(rule.min_subtotal_cents)} or more.`,
    };
  if (rule.kind === 'shipping') return { cents: 0, message: null };
  const cents =
    rule.kind === 'percent'
      ? Math.round((subtotalCents * rule.value) / 100)
      : Math.min(rule.value, subtotalCents);
  // nothing is left to pay on a pickup order then (it has no shipping), and a payment of $0.00 can't be taken
  if (pickup && subtotalCents > 0 && cents >= subtotalCents)
    return {
      cents: 0,
      message:
        "This code covers the whole order, and an order of $0.00 can't be placed online yet. " +
        // another item leaves something to pay after an amount, never after 100%
        (rule.kind === 'amount' ? 'Add another item, or contact us' : 'Please contact us') +
        " and we'll set it up for you.",
    };
  return { cents, message: null };
}

/** "10% off", "$5.00 off" or "Free shipping", for the checkout and receipts. */
export const discountLabel = (rule: Pick<DiscountRule, 'kind' | 'value'>) =>
  rule.kind === 'shipping'
    ? 'Free shipping'
    : rule.kind === 'percent'
      ? `${rule.value}% off`
      : `${moneyText(rule.value)} off`;
