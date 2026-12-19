import { describe, expect, it } from 'vitest';
import { ORDER_BY_DAY_MESSAGE, orderByDayValue } from './order-by-day.js';

describe('an order-by day sent by a client', () => {
  it('takes a calendar day, and nothing for empty', () => {
    expect(orderByDayValue('2026-12-20')).toBe('2026-12-20');
    expect(orderByDayValue(' 2026-12-20 ')).toBe('2026-12-20');
    expect(orderByDayValue('')).toBeNull();
    expect(orderByDayValue(null)).toBeNull();
    expect(orderByDayValue(undefined)).toBeNull();
  });

  it('takes back the stored form the API gives out (00:00 UTC on the day) as that day', () => {
    expect(orderByDayValue('2026-12-20T00:00:00.000Z')).toBe('2026-12-20');
    expect(orderByDayValue('2026-12-20T00:00Z')).toBe('2026-12-20');
    expect(orderByDayValue('2026-12-20T00:00:00+00:00')).toBe('2026-12-20');
  });

  it('refuses a time of day it would have to drop, and anything that is not a real day', () => {
    for (const bad of [
      '2026-12-20T18:00:00-06:00',
      '2026-12-20T06:00:00.000Z',
      '2026-12-20T00:00',
      '2026-12-20T00:00:00-06:00',
      '2026-02-30',
      '2026-12',
      'Dec 20',
      'soon',
      20261220,
    ])
      expect(() => orderByDayValue(bad), String(bad)).toThrow(ORDER_BY_DAY_MESSAGE);
  });
});
