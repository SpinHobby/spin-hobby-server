import { describe, expect, it } from 'vitest';
import { orderByClosesAt, orderByDay, orderByPassed } from './order-by.js';

describe("a pre-order's order-by day", () => {
  // the admin saves "2026-12-20"; the database keeps 00:00 UTC on that day (6 p.m. on Dec 19 in Calgary)
  const stored = '2026-12-20T00:00:00.000Z';

  it('is the date part of the stored moment', () => {
    expect(orderByDay(stored)).toBe('2026-12-20');
    expect(orderByDay(new Date(stored))).toBe('2026-12-20');
  });

  it('takes orders until midnight at the end of that day in Calgary', () => {
    expect(orderByClosesAt(stored).toISOString()).toBe('2026-12-21T06:00:00.000Z');
    expect(orderByPassed(stored, Date.parse('2026-12-20T00:30:00Z'))).toBe(false); // 6:30 p.m. on Dec 19
    expect(orderByPassed(stored, Date.parse('2026-12-21T05:30:00Z'))).toBe(false); // 11:30 p.m. on Dec 20
    expect(orderByPassed(stored, Date.parse('2026-12-21T06:00:00Z'))).toBe(true); // midnight
    expect(orderByPassed(stored, Date.parse('2026-12-21T06:30:00Z'))).toBe(true); // 12:30 a.m. on Dec 21
  });

  it('carries the last day of a month and of a year over', () => {
    expect(orderByClosesAt('2026-12-31T00:00:00Z').toISOString()).toBe('2027-01-01T06:00:00.000Z');
    expect(orderByClosesAt('2026-02-28T00:00:00Z').toISOString()).toBe('2026-03-01T07:00:00.000Z'); // UTC-7 then
  });

  it('never closes a pre-order without a date', () => {
    expect(orderByPassed(null)).toBe(false);
    expect(orderByPassed(undefined)).toBe(false);
  });
});
