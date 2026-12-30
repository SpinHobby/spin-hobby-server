import { parcelField } from '../../../shipping/parcel-fields.js';
import { AppError } from '../../../../common/errors.js';
import { orderByDayValue } from '../../../../common/order-by-day.js';
import { Flag, Provided, Rule } from '../../../../common/validation/decorators.js';
import {
  boxCondition,
  productCondition,
  type BoxCondition,
  type ProductCondition,
} from '../../../catalog/product-condition.js';
import { categoryId } from '../../categories/category-id.js';

/** An empty string means "clear this field". */
const blankToNull = (value: unknown) => (value === '' ? null : value);

/** Text-like fields are stored as sent (a blank clears them). */
const clearable = (value: unknown) => blankToNull(value);

const wholeNumber = (field: string) => (value: unknown) => {
  const v = blankToNull(value);
  if (v !== null && (!Number.isInteger(Number(v)) || Number(v) < 0))
    throw new AppError(`Invalid ${field}.`);
  return v;
};

/**
 * The storefront details staff can set on any product, Square-sourced or not (these live in our database,
 * not in Square). Any subset may be sent; fields that aren't sent are left alone, and an empty string clears one.
 * Names match the database columns, so the admin drawer can send them as they are.
 */
export class UpdateProductDto {
  /** `auto` (from stock), `preorder`, `backorder` or `hidden`. */
  @Provided()
  @Rule((value) => {
    const v = blankToNull(value);
    if (v && !['auto', 'preorder', 'backorder', 'hidden'].includes(v as string))
      throw new AppError('Invalid availability.');
    return v;
  })
  availability?: 'auto' | 'preorder' | 'backorder' | 'hidden' | null;

  /** First of the month, e.g. `2027-03-01`. */
  @Provided()
  @Rule(clearable)
  release_month?: string | null;

  /** The last day to order, a calendar day (YYYY-MM-DD) in shop time: orders stop at midnight after it (common/order-by-day.ts). */
  @Provided()
  @Rule(orderByDayValue)
  order_by_date?: string | null;

  @Provided()
  @Rule(clearable)
  series?: string | null;

  @Provided()
  @Rule(clearable)
  character?: string | null;

  @Provided()
  @Rule(clearable)
  manufacturer?: string | null;

  /** The product line ("Relax Time", "Luminasta"); blank clears it. */
  @Provided()
  @Rule((value) => {
    const line = clearable(value);
    if (typeof line === 'string' && line.trim().length > 120)
      throw new AppError('The product line is too long (120 characters at most).');
    return typeof line === 'string' ? line.trim() || null : line;
  })
  product_line?: string | null;

  /** What kind of product it is ("Prize Figure", "Plush", "Keychain"); blank clears it. */
  @Provided()
  @Rule((value) => {
    const kind = clearable(value);
    if (typeof kind === 'string' && kind.trim().length > 60)
      throw new AppError('The product type is too long (60 characters at most).');
    return typeof kind === 'string' ? kind.trim() || null : kind;
  })
  product_type?: string | null;

  /** The version its box names ("Flower Dress", "SUMMER ver."); blank clears it. */
  @Provided()
  @Rule((value) => {
    const version = clearable(value);
    if (typeof version === 'string' && version.trim().length > 80)
      throw new AppError('The version is too long (80 characters at most).');
    return typeof version === 'string' ? version.trim() || null : version;
  })
  product_version?: string | null;

  /** The item's condition (`new`, `like_new`, `used` or `damaged`); blank clears it. */
  @Provided()
  @Rule(productCondition)
  condition?: ProductCondition | null;

  /** Its box: `sealed`, `opened`, `damaged` or `no_box`; blank clears it. */
  @Provided()
  @Rule(boxCondition)
  box_condition?: BoxCondition | null;

  /** The photos show the very box the buyer gets. */
  @Provided()
  @Flag('photos_show_box')
  photos_show_box?: boolean;

  @Provided()
  @Rule(clearable)
  jan_code?: string | null;

  /** This product's packed size (grams, cm) for courier rates, when its category's is wrong for it. Null clears. */
  @Provided()
  @Rule(parcelField('parcel_weight_g'))
  parcel_weight_g?: number | null;

  @Provided()
  @Rule(parcelField('parcel_length_cm'))
  parcel_length_cm?: number | null;

  @Provided()
  @Rule(parcelField('parcel_width_cm'))
  parcel_width_cm?: number | null;

  @Provided()
  @Rule(parcelField('parcel_height_cm'))
  parcel_height_cm?: number | null;

  /** The "was" price in cents, shown struck through. */
  @Provided()
  @Rule(wholeNumber('compare_at_cents'))
  compare_at_cents?: number | null;

  @Provided()
  @Rule(wholeNumber('max_per_customer'))
  max_per_customer?: number | null;

  @Provided()
  @Rule(wholeNumber('deposit_cents'))
  deposit_cents?: number | null;

  /** Only an actual `true` features the product on the homepage. */
  @Provided()
  @Rule((value) => value === true)
  is_featured?: boolean;

  /** Position among featured products. */
  @Provided()
  @Rule(wholeNumber('sort_order'))
  sort_order?: number | null;

  /** A shop category id, or null/blank to remove it from its category. */
  @Provided()
  @Rule((value) => categoryId(blankToNull(value)))
  category_id?: string | null;
}
