/*
 * An order paid with a free-shipping code has discount_cents 0, like an order without a code (or one whose percentage rounded to
 * nothing), so its receipts and pages are told by `free_shipping_code` that the code gave free shipping. A code's kind never changes
 * and codes are never deleted, so it is read from the code itself.
 */

/** Whether the order (`o`) used a free-shipping code, as a column of a select. */
export const FREE_SHIPPING_CODE = `(o.discount_code is not null and exists (
    select 1 from public.discount_codes dc where dc.code = o.discount_code and dc.kind = 'shipping')) as free_shipping_code`;

/** The same order with `free_shipping_code` only when it is true: every other order is answered as it always was. */
export function withFreeShippingCode<T extends object>(
  order: T & { free_shipping_code?: boolean },
): T & { free_shipping_code?: true } {
  const { free_shipping_code: free, ...rest } = order;
  return { ...(rest as unknown as T), ...(free ? { free_shipping_code: true as const } : {}) };
}
