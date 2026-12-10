import { IsIn, IsOptional, Matches } from 'class-validator';

/**
 * The filters, sort and paging of a product list. Every field is optional and lenient on purpose: a bad
 * number or an unknown sort falls back to the default instead of failing the page (CatalogService decides).
 */
export class ProductQuery {
  /** Page size, 1 to 60 (default 24). */
  @IsOptional()
  limit?: string | null;

  /** Where to continue from: the `cursor` of the previous page. */
  @IsOptional()
  cursor?: string | null;

  /** Square category name. */
  @IsOptional()
  category?: string | null;

  /** Comma-separated statuses: `in`, `low`, `out`, `pre`, `closed`. */
  @IsOptional()
  status?: string | null;

  /** `featured`, `new`, `release`, `price_asc`, `price_desc`, `pop` or `variety` (one item of every series in turn, kinds mixed, buyable first, sold out last). */
  @IsOptional()
  sort?: string | null;

  /** Lowest price in dollars. */
  @IsOptional()
  min?: string | null;

  /** Highest price in dollars (exclusive). */
  @IsOptional()
  max?: string | null;

  /** Search text: name, series, character, JAN code or category. */
  @IsOptional()
  q?: string | null;

  /** Shop category id: matches the category and everything beneath it. */
  @IsOptional()
  categoryId?: string | null;

  /** Storefront menu section: `new`, `preorders`, `sale`, `figures`, `plushies`, `cards`, `goods` or `media`. */
  @IsOptional()
  group?: string | null;

  /** A series by its address form (`re-zero` for "Re:Zero"): the storefront's /series/<slug> pages. */
  @IsOptional()
  series?: string | null;

  /** Comma-separated product ids (e.g. the shopper's wishlist). */
  @IsOptional()
  ids?: string | null;

  /**
   * `true` keeps only what a shopper can buy now: priced above zero, with a photo, in stock or low (pre-orders are not included).
   * Combines with the other filters. `false` or left out: no such filter.
   */
  @IsOptional()
  @IsIn(['true', 'false'], { message: 'buyable must be true or false.' })
  buyable?: string | null;

  /**
   * A whole number of days, 1 to 60: keeps only products first added within that many days (the storefront's `created_at`, which is
   * Square's first-made date, kept through restocks and re-syncs). Combines with the other filters. Left out: no such filter.
   */
  @IsOptional()
  @Matches(/^([1-9]|[1-5][0-9]|60)$/, { message: 'since must be a whole number of days, 1 to 60.' })
  since?: string | null;
}
