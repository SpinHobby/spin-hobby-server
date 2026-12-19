import { SHOP_TIME_ZONE } from '../config/shop.config.js';

/*
 * Days as the shop counts them: in Calgary (src/config/shop.config.ts), whatever the server's clock says. Midnight in Calgary is
 * 07:00 UTC in winter (MST) and 06:00 UTC in summer (MDT); Alberta changes the clocks at 2 am, so every day has a midnight.
 */

const dayFormat = new Intl.DateTimeFormat('en-CA', {
  timeZone: SHOP_TIME_ZONE,
  year: 'numeric',
  month: '2-digit',
  day: '2-digit',
});
const wallFormat = new Intl.DateTimeFormat('en-US', {
  timeZone: SHOP_TIME_ZONE,
  hourCycle: 'h23',
  year: 'numeric',
  month: 'numeric',
  day: 'numeric',
  hour: 'numeric',
  minute: 'numeric',
  second: 'numeric',
});

/** The shop's day at `at`, as YYYY-MM-DD. */
export const shopDay = (at: Date = new Date()) => dayFormat.format(at);

/** How far the shop's wall clock is ahead of UTC at `at`, in milliseconds (negative: Calgary is behind). */
function offsetAt(at: number) {
  const part = Object.fromEntries(
    wallFormat.formatToParts(new Date(at)).map((p) => [p.type, Number(p.value)]),
  );
  const wall = Date.UTC(part.year, part.month - 1, part.day, part.hour, part.minute, part.second);
  return wall - Math.floor(at / 1000) * 1000;
}

/** The moment a shop day (YYYY-MM-DD) begins: its midnight in Calgary. */
export function shopMidnight(day: string): Date {
  const [y, m, d] = day.split('-').map(Number);
  const wall = Date.UTC(y, m - 1, d);
  // a first guess with the offset at UTC midnight, then again with the offset at the guess (they differ only on a clock-change day)
  const guess = wall - offsetAt(wall);
  return new Date(wall - offsetAt(guess));
}

/** When the shop's day that contains `at` began. */
export const shopDayStart = (at: Date = new Date()) => shopMidnight(shopDay(at));

/** A date and time in the shop's time zone, `YYYY-MM-DD HH:MM` (for files staff open, such as the orders export). */
export function shopDateTime(at: Date | string): string {
  const t = typeof at === 'string' ? new Date(at) : at;
  const part = Object.fromEntries(wallFormat.formatToParts(t).map((p) => [p.type, p.value]));
  const two = (v: string) => v.padStart(2, '0');
  return `${part.year}-${two(part.month)}-${two(part.day)} ${two(part.hour)}:${two(part.minute)}`;
}

/** True for a real calendar day written YYYY-MM-DD: 2026-02-28 is one, 2026-02-30 and 2026-13-01 are not. */
export function isCalendarDay(value: unknown): value is string {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const t = Date.parse(`${value}T00:00:00Z`);
  return !Number.isNaN(t) && new Date(t).toISOString().slice(0, 10) === value;
}
