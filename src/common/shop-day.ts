import { shopDateTimeOf, shopDayOf, shopWallToInstant } from './shop-time.js';

/*
 * Days as the shop counts them: in Calgary, whatever the server's clock or its time-zone data say. Midnight in Calgary is 06:00 UTC
 * since Alberta stopped changing its clocks on 2026-03-08 (the rule is in shop-time.ts); before then it was 07:00 UTC in winter.
 * Alberta changed the clocks at 2 am, so every day has a midnight.
 */

/** The shop's day at `at`, as YYYY-MM-DD. */
export const shopDay = (at: Date = new Date()) => shopDayOf(at);

/** The moment a shop day (YYYY-MM-DD) begins: its midnight in Calgary. */
export function shopMidnight(day: string): Date {
  const [y, m, d] = day.split('-').map(Number);
  return shopWallToInstant(y, m, d);
}

/** When the shop's day that contains `at` began. */
export const shopDayStart = (at: Date = new Date()) => shopMidnight(shopDay(at));

/** A date and time in the shop's time zone, `YYYY-MM-DD HH:MM` (for files staff open, such as the orders export). */
export const shopDateTime = (at: Date | string): string => shopDateTimeOf(at);

/** True for a real calendar day written YYYY-MM-DD: 2026-02-28 is one, 2026-02-30 and 2026-13-01 are not. */
export function isCalendarDay(value: unknown): value is string {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const t = Date.parse(`${value}T00:00:00Z`);
  return !Number.isNaN(t) && new Date(t).toISOString().slice(0, 10) === value;
}
