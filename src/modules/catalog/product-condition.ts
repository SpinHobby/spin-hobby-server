import { AppError } from '../../common/errors.js';
import type { ProductMetadataRow } from '../../database/rows.js';

/**
 * The conditions a product, and its box, can be in: the same for a figure, a plush or a card. To add one, add it here and in the website's
 * src/v3/productConditions.ts (its words) and src/seo/condition.js (what search engines are told); the database takes any value.
 */
export const PRODUCT_CONDITIONS = ['new', 'like_new', 'used', 'damaged'] as const;
export const BOX_CONDITIONS = ['sealed', 'opened', 'damaged', 'no_box'] as const;
export type ProductCondition = (typeof PRODUCT_CONDITIONS)[number];
export type BoxCondition = (typeof BOX_CONDITIONS)[number];

/** A field's rule: one of `values`, or null when blank or missing. */
const oneOf =
  <T extends string>(values: readonly T[], message: string) =>
  (value: unknown): T | null => {
    if (value === null || value === undefined || value === '') return null;
    const known = values.find((v) => v === value);
    if (!known) throw new AppError(message);
    return known;
  };

export const productCondition = oneOf(
  PRODUCT_CONDITIONS,
  'Pick a condition from the list: new, like new, used or damaged.',
);
export const boxCondition = oneOf(
  BOX_CONDITIONS,
  'Pick a box condition from the list: sealed, opened, damaged or no box.',
);

/** The three fields as the API gives them: on a product's page, in the search engines' feed and in the admin's product list. */
export const conditionFields = (
  row: Pick<ProductMetadataRow, 'condition' | 'box_condition' | 'photos_show_box'>,
) => ({
  condition: row.condition ?? null,
  boxCondition: row.box_condition ?? null,
  photosShowBox: row.photos_show_box ?? false,
});
