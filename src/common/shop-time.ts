/*
 * Shop time: the wall clock in Calgary, worked out the same way whatever time-zone data this runtime (or the database) carries.
 *
 * Alberta stopped changing its clocks in 2026 (Bill 31): they went forward on 2026-03-08 and stayed there, so the shop is at UTC-6
 * all year from that moment on (tz release 2026c records it). Time-zone data older than that release (Node's bundled ICU here was
 * 2025b, and a database or a visitor's browser may be as old) still puts Calgary back on UTC-7 from 2026-11-01. So the rule is
 * written down here instead of trusted to the data: from SHOP_FIXED_SINCE on, the offset is SHOP_FIXED_OFFSET_MINUTES; before
 * it, the runtime's own data for America/Edmonton, which every copy agrees on.
 *
 * Every conversion between an exact moment and the shop's wall clock goes through this file: shop days (shop-day.ts), the packing
 * slip, the orders export, emails, and every SQL day expression (shopWallSql, shopInstantSql). The website has the same rule in
 * src/shopTime.js, with the same two values; a test on each side checks them against the value written in both.
 *
 * The shop's zone is SHOP_TIME_ZONE below, and this is the one place to change it (see docs/SHOP-TIME.md). A different zone
 * would also need its own fixed-offset rule, or none: set SHOP_FIXED_SINCE to null to trust the runtime's data alone.
 */

/** The shop's time zone: Calgary (America/Edmonton is the IANA name for Alberta). */
export const SHOP_TIME_ZONE = 'America/Edmonton';

/** The moment Alberta's clocks last changed (2 a.m. MST on 2026-03-08). From then on the shop is at SHOP_FIXED_OFFSET_MINUTES. */
export const SHOP_FIXED_SINCE: string | null = '2026-03-08T09:00:00Z';

/** The shop's offset from UTC since SHOP_FIXED_SINCE, in minutes (negative: behind UTC). */
export const SHOP_FIXED_OFFSET_MINUTES = -360;

/** How the shop's time is named wherever a time is printed: no zone abbreviation (the data disagree on MST, MDT and CST). */
export const SHOP_TIME_LABEL = 'Calgary time';

const FIXED_SINCE_MS = SHOP_FIXED_SINCE === null ? Infinity : Date.parse(SHOP_FIXED_SINCE);
const FIXED_OFFSET_MS = SHOP_FIXED_OFFSET_MINUTES * 60_000;

/** How far a clock is ahead of UTC at a moment (ms since 1970), in milliseconds. */
export type ZoneOffset = (at: number) => number;

const runtimeWall = new Intl.DateTimeFormat('en-US', {
  timeZone: SHOP_TIME_ZONE,
  hourCycle: 'h23',
  year: 'numeric',
  month: 'numeric',
  day: 'numeric',
  hour: 'numeric',
  minute: 'numeric',
  second: 'numeric',
});

/** The runtime's own answer for SHOP_TIME_ZONE (its bundled time-zone data), which may be stale after SHOP_FIXED_SINCE. */
export const runtimeOffset: ZoneOffset = (at) => {
  const part = Object.fromEntries(
    runtimeWall.formatToParts(new Date(at)).map((p) => [p.type, Number(p.value)]),
  );
  const wall = Date.UTC(part.year, part.month - 1, part.day, part.hour, part.minute, part.second);
  return wall - Math.floor(at / 1000) * 1000;
};

/** The shop's offset from UTC at `at`, in milliseconds: the rule's from SHOP_FIXED_SINCE on, the runtime's before it. */
export const shopOffset = (at: number, runtime: ZoneOffset = runtimeOffset) =>
  at >= FIXED_SINCE_MS ? FIXED_OFFSET_MS : runtime(at);

const ms = (at: Date | string | number) =>
  typeof at === 'number' ? at : typeof at === 'string' ? Date.parse(at) : at.getTime();

/**
 * A Date whose UTC fields read the shop's wall clock at `at` (read it with getUTC... or format it with timeZone 'UTC', never with
 * local getters). The building block of every other function here.
 */
export function shopWallDate(at: Date | string | number, runtime?: ZoneOffset): Date {
  const t = ms(at);
  return new Date(t + shopOffset(t, runtime));
}

/** The moment the shop's wall clock reads this date and time (month 1 to 12). */
export function shopWallToInstant(
  year: number,
  month: number,
  day: number,
  hour = 0,
  minute = 0,
  runtime?: ZoneOffset,
): Date {
  const wall = Date.UTC(year, month - 1, day, hour, minute);
  // a first guess with the offset at the wall time read as UTC, then again at the moment guessed (they differ only near a change)
  const guess = wall - shopOffset(wall, runtime);
  return new Date(wall - shopOffset(guess, runtime));
}

/** The shop's day at `at`, YYYY-MM-DD. */
export const shopDayOf = (at: Date | string | number, runtime?: ZoneOffset) =>
  shopWallDate(at, runtime).toISOString().slice(0, 10);

/** The shop's date and time at `at`, `YYYY-MM-DD HH:MM`. */
export const shopDateTimeOf = (at: Date | string | number, runtime?: ZoneOffset) =>
  shopWallDate(at, runtime).toISOString().slice(0, 16).replace('T', ' ');

/**
 * `at` in words on the shop's clock, e.g. formatShopTime(at, { month: 'short', day: 'numeric', year: 'numeric' }) → "Dec 18, 2026".
 * Any `timeZone` or `timeZoneName` in the options is ignored: add SHOP_TIME_LABEL yourself where the zone needs naming.
 */
export function formatShopTime(
  at: Date | string | number,
  options: Intl.DateTimeFormatOptions,
  locale = 'en-CA',
): string {
  const fields = { ...options, timeZone: 'UTC' };
  delete fields.timeZoneName;
  return new Intl.DateTimeFormat(locale, fields).format(shopWallDate(at));
}

// ---- SQL -------------------------------------------------------------------------------------------------------------------
// The same rule in SQL, so a day the database counts never depends on its own time-zone data either. Both take an SQL expression
// and give one back; the expression is written twice, so pass a column, a parameter or now(), not a subquery.

const sqlOffset = () => {
  const m = Math.abs(SHOP_FIXED_OFFSET_MINUTES);
  const hhmm = `${String(Math.floor(m / 60)).padStart(2, '0')}:${String(m % 60).padStart(2, '0')}`;
  return `interval '${SHOP_FIXED_OFFSET_MINUTES < 0 ? '-' : '+'}${hhmm}'`;
};
/** The rule's start on the shop's wall clock (2026-03-08 03:00, the first wall time after the change). */
const FIXED_SINCE_WALL =
  SHOP_FIXED_SINCE === null
    ? null
    : new Date(FIXED_SINCE_MS + FIXED_OFFSET_MS).toISOString().slice(0, 19).replace('T', ' ');

/** SQL: the shop's wall clock (a `timestamp`) at the moment `instant` (a `timestamptz` expression). Add ::date for the shop day. */
export function shopWallSql(instant: string): string {
  const byData = `(${instant} at time zone '${SHOP_TIME_ZONE}')`;
  if (SHOP_FIXED_SINCE === null) return byData;
  return `(case when ${instant} >= timestamptz '${SHOP_FIXED_SINCE}' then ${instant} at time zone ${sqlOffset()} else ${byData} end)`;
}

/** SQL: the moment (a `timestamptz`) the shop's wall clock reads `wall` (a `timestamp` expression, e.g. `$1::date::timestamp`). */
export function shopInstantSql(wall: string): string {
  const byData = `(${wall} at time zone '${SHOP_TIME_ZONE}')`;
  if (FIXED_SINCE_WALL === null) return byData;
  return `(case when ${wall} >= timestamp '${FIXED_SINCE_WALL}' then ${wall} at time zone ${sqlOffset()} else ${byData} end)`;
}

// ---- Is this runtime's data current? -----------------------------------------------------------------------------------------

/** The moment the health check asks about: noon UTC on 2026-12-19, well inside the winter the old data gets wrong. */
export const ZONE_PROBE = '2026-12-19T12:00:00Z';

/** "UTC-6" for an offset in minutes. */
export const utcOffsetLabel = (minutes: number) =>
  `UTC${minutes < 0 ? '-' : '+'}${Math.floor(Math.abs(minutes) / 60)}${Math.abs(minutes) % 60 ? `:${String(Math.abs(minutes) % 60).padStart(2, '0')}` : ''}`;

/** The rule's offset and the runtime's own at ZONE_PROBE, in minutes. */
export function runtimeZoneCheck(runtime: ZoneOffset = runtimeOffset) {
  const at = Date.parse(ZONE_PROBE);
  return { rule: shopOffset(at, runtime) / 60_000, runtime: runtime(at) / 60_000 };
}
