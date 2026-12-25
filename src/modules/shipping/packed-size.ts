import type { StoreSettingsRow } from '../../database/rows.js';
import type { ParcelSize } from './shipping-math.js';

/** The columns that hold a packed size (grams, cm): on a product, a shop category and the shop's settings. */
export const SIZE_FIELDS = [
  'parcel_weight_g',
  'parcel_length_cm',
  'parcel_width_cm',
  'parcel_height_cm',
] as const;
type SizeField = (typeof SIZE_FIELDS)[number];

/** A packed size as a product or category has it: any part may be missing, and is then looked for further up. */
export type SizeColumns = Record<SizeField, number | null>;
export type ProductSizeRow = SizeColumns & { category_id: string | null };
export type CategorySizeRow = SizeColumns & { id: string; parent_id: string | null };

/** Where a product's packed size comes from: `product` or `category` when any part of it does, `shop` when all of it is the default. */
export type SizeSource = 'product' | 'category' | 'shop';

/**
 * One item's packed size, each part from the product, else the nearest category up the tree that says (a "Nendoroids" size beats
 * "Figures"), else the shop's default.
 */
export function packedSize(
  product: ProductSizeRow | undefined,
  categories: Map<string, CategorySizeRow>,
  settings: Pick<StoreSettingsRow, SizeField>,
): { size: ParcelSize; source: SizeSource } {
  const sources = new Set<SizeSource>();
  const pick = (f: SizeField) => {
    if (product?.[f]) {
      sources.add('product');
      return Number(product[f]);
    }
    for (
      let c = product?.category_id ? categories.get(product.category_id) : undefined, n = 0;
      c && n < 10;
      n++
    ) {
      if (c[f]) {
        sources.add('category');
        return Number(c[f]);
      }
      c = c.parent_id ? categories.get(c.parent_id) : undefined;
    }
    return Number(settings[f]);
  };
  const size = {
    weightG: pick('parcel_weight_g'),
    lengthCm: pick('parcel_length_cm'),
    widthCm: pick('parcel_width_cm'),
    heightCm: pick('parcel_height_cm'),
  };
  const source = sources.has('product') ? 'product' : sources.has('category') ? 'category' : 'shop';
  return { size, source };
}
