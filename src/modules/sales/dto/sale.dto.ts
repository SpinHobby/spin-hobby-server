import { AppError } from '../../../common/errors.js';
import { type MomentEdge, shopMomentIso } from '../../../common/shop-moment.js';
import { Flag, Provided, Rule, Text } from '../../../common/validation/decorators.js';
import { boolValue, optionalString } from '../../../common/validation/rules.js';
import type { SaleScope } from '../sale-price.js';

/** A yes/no field that may be left out (then `fallback`). */
const flagOr = (fallback: boolean, field: string) => (v: unknown) =>
  v === undefined || v === null ? fallback : boolValue(v, field);

const SCOPES: SaleScope[] = ['all', 'section', 'category', 'series', 'products'];
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const percent = (v: unknown) => {
  const n = typeof v === 'number' ? v : Number(v);
  if (!Number.isInteger(n) || n < 1 || n > 90)
    throw new AppError('The percent off is a whole number from 1 to 90.');
  return n;
};
const scope = (v: unknown) => {
  if (SCOPES.includes(v as SaleScope)) return v as SaleScope;
  throw new AppError(`What the sale covers is one of: ${SCOPES.join(', ')}.`);
};
/** An exact ISO time, or a time without a zone read on the shop's clock (Calgary): common/shop-moment.ts. */
const time =
  (field: string, edge: MomentEdge = 'start') =>
  (v: unknown) =>
    shopMomentIso(
      v,
      `${field} must be a date and time: an exact ISO time, or one without a zone such as 2026-12-26T09:00 (Calgary time).`,
      edge,
    );
const categoryId = (v: unknown) => {
  if (v == null || v === '') return null;
  if (typeof v !== 'string' || !UUID.test(v)) throw new AppError('Pick a category.');
  return v.toLowerCase();
};
const productIds = (v: unknown) => {
  if (v == null) return [];
  if (
    !Array.isArray(v) ||
    v.length > 500 ||
    v.some((id) => typeof id !== 'string' || !id.trim() || id.length > 120)
  )
    throw new AppError('Pick at most 500 products.');
  return [...new Set(v.map((id: string) => id.trim()))];
};

/** A new sale, or a preview of one (POST /admin/sales/preview takes the same fields). */
export class CreateSaleDto {
  /** What staff call it ("Boxing Week"); shoppers see the struck-out price, not the name. */
  @Text('name', 80)
  name!: string;

  /** A whole percent off the price, 1 to 90. The cents taken off are rounded down. */
  @Rule(percent)
  percentOff!: number;

  /** What it covers: `all` products, a menu `section`, a shop `category` (with its subcategories), a `series`, or hand-picked `products`. */
  @Rule(scope)
  scope!: SaleScope;

  /** scope `section`: the storefront menu section (figures, plushies, cards, goods, media). */
  @Rule((v) => optionalString(v, 20))
  section: string | null = null;

  /** scope `category`: the shop category's id. */
  @Rule(categoryId)
  categoryId: string | null = null;

  /** scope `series`: the series name. */
  @Rule((v) => optionalString(v, 200))
  series: string | null = null;

  /** scope `products`: item ids, at most 500. */
  @Rule(productIds)
  productIds: string[] = [];

  /** Leave pre-orders at their price (default true). */
  @Rule(flagOr(true, 'excludePreorders'))
  excludePreorders = true;

  /** Leave products that already have their own lower price as they are (default true). */
  @Rule(flagOr(true, 'excludeOwnSale'))
  excludeOwnSale = true;

  /** When it starts (an ISO time; the admin screen sends the shop's time, Calgary). */
  @Rule(time('startsAt'))
  startsAt!: string;

  /** When it ends (not included): after this moment prices are back to normal. */
  @Rule(time('endsAt', 'end'))
  endsAt!: string;
}

/** A change to a sale: only the fields sent change. */
export class UpdateSaleDto {
  @Provided()
  @Text('name', 80)
  name?: string;

  @Provided()
  @Rule(percent)
  percentOff?: number;

  @Provided()
  @Rule(scope)
  scope?: SaleScope;

  @Provided()
  @Rule((v) => optionalString(v, 20))
  section?: string | null;

  @Provided()
  @Rule(categoryId)
  categoryId?: string | null;

  @Provided()
  @Rule((v) => optionalString(v, 200))
  series?: string | null;

  @Provided()
  @Rule(productIds)
  productIds?: string[];

  @Provided()
  @Flag('excludePreorders')
  excludePreorders?: boolean;

  @Provided()
  @Flag('excludeOwnSale')
  excludeOwnSale?: boolean;

  @Provided()
  @Rule(time('startsAt'))
  startsAt?: string;

  @Provided()
  @Rule(time('endsAt', 'end'))
  endsAt?: string;
}
