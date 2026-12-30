import { OptionalText, Rule, Text } from '../../../../common/validation/decorators.js';
import { orderByDayValue } from '../../../../common/order-by-day.js';
import { positiveInteger } from '../../../../common/validation/rules.js';
import {
  boxCondition,
  productCondition,
  type BoxCondition,
  type ProductCondition,
} from '../../../catalog/product-condition.js';
import { categoryId } from '../../categories/category-id.js';
import { dateOrMonth, imageUrls, priceCents, stock } from './merch-rules.js';

/** A product the shop sells that isn't in Square (convention exclusives, one-offs). */
export class CreateManualProductDto {
  @Text('name', 200)
  name!: string;

  /** Price in cents, above 0. */
  @Rule(priceCents)
  priceCents!: number;

  /** Units in stock; null or blank means not tracked (unlimited). */
  @Rule(stock)
  stockCount: number | null = null;

  /** Up to 8 photo URLs. */
  @Rule((value) => imageUrls(value ?? []))
  imageUrls: string[] = [];

  /** `preorder` needs `orderByDate`; anything else means `auto` (sold from stock). */
  @Rule((v) => (v === 'preorder' ? 'preorder' : 'auto'))
  availability: 'auto' | 'preorder' = 'auto';

  /** The last day to order, a calendar day (YYYY-MM-DD) in shop time (common/order-by-day.ts). */
  @Rule(orderByDayValue)
  orderByDate: string | null = null;

  /** `YYYY-MM`; stored as the first of that month. */
  @Rule((v) => dateOrMonth(v, 'release month'))
  releaseMonth: string | null = null;

  /** A shop category id, or null for none. */
  @Rule(categoryId)
  categoryId: string | null = null;

  @OptionalText(2000)
  description: string | null = null;

  /** Free-text category label (separate from the shop category). */
  @OptionalText(120)
  category: string | null = null;

  @OptionalText(120)
  series: string | null = null;

  /** The maker (Good Smile Company, Banpresto...). */
  @OptionalText(120)
  manufacturer: string | null = null;

  /** The product line ("Relax Time", "Luminasta"). */
  @OptionalText(120)
  productLine: string | null = null;

  /** What kind of product it is ("Prize Figure", "Plush", "Keychain"). */
  @OptionalText(60)
  productType: string | null = null;

  /** The character's name alone ("Rem"), and the version on the box ("Flower Dress"). */
  @OptionalText(120)
  character: string | null = null;

  @OptionalText(80)
  version: string | null = null;

  /** The item's condition (`new`, `like_new`, `used` or `damaged`), or null when not said. */
  @Rule(productCondition)
  condition: ProductCondition | null = null;

  /** Its box: `sealed`, `opened`, `damaged` or `no_box`, or null when not said. */
  @Rule(boxCondition)
  boxCondition: BoxCondition | null = null;

  @OptionalText(20)
  janCode: string | null = null;

  /** The "was" price in cents, shown struck through. */
  @Rule((v) => (v ? priceCents(v) : null))
  compareAtCents: number | null = null;

  @Rule((v) => (v ? positiveInteger(v, 'maxPerCustomer', 1000) : null))
  maxPerCustomer: number | null = null;

  @Rule((v) => v === true)
  isFeatured = false;
}
