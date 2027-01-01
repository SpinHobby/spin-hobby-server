import { describe, expect, it } from 'vitest';
import { applyDiscount, discountLabel, normalizeCode, type DiscountRule } from './discount-math.js';

const rule = (over: Partial<DiscountRule> = {}): DiscountRule => ({
  code: 'SPRING10',
  kind: 'percent',
  value: 10,
  min_subtotal_cents: 0,
  starts_at: null,
  ends_at: null,
  max_uses: null,
  uses: 0,
  once_per_customer: false,
  active: true,
  ...over,
});
const NOW = Date.parse('2026-10-29T12:00:00Z');

describe('applyDiscount', () => {
  it('takes a percentage off the goods, rounded to the cent', () => {
    expect(applyDiscount(rule(), 4999, { now: NOW })).toEqual({ cents: 500, message: null });
  });

  it('takes a fixed amount off, never more than the goods', () => {
    expect(applyDiscount(rule({ kind: 'amount', value: 1500 }), 4000, { now: NOW }).cents).toBe(
      1500,
    );
    expect(applyDiscount(rule({ kind: 'amount', value: 1500 }), 900, { now: NOW }).cents).toBe(900);
  });

  it.each([
    [null, "That code isn't valid."],
    [rule({ active: false }), "That code isn't valid."],
    [rule({ starts_at: '2026-11-01T00:00:00Z' }), "That code isn't active yet."],
    [rule({ ends_at: '2026-10-29T11:59:59Z' }), 'That code has expired.'],
    [rule({ max_uses: 3, uses: 3 }), 'That code has been used up.'],
    [rule({ min_subtotal_cents: 5000 }), 'That code needs an order of $50.00 or more.'],
    [rule({ min_subtotal_cents: 100_000 }), 'That code needs an order of $1,000.00 or more.'],
  ])('refuses %#', (r, message) => {
    expect(applyDiscount(r, 4000, { now: NOW })).toEqual({ cents: 0, message });
  });

  it('refuses a buyer who has used a once-per-customer code, whatever else would stop them', () => {
    const once = (over: Partial<DiscountRule> = {}) => rule({ once_per_customer: true, ...over });
    const message = (r: DiscountRule, usedByBuyer: boolean) =>
      applyDiscount(r, 4000, { usedByBuyer, now: NOW }).message;
    expect(message(once(), false)).toBeNull();
    expect(message(once(), true)).toBe("You've already used this code.");
    // a bigger cart wouldn't help them, and it was they who used it up
    expect(message(once({ min_subtotal_cents: 5000 }), true)).toBe(
      "You've already used this code.",
    );
    expect(message(once({ max_uses: 1, uses: 1 }), true)).toBe("You've already used this code.");
    // a code that works for nobody says that first
    expect(message(once({ active: false }), true)).toBe("That code isn't valid.");
    expect(message(once({ ends_at: '2026-10-29T11:59:59Z' }), true)).toBe('That code has expired.');
  });

  describe('for a free-shipping code', () => {
    const free = (over: Partial<DiscountRule> = {}) =>
      rule({ code: 'SHIPFREE', kind: 'shipping', value: 1, ...over });

    it('takes nothing off the goods', () => {
      expect(applyDiscount(free(), 4000, { now: NOW })).toEqual({ cents: 0, message: null });
    });

    it('is refused on a pickup order, which the other kinds are not', () => {
      expect(applyDiscount(free(), 4000, { pickup: true, now: NOW })).toEqual({
        cents: 0,
        message: 'That code is for free shipping, and pickup is already free.',
      });
      expect(applyDiscount(rule(), 4000, { pickup: true, now: NOW })).toEqual({
        cents: 400,
        message: null,
      });
    });

    it.each([
      [free({ active: false }), false, "That code isn't valid."],
      [free({ starts_at: '2026-11-01T00:00:00Z' }), false, "That code isn't active yet."],
      [free({ ends_at: '2026-10-29T11:59:59Z' }), false, 'That code has expired.'],
      [free({ max_uses: 3, uses: 3 }), false, 'That code has been used up.'],
      [free({ once_per_customer: true }), true, "You've already used this code."],
      [free({ min_subtotal_cents: 5000 }), false, 'That code needs an order of $50.00 or more.'],
    ])('keeps every other rule %#', (r, usedByBuyer, message) => {
      expect(applyDiscount(r, 4000, { usedByBuyer, now: NOW })).toEqual({ cents: 0, message });
    });
  });

  describe('for a code worth the whole of a pickup order', () => {
    const message = (next: string) =>
      `This code covers the whole order, and an order of $0.00 can't be placed online yet. ${next} and we'll set it up for you.`;
    const off = (value: number) => rule({ kind: 'amount', value });

    it.each([
      ['an amount above the goods', off(5000), 'Add another item, or contact us'],
      ['an amount equal to the goods', off(4000), 'Add another item, or contact us'],
      ['100%', rule({ value: 100 }), 'Please contact us'],
    ])('refuses %s, and still takes it when the order is shipped', (_what, r, next) => {
      expect(applyDiscount(r, 4000, { pickup: true, now: NOW })).toEqual({
        cents: 0,
        message: message(next),
      });
      expect(applyDiscount(r, 4000, { now: NOW })).toEqual({ cents: 4000, message: null });
    });

    it('takes a code that leaves a cent to pay', () => {
      expect(applyDiscount(off(3999), 4000, { pickup: true, now: NOW })).toEqual({
        cents: 3999,
        message: null,
      });
    });

    it('says nothing of it for an empty cart', () => {
      expect(applyDiscount(off(500), 0, { pickup: true, now: NOW })).toEqual({
        cents: 0,
        message: null,
      });
    });
  });

  it('reads codes however they are typed', () => {
    expect(normalizeCode('  spring 10 ')).toBe('SPRING10');
  });
});

describe('discountLabel', () => {
  it.each([
    ['percent', 10, '10% off'],
    ['amount', 500, '$5.00 off'],
    ['amount', 123_450, '$1,234.50 off'],
    ['shipping', 1, 'Free shipping'],
  ] as const)('writes %s %i as %s', (kind, value, label) => {
    expect(discountLabel({ kind, value })).toBe(label);
  });
});
