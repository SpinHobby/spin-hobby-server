import { shopWallToInstant } from './shop-time.js';

/*
 * A pre-order's order-by day. The admin types a calendar day (YYYY-MM-DD) and the database keeps it in a timestamptz column as
 * 00:00 UTC on that day, so the day is the date part of the stored moment in UTC: what the storefront and the emails print. "Order
 * by Dec 20" means orders are taken until the end of Dec 20 in shop time (Calgary): they stop at the next midnight there.
 * The database says the same in public.order_by_closes_at (migration 20261219002300_preorder_last_day).
 */

/** The order-by day of a stored order_by_date, YYYY-MM-DD. */
export const orderByDay = (orderByDate: string | Date) =>
  new Date(orderByDate).toISOString().slice(0, 10);

/** The first moment a pre-order takes no more orders: midnight at the end of its order-by day, shop time. */
export function orderByClosesAt(orderByDate: string | Date): Date {
  const [y, m, d] = orderByDay(orderByDate).split('-').map(Number);
  return shopWallToInstant(y, m, d + 1); // Date.UTC carries Dec 32 into Jan 1
}

/** Whether a pre-order with this order-by date has stopped taking orders at `now` (ms). No date: never. */
export const orderByPassed = (orderByDate: string | Date | null | undefined, now = Date.now()) =>
  !!orderByDate && now >= orderByClosesAt(orderByDate).getTime();
