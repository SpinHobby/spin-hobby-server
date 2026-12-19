import { describe, expect, it } from 'vitest';
import { isCalendarDay, shopDateTime, shopDay, shopDayStart, shopMidnight } from './shop-day.js';

describe('shop days (Calgary)', () => {
  it('counts a winter evening in Calgary as that day, though it is already tomorrow in UTC', () => {
    // 23:59 on Dec 17 in Calgary (UTC-6 all year since 2026-03-08) is 05:59 on Dec 18 in UTC
    const lateEvening = new Date('2026-12-18T05:59:00Z');
    expect(shopDay(lateEvening)).toBe('2026-12-17');
    expect(shopDayStart(lateEvening).toISOString()).toBe('2026-12-17T06:00:00.000Z');
  });

  it('starts the next day at midnight in Calgary, not at midnight UTC or Toronto', () => {
    expect(shopDay(new Date('2026-12-18T06:00:00Z'))).toBe('2026-12-18');
    expect(shopDayStart(new Date('2026-12-18T06:00:00Z')).toISOString()).toBe(
      '2026-12-18T06:00:00.000Z',
    );
    // 5 pm in Calgary: UTC has rolled over, the shop's day has not
    expect(shopDay(new Date('2026-12-19T00:30:00Z'))).toBe('2026-12-18');
    // 11 pm in Toronto (04:00 UTC Dec 19) is still 9 pm Dec 18 in Calgary
    expect(shopDay(new Date('2026-12-19T04:00:00Z'))).toBe('2026-12-18');
  });

  it('is at UTC-6 in summer and in winter from 2026 on, and was at UTC-7 in the winter before', () => {
    expect(shopMidnight('2026-07-01').toISOString()).toBe('2026-07-01T06:00:00.000Z');
    expect(shopDay(new Date('2026-07-01T05:59:59Z'))).toBe('2026-06-30');
    expect(shopDay(new Date('2026-07-01T06:00:00Z'))).toBe('2026-07-01');
    expect(shopMidnight('2027-01-15').toISOString()).toBe('2027-01-15T06:00:00.000Z');
    expect(shopMidnight('2026-01-15').toISOString()).toBe('2026-01-15T07:00:00.000Z');
  });

  it('finds midnight around the last clock change (2026-03-08 at 2 am), and has no change on 2026-11-01', () => {
    // that midnight was still MST; the next is at UTC-6, as is every one since
    expect(shopMidnight('2026-03-08').toISOString()).toBe('2026-03-08T07:00:00.000Z');
    expect(shopMidnight('2026-03-09').toISOString()).toBe('2026-03-09T06:00:00.000Z');
    expect(shopMidnight('2026-11-01').toISOString()).toBe('2026-11-01T06:00:00.000Z');
    expect(shopMidnight('2026-11-02').toISOString()).toBe('2026-11-02T06:00:00.000Z');
  });

  it('writes a date and time in Calgary time', () => {
    expect(shopDateTime('2026-12-18T05:59:00Z')).toBe('2026-12-17 23:59');
    expect(shopDateTime(new Date('2026-12-18T06:05:00Z'))).toBe('2026-12-18 00:05');
  });

  it('accepts only real calendar days', () => {
    for (const day of ['2026-02-28', '2028-02-29', '2026-12-31'])
      expect(isCalendarDay(day)).toBe(true);
    for (const day of [
      '2026-02-30',
      '2026-02-29',
      '2026-02-31',
      '2026-13-01',
      '2026-00-10',
      '2026-12-1',
      'today',
      20261201,
    ])
      expect(isCalendarDay(day)).toBe(false);
  });
});
