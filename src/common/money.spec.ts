import { describe, expect, it } from 'vitest';
import { moneyText, shortMoneyText } from './money.js';

describe('moneyText', () => {
  it.each([
    [0, '$0.00'],
    [5, '$0.05'],
    [99_999, '$999.99'],
    [100_000, '$1,000.00'],
    [123_450, '$1,234.50'],
    [123_456_789, '$1,234,567.89'],
    [-500, '-$5.00'],
    [-123_450, '-$1,234.50'],
  ])('writes %i cents as %s', (cents, text) => {
    expect(moneyText(cents)).toBe(text);
  });

  it('takes an amount the database gives as text', () => {
    expect(moneyText('123450')).toBe('$1,234.50');
  });
});

describe('shortMoneyText', () => {
  it.each([
    [0, '$0'],
    [7500, '$75'],
    [2950, '$29.50'],
    [100_000, '$1,000'],
    [123_450, '$1,234.50'],
    [-123_400, '-$1,234'],
  ])('writes %i cents as %s', (cents, text) => {
    expect(shortMoneyText(cents)).toBe(text);
  });
});
