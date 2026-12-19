import { describe, expect, it } from 'vitest';
import { readShopMoment, shopMomentIso } from './shop-moment.js';

const iso = (v: unknown) => readShopMoment(v)?.toISOString() ?? null;

describe('a moment sent by a client', () => {
  it('takes an exact ISO time as it is', () => {
    expect(iso('2026-12-26T06:00:00.000Z')).toBe('2026-12-26T06:00:00.000Z');
    expect(iso('2026-12-26T00:00:00-06:00')).toBe('2026-12-26T06:00:00.000Z');
    expect(iso('2026-12-26T09:30+0900')).toBe('2026-12-26T00:30:00.000Z');
  });

  it('reads a time without a zone on the shop clock (Calgary, UTC-6), not the server clock', () => {
    expect(iso('2026-12-26T00:00')).toBe('2026-12-26T06:00:00.000Z');
    expect(iso('2026-12-26 18:00:30')).toBe('2026-12-27T00:00:30.000Z');
    expect(iso('2026-12-24T23:59:59.500')).toBe('2026-12-25T05:59:59.500Z');
    // before Alberta stopped changing its clocks: winter 2026 was UTC-7
    expect(iso('2026-01-15T00:00')).toBe('2026-01-15T07:00:00.000Z');
  });

  it("reads a date alone as that day's midnight, shop time", () => {
    expect(iso('2026-12-26')).toBe('2026-12-26T06:00:00.000Z');
  });

  it('refuses what it cannot read without guessing a zone', () => {
    for (const bad of [
      '',
      'soon',
      'Dec 26, 2026',
      '2026-02-30',
      '2026-12-26T24:00',
      '2026-13-01',
      12,
      null,
      undefined,
    ])
      expect(readShopMoment(bad)).toBeNull();
    expect(() => shopMomentIso('Dec 26, 2026', 'startsAt must be a date and time.')).toThrow(
      'startsAt must be a date and time.',
    );
  });
});
