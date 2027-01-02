import { Injectable } from '@nestjs/common';
import { seriesKey } from '../../../common/series-key.js';
import { Db } from '../../../database/db.service.js';
import { GROUPS } from '../../catalog/catalog.service.js';
import { AdminLog } from '../admin-log.service.js';
import { AdminProductsService } from './admin-products.service.js';
import {
  buildCatalogHealth,
  buildVocabulary,
  type CatalogHealthReport,
  type HealthProduct,
  type KnownSeries,
} from './catalog-health.js';
import type { SeriesChoice } from './dto/apply-series.dto.js';

/** The storefront's category menu sections as one pattern (New, Pre-orders and Sale are not categories, so they are left out). */
const MENU_PATTERN = Object.values(GROUPS)
  .map((g) => g.pattern)
  .filter(Boolean)
  .map((p) => `(${p})`)
  .join('|');

/**
 * Everything on the website that can be bought now or pre-ordered, with what the checks need. A product's menu section is worked out
 * the way the storefront does it (catalog.service.ts GROUPS: the shop category path and the category text, matched by keyword).
 */
const FOR_SALE_SQL = `with recursive cat_paths as (
  select id, name::text as path from public.store_categories where parent_id is null
  union all
  select c.id, cp.path || ' › ' || c.name from public.store_categories c join cat_paths cp on c.parent_id = cp.id
)
select sp.id, sp.name, sp.category, cp.category as square_category, sp.category_id, sp.description, sp.series,
       coalesce(sp.price_cents, 0) as price_cents, sp.stock_count, cardinality(sp.images) as photos,
       coalesce(sp.source, 'square') as source,
       sp.status = 'pre' as preorder,
       -- the barcode and the category path exactly as the feed reads them (CatalogService.feed)
       coalesce(nullif(sp.jan_code, ''), nullif(v.upc, '')) as barcode, sp.manufacturer, sp.condition, sp.box_condition,
       (select path from cat_paths where cat_paths.id = sp.category_id) as category_path,
       (coalesce((select path from cat_paths where cat_paths.id = sp.category_id), '') || ' ' || coalesce(sp.category, '')) ~* $1 as in_menu
  from public.storefront_products sp
  join public.catalog_products cp on cp.square_item_id = sp.id
  left join public.catalog_variations v on v.square_variation_id = sp.variation_id
 where sp.status in ('in', 'low', 'pre')`;

/** Text whose words are right by definition, for spotting misspellings: series names and spellings, shop category names. */
const TRUSTED_TEXT_SQL = `select name as text from public.series
  union all select unnest(aliases) from public.series
  union all select name from public.store_categories`;

/**
 * Admin > Catalog health: what keeps for-sale items from selling, and the one fix this screen makes itself (a suggested series).
 * Staff only. Reading changes nothing; applying series goes through the product update path, so each product gets the usual
 * "product.updated" audit entry, and it only fills a series that is still empty. Square-owned fields are never written here.
 */
@Injectable()
export class CatalogHealthService {
  constructor(
    private readonly db: Db,
    private readonly products: AdminProductsService,
    private readonly log: AdminLog,
  ) {}

  async report(): Promise<CatalogHealthReport> {
    const [rows, series, trusted, names] = await Promise.all([
      this.db.many<{
        id: string;
        name: string;
        category: string | null;
        square_category: string | null;
        category_id: string | null;
        description: string | null;
        series: string | null;
        price_cents: number;
        stock_count: number | null;
        photos: number;
        source: string;
        in_menu: boolean;
        preorder: boolean;
        barcode: string | null;
        manufacturer: string | null;
        condition: string | null;
        box_condition: string | null;
        category_path: string | null;
      }>(FOR_SALE_SQL, [MENU_PATTERN]),
      this.db.many<KnownSeries>('select id, name, aliases from public.series order by lower(name)'),
      this.db.many<{ text: string }>(TRUSTED_TEXT_SQL),
      this.db.many<{ name: string; description: string | null }>(
        'select name, description from public.catalog_products',
      ),
    ]);
    const products: HealthProduct[] = rows.map((r) => ({
      id: r.id,
      name: r.name,
      category: r.category,
      squareCategory: r.square_category,
      categoryId: r.category_id,
      description: r.description,
      series: r.series,
      priceCents: Number(r.price_cents),
      stock: r.stock_count == null ? null : Number(r.stock_count),
      photos: Number(r.photos),
      source: r.source,
      inMenu: r.in_menu,
      preorder: r.preorder,
      barcode: r.barcode,
      manufacturer: r.manufacturer,
      categoryPath: r.category_path,
      condition: r.condition,
      boxCondition: r.box_condition,
    }));
    const vocab = buildVocabulary(
      trusted.map((t) => t.text),
      names.map((n) => n.name),
      names.map((n) => n.description ?? ''),
    );
    return buildCatalogHealth(products, series, vocab);
  }

  /**
   * Gives each ticked product the series shown to staff. A product is skipped (and says why) when it is unknown, already has a
   * series, or the series is not in the list, so a repeated request changes nothing more than the first.
   */
  async applySeries(adminId: string, items: SeriesChoice[]) {
    const [current, list] = await Promise.all([
      this.db.many<{ id: string; series: string | null }>(
        `select c.square_item_id as id, m.series
         from public.catalog_products c
         left join public.product_metadata m on m.square_item_id = c.square_item_id
        where c.square_item_id = any($1::text[])`,
        [items.map((i) => i.id)],
      ),
      // the series list once per request, matched the way SeriesService.find matches a name (spelling, spacing, aliases)
      this.db.many<KnownSeries>('select id, name, aliases from public.series'),
    ]);
    const findSeries = (name: string) => {
      const key = seriesKey(name);
      if (!key) return undefined;
      return list.find(
        (s) => seriesKey(s.name) === key || s.aliases.some((a) => seriesKey(a) === key),
      );
    };
    const byId = new Map(current.map((c) => [c.id, c.series]));
    const changed: { id: string; series: string }[] = [];
    const skipped: { id: string; reason: string }[] = [];
    for (const item of items) {
      if (!byId.has(item.id)) {
        skipped.push({ id: item.id, reason: 'Product not found.' });
        continue;
      }
      if (byId.get(item.id)?.trim()) {
        skipped.push({ id: item.id, reason: 'It already has a series.' });
        continue;
      }
      const known = findSeries(item.series);
      if (!known) {
        skipped.push({ id: item.id, reason: `"${item.series}" is not in the series list.` });
        continue;
      }
      await this.products.updateDetails(adminId, item.id, { series: known.name });
      changed.push({ id: item.id, series: known.name });
    }
    if (changed.length)
      await this.log.write(adminId, 'catalog_health.series_applied', 'catalog-health', {
        count: changed.length,
        ids: changed.map((c) => c.id),
      });
    return { changed, skipped };
  }
}
