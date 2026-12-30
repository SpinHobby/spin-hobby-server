import { describe, expect, it } from 'vitest';
import {
  packedSize,
  type CategorySizeRow,
  type ProductSizeRow,
  type SizeColumns,
} from './packed-size.js';

const none: SizeColumns = {
  parcel_weight_g: null,
  parcel_length_cm: null,
  parcel_width_cm: null,
  parcel_height_cm: null,
};
const shop = {
  parcel_weight_g: 500,
  parcel_length_cm: 30,
  parcel_width_cm: 20,
  parcel_height_cm: 15,
};
const categories = new Map<string, CategorySizeRow>(
  [
    { ...none, id: 'figures', parent_id: null, parcel_weight_g: 900, parcel_height_cm: 25 },
    { ...none, id: 'nendoroids', parent_id: 'figures', parcel_weight_g: 350 },
    { ...none, id: 'plush', parent_id: null },
  ].map((c) => [c.id, c]),
);
const product = (over: Partial<ProductSizeRow>): ProductSizeRow => ({
  ...none,
  category_id: null,
  ...over,
});
const sizeOf = (over: Partial<ProductSizeRow>) => {
  const { size, source } = packedSize(product(over), categories, shop);
  return [source, size.weightG, size.lengthCm, size.widthCm, size.heightCm];
};

describe('packedSize', () => {
  it('takes each part from the product, then the nearest category that has it, then the shop', () => {
    expect(sizeOf({ category_id: 'nendoroids', parcel_length_cm: 12 })).toEqual([
      'product',
      350,
      12,
      20,
      25,
    ]);
  });

  it("is the category's when the product has none of its own, a parent's included", () => {
    expect(sizeOf({ category_id: 'figures' })).toEqual(['category', 900, 30, 20, 25]);
    expect(sizeOf({ category_id: 'nendoroids' })).toEqual(['category', 350, 30, 20, 25]);
  });

  it("is the shop's when neither the product nor any category above it says", () => {
    expect(sizeOf({ category_id: 'plush' })).toEqual(['shop', 500, 30, 20, 15]);
    expect(sizeOf({ category_id: 'gone' })[0]).toBe('shop');
    expect(packedSize(undefined, categories, shop).source).toBe('shop');
  });

  it('ends on categories that are each other’s parent', () => {
    const loop = new Map<string, CategorySizeRow>([
      ['a', { ...none, id: 'a', parent_id: 'b' }],
      ['b', { ...none, id: 'b', parent_id: 'a' }],
    ]);
    expect(packedSize(product({ category_id: 'a' }), loop, shop).source).toBe('shop');
  });
});
