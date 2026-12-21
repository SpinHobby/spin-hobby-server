import { AppError } from './errors.js';

/*
 * What a client may send as a pre-order's order-by day: a calendar day (YYYY-MM-DD), the last day orders are taken in shop
 * time (common/order-by.ts). A time of day would be ignored (only the day counts), so one is refused rather than dropped
 * without a word: '2026-12-20T18:00-06:00' used to become Dec 21. The one timestamp taken is the form the API itself gives
 * back (00:00 UTC on the day, e.g. 2026-12-20T00:00:00.000Z), so a client can send a value it read unchanged.
 */

const DAY = /^(\d{4})-(\d{2})-(\d{2})$/;
const STORED = /^(\d{4}-\d{2}-\d{2})T00:00(?::00(?:\.0+)?)?(?:Z|\+00:?00)$/i;

export const ORDER_BY_DAY_MESSAGE =
  'Invalid order-by date: send the last day to order as a calendar day, such as 2026-12-20.';

/** The order-by day `value` names (YYYY-MM-DD), null for none (empty), or an AppError (400). */
export function orderByDayValue(value: unknown): string | null {
  if (value === null || value === undefined || value === '') return null;
  if (typeof value !== 'string') throw new AppError(ORDER_BY_DAY_MESSAGE);
  const text = value.trim();
  const day = STORED.exec(text)?.[1] ?? text;
  const parts = DAY.exec(day);
  if (!parts) throw new AppError(ORDER_BY_DAY_MESSAGE);
  const [y, m, d] = parts.slice(1).map(Number);
  const check = new Date(Date.UTC(y, m - 1, d));
  if (check.getUTCMonth() !== m - 1 || check.getUTCDate() !== d)
    throw new AppError(ORDER_BY_DAY_MESSAGE);
  return day;
}
