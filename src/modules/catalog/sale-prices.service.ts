import { Injectable } from '@nestjs/common';
import { Db } from '../../database/db.service.js';
import { aSaleIsLive, shownPrice, type SaleRow } from '../sales/live-sales.js';

/*
 * A live sale's price wherever the catalog compares prices in SQL: the price range filter, "under $50" in a search, both price
 * sorts, the Sale section and the cart's add-ons.
 *
 * There is still ONE pricing rule (sales/sale-price.ts). The database never works a sale price out for itself: while a sale is
 * live, the products' pricing facts are read in one query, each one is priced by shownPrice(), the very call that gives the
 * price every product in the answer carries, and the prices that differ go to the query as one JSON parameter
 * ({"<item id>": <cents>}). The SQL then reads `coalesce((<that>::jsonb ->> sp.id)::int, sp.price_cents)` where it read
 * `price_cents`. So the rounding, the best of overlapping sales and the exclusions (pre-orders, products with their own sale
 * price) are the same by construction, not by keeping two copies in step.
 *
 * With the server's SALE_EVENTS switch off, or no sale running, nothing is read and the catalog's SQL is exactly what it was.
 */

/** What a sale price is worked out from, for every product the storefront shows (the fields live-sales.ts's SaleRow names). */
const PRICING_FACTS_SQL = `select id, price_cents, compare_at_cents, status, series, category, category_id
  from public.storefront_products where price_cents > 0`;

/** The products a live sale lowers right now, with what they sell at: the JSON a query compares by. */
export interface SalePrices {
  /** {"<item id>": <cents>}, for one `$n::jsonb` parameter. */
  json: string;
  /** How many products it prices. */
  count: number;
}

/** The price a product sells at right now in SQL: the live sale's when the JSON parameter `param` names it, else its own. */
export const salePriceSql = (param: string, alias = 'sp') =>
  `coalesce((${param}::jsonb ->> ${alias}.id)::int, ${alias}.price_cents)`;

/** Whether the JSON parameter `param` names the product: a live sale lowers it. */
export const onSaleSql = (param: string, alias = 'sp') =>
  `(${param}::jsonb ->> ${alias}.id) is not null`;

@Injectable()
export class SalePricesService {
  constructor(private readonly db: Db) {}

  /** The live sales' prices now, or null while no sale lowers any price (then a query keeps its own SQL). One query, never one per product. */
  async current(): Promise<SalePrices | null> {
    if (!aSaleIsLive()) return null;
    const rows = await this.db.many<SaleRow>(PRICING_FACTS_SQL);
    const prices: Record<string, number> = {};
    let count = 0;
    for (const row of rows) {
      const shown = shownPrice(row);
      // saleEndsAt is there exactly when a live sale prices the product (the same products as liveSaleIds())
      if (shown.saleEndsAt == null) continue;
      prices[row.id] = shown.priceCents;
      count += 1;
    }
    return count ? { json: JSON.stringify(prices), count } : null;
  }
}
