import { AppError } from './errors.js';
import { shopWallToInstant } from './shop-time.js';

/*
 * A moment a client sends (a sale's start, an ad's end, a discount's dates). An exact ISO time (ending in Z or an offset such as
 * -06:00) is taken as it is. A time sent WITHOUT a zone (2026-12-26T09:00) is read on the shop's clock, Calgary, never on the
 * server's own clock: the server's zone and its time-zone data are not the shop's (see docs/SHOP-TIME.md). A date alone
 * (2026-12-26) names the whole day, shop time: as a start it is the midnight that begins the day, and as an end the midnight
 * that ends it (00:00 on Dec 27), so "ends 2026-12-26" keeps the last day, as a pre-order's order-by day does
 * (common/order-by.ts). Anything else (a date in words, an impossible day) is refused.
 */

/** Whether a moment starts something (a date alone: its first midnight) or ends it (a date alone: the midnight after it). */
export type MomentEdge = 'start' | 'end';

const WALL = /^(\d{4})-(\d{2})-(\d{2})(?:[T ](\d{2}):(\d{2})(?::(\d{2})(\.\d{1,3})?)?)?$/;
const ZONED = /^\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:?\d{2})$/i;

/** The moment `value` names, or null when it is not a date and time this file reads (see above). */
export function readShopMoment(value: unknown, edge: MomentEdge = 'start'): Date | null {
  if (typeof value !== 'string') return null;
  const text = value.trim();
  const wall = WALL.exec(text);
  if (wall) {
    const [y, mo, d, h, mi, s] = wall.slice(1, 7).map((part) => Number(part ?? 0));
    const check = new Date(Date.UTC(y, mo - 1, d));
    if (check.getUTCMonth() !== mo - 1 || check.getUTCDate() !== d || h > 23 || mi > 59 || s > 59)
      return null;
    if (wall[4] === undefined && edge === 'end') return shopWallToInstant(y, mo, d + 1); // Date.UTC carries Dec 32 into Jan 1
    const ms = Math.round(Number(wall[7] ?? 0) * 1000);
    return new Date(shopWallToInstant(y, mo, d, h, mi).getTime() + s * 1000 + ms);
  }
  if (!ZONED.test(text)) return null;
  const at = Date.parse(text);
  return Number.isNaN(at) ? null : new Date(at);
}

/** `value` as an exact ISO time, or an AppError (400) with `message`. */
export function shopMomentIso(value: unknown, message: string, edge: MomentEdge = 'start'): string {
  const at = readShopMoment(value, edge);
  if (!at) throw new AppError(message);
  return at.toISOString();
}
