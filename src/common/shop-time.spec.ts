import { describe, expect, it } from 'vitest';
import {
  SHOP_FIXED_OFFSET_MINUTES,
  SHOP_FIXED_SINCE,
  formatShopTime,
  runtimeOffset,
  runtimeZoneCheck,
  shopDateTimeOf,
  shopDayOf,
  shopInstantSql,
  shopWallSql,
  shopWallToInstant,
  utcOffsetLabel,
  type ZoneOffset,
} from './shop-time.js';

const H = 3_600_000;
const between = (at: number, from: string, to: string) =>
  at >= Date.parse(from) && at < Date.parse(to);

/** Time-zone data from before Alberta's change (tz 2025b and older): back to UTC-7 every November. */
const stale: ZoneOffset = (at) =>
  between(at, '2026-03-08T09:00:00Z', '2026-11-01T08:00:00Z') ||
  between(at, '2027-03-14T09:00:00Z', '2027-11-07T08:00:00Z')
    ? -6 * H
    : -7 * H;
/** Current data (tz 2026c and later): UTC-6 from the 2026-03-08 change on. */
const current: ZoneOffset = (at) => (at >= Date.parse('2026-03-08T09:00:00Z') ? -6 * H : -7 * H);

/**
 * Moments and the shop's wall clock at each. The website's scripts/shop-time.test.mjs has the same table: change both together.
 */
const TABLE: [string, string][] = [
  ['2026-01-15T12:00:00Z', '2026-01-15 05:00'], // January 2026: still MST, UTC-7
  ['2026-03-08T08:59:00Z', '2026-03-08 01:59'], // a minute before the last change
  ['2026-03-08T09:00:00Z', '2026-03-08 03:00'], // the change: UTC-6 from here on
  ['2026-07-15T12:00:00Z', '2026-07-15 06:00'], // July 2026
  ['2026-11-01T09:30:00Z', '2026-11-01 03:30'], // no change on 2026-11-01
  ['2026-12-19T06:30:00Z', '2026-12-19 00:30'], // December 2026, just after midnight
  ['2026-12-19T05:30:00Z', '2026-12-18 23:30'], // ... and just before
  ['2026-12-25T00:00:00Z', '2026-12-24 18:00'], // an announcement typed to end at 6:00 p.m. on Dec 24
  ['2027-01-15T12:00:00Z', '2027-01-15 06:00'], // a winter after 2026
  ['2027-07-15T12:00:00Z', '2027-07-15 06:00'], // July 2027
];

describe('shop time (Calgary, whatever the runtime knows)', () => {
  it('holds the rule the website holds too', () => {
    // The same two values are in the website's src/shopTime.js and checked by its scripts/shop-time.test.mjs. If Alberta changes
    // its clocks again, change both repositories (and both tests) together.
    expect(SHOP_FIXED_SINCE).toBe('2026-03-08T09:00:00Z');
    expect(SHOP_FIXED_OFFSET_MINUTES).toBe(-360);
  });

  for (const [name, runtime] of [
    ['stale time-zone data', stale],
    ['current time-zone data', current],
    ["this runtime's own data", runtimeOffset],
  ] as const) {
    it(`reads the shop's wall clock the same with ${name}`, () => {
      for (const [at, wall] of TABLE) {
        expect(shopDateTimeOf(at, runtime)).toBe(wall);
        expect(shopDayOf(at, runtime)).toBe(wall.slice(0, 10));
        const [y, m, d, hh, mm] = wall.split(/[- :]/).map(Number);
        expect(shopWallToInstant(y, m, d, hh, mm, runtime).toISOString()).toBe(
          new Date(at).toISOString(),
        );
      }
    });
  }

  it('finds midnight in December 2026 at 06:00 UTC, whichever data the runtime has', () => {
    for (const runtime of [stale, current])
      expect(shopWallToInstant(2026, 12, 20, 0, 0, runtime).toISOString()).toBe(
        '2026-12-20T06:00:00.000Z',
      );
  });

  it('formats in words on the shop clock and never prints a zone abbreviation', () => {
    expect(formatShopTime('2026-12-19T05:30:00Z', { month: 'short', day: 'numeric' })).toBe(
      'Dec 18',
    );
    const words = formatShopTime('2026-12-25T00:00:00Z', {
      hour: 'numeric',
      minute: '2-digit',
      timeZone: 'America/Toronto',
      timeZoneName: 'short',
    });
    expect(words).toMatch(/^6:00\sp\.m\.$/);
  });

  it('tells whether the runtime agrees with the rule for December 2026', () => {
    expect(runtimeZoneCheck(stale)).toEqual({ rule: -360, runtime: -420 });
    expect(runtimeZoneCheck(current)).toEqual({ rule: -360, runtime: -360 });
    expect(utcOffsetLabel(-420)).toBe('UTC-7');
    expect(utcOffsetLabel(-360)).toBe('UTC-6');
    expect(utcOffsetLabel(330)).toBe('UTC+5:30');
  });

  it('writes the same rule in SQL, with the fixed offset from the change on', () => {
    expect(shopWallSql('o.paid_at')).toBe(
      "(case when o.paid_at >= timestamptz '2026-03-08T09:00:00Z' then o.paid_at at time zone interval '-06:00' else (o.paid_at at time zone 'America/Edmonton') end)",
    );
    expect(shopInstantSql('$1::date::timestamp')).toBe(
      "(case when $1::date::timestamp >= timestamp '2026-03-08 03:00:00' then $1::date::timestamp at time zone interval '-06:00' else ($1::date::timestamp at time zone 'America/Edmonton') end)",
    );
  });
});
