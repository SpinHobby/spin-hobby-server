import { describe, expect, it } from 'vitest';
import { allocateSkus, isShopNumberSku, NoFreeSkusError } from './sku-allocator.js';

describe('allocateSkus', () => {
  it('gives out the lowest unused 5-digit numbers first, each once', () => {
    const skus = allocateSkus([], 3);
    expect(skus).toEqual(['10000', '10001', '10002']);
    expect(new Set(allocateSkus([], 500)).size).toBe(500);
  });

  it('skips SKUs already in use, compared trimmed and without regard to case', () => {
    expect(allocateSkus(['10000', ' 10002 ', '10004'], 3)).toEqual(['10001', '10003', '10005']);
  });

  it('only treats an exact match as taken when SKUs come in other formats', () => {
    const taken = ['SH-7K3M9Q', 'sh-10001', '010002', '10003A', '1E4', ' 10004'];
    expect(allocateSkus(taken, 4)).toEqual(['10000', '10001', '10002', '10003']);
  });

  it('says so when the range is used up, rather than giving out a duplicate', () => {
    const range = { min: 10, max: 14 };
    expect(allocateSkus(['10', '12'], 3, range)).toEqual(['11', '13', '14']);
    expect(() => allocateSkus(['10', '12'], 4, range)).toThrow(NoFreeSkusError);
    try {
      allocateSkus(['10000'], 90000);
    } catch (error) {
      expect(error).toMatchObject({
        status: 409,
        message: 'No free 5-digit SKUs left (10000–99999).',
      });
    }
    expect.assertions(3);
  });

  it('gives nothing when asked for nothing', () => {
    expect(allocateSkus(['10000'], 0)).toEqual([]);
  });
});

describe('isShopNumberSku', () => {
  it('accepts only five digits from 10000 to 99999', () => {
    expect(isShopNumberSku('10000')).toBe(true);
    expect(isShopNumberSku('99999')).toBe(true);
    for (const bad of ['09999', '9999', '100000', '1000a', ' 10000', 'SH-7K3M9Q', ''])
      expect(isShopNumberSku(bad)).toBe(false);
  });
});
