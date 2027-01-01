import { shopWallSql } from '../../../common/shop-time.js';
import { Injectable } from '@nestjs/common';
import { AppError } from '../../../common/errors.js';
import { likePattern } from '../../../common/validation/rules.js';
import { Db } from '../../../database/db.service.js';
import { FRONT_PAGE_SLOTS } from '../../catalog/front-page.js';
import { photoLocation } from '../../catalog/photo-location.js';
import { conditionFields } from '../../catalog/product-condition.js';
import { RESERVED_PREORDER } from '../../orders/reserved-preorder.js';
import type { SizeColumns } from '../../shipping/packed-size.js';
import type {
  CatalogProductRow,
  CatalogVariationRow,
  InventorySnapshotRow,
  ProductImageRow,
  ProductMetadataRow,
} from '../../../database/rows.js';
import type { CatalogSearchQuery } from './dto/catalog-search.query.dto.js';

// The building blocks of the admin catalog search: the states an item can be in, the sortable columns and the SQL that
// turns the catalog tables into one flat row per item. CatalogSearchService (below) adds the filters, sorting and paging.

/**
 * What an admin sees an item as. Unlike the storefront view this covers every catalog row:
 *  retired     deleted in Square (kept so old orders still resolve)
 *  hidden      hidden by staff, or not visible
 *  unavailable can't be bought: no sellable default variation
 *  otherwise   the storefront status: in, low, out, pre, closed
 */
export const ADMIN_STATES = [
  'in',
  'low',
  'out',
  'pre',
  'closed',
  'unavailable',
  'hidden',
  'retired',
] as const;
export type AdminState = (typeof ADMIN_STATES)[number];

export const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
export const flag = (v: string | null | undefined) => v === '1' || v === 'true';

/** Sort keys the admin table offers, mapped to a column expression of the `items` CTE. */
export const SORTS: Record<string, string> = {
  name: 'lower(name)',
  price: 'price_cents',
  stock: 'stock_count',
  category: 'lower(category)',
  status: `array_position(array['in','low','out','pre','closed','unavailable','hidden','retired'], state)`,
  updated: 'coalesce(square_updated_at, updated_at)',
  /** Added: Square's date, or ours for a product Square doesn't know (the date the list shows). */
  created: 'created_at',
  /** Added to our database: the first sync, or the day it was entered here. */
  added_here: 'added_here_at',
  front: 'front_rank',
  release: 'order_by_date',
  alerts: 'alerts_waiting',
};

// Full "Parent › Child" path for every shop category, so a category filter can match a whole branch.
export const CATEGORY_PATHS = `cat_paths as (
  select id, name::text as path, array[id] as lineage from public.store_categories where parent_id is null
  union all
  select c.id, cp.path || ' › ' || c.name, cp.lineage || c.id from public.store_categories c join cat_paths cp on c.parent_id = cp.id
)`;

// One row per catalog item (default variation's price and stock), whatever its visibility.
export const ITEMS = `with recursive ${CATEGORY_PATHS},
items as (
  select
    p.square_item_id as id, p.default_variation_id as variation_id, p.name, p.description, p.source,
    p.is_active, p.is_visible, p.replaced_by, coalesce(p.square_created_at, p.created_at) as created_at, p.square_created_at, p.created_at as added_here_at, p.updated_at, p.synced_at, p.square_updated_at,
    v.price_cents, v.sku, coalesce(v.is_sellable, false) as sellable,
    coalesce(m.availability, 'auto') as availability, m.series, m.series_id, m.character, m.manufacturer, m.product_line, m.product_type, m.product_version, coalesce(m.jan_code, v.upc) as jan_code,
    m.condition, m.box_condition, coalesce(m.photos_show_box, false) as photos_show_box,
    m.compare_at_cents, m.order_by_date, m.release_month, m.max_per_customer,
    m.parcel_weight_g, m.parcel_length_cm, m.parcel_width_cm, m.parcel_height_cm,
    coalesce(m.is_featured, false) as is_featured, coalesce(m.sort_order, 0) as sort_order, m.category_id,
    coalesce(sc.name, p.category) as category,
    i.quantity as stock_count,
    stats.rank,
    public.product_status(coalesce(m.availability, 'auto'), m.order_by_date, i.quantity, s.low_stock_threshold) as status,
    (select count(*)::int from public.catalog_variations cv where cv.square_item_id = p.square_item_id) as variation_count,
    (select count(*)::int from public.stock_alerts a join public.catalog_variations av on av.square_variation_id = a.square_variation_id
      where av.square_item_id = p.square_item_id and a.notified_at is null) as alerts_waiting,
    exists (select 1 from public.product_images pi where pi.square_item_id = p.square_item_id) as has_photo,
    case when coalesce(m.is_featured, false) and p.is_active and p.is_visible and coalesce(m.availability, 'auto') <> 'hidden' and coalesce(v.is_sellable, false)
      then row_number() over (
        partition by (coalesce(m.is_featured, false) and p.is_active and p.is_visible and coalesce(m.availability, 'auto') <> 'hidden' and coalesce(v.is_sellable, false))
        order by coalesce(m.sort_order, 0), p.square_item_id)
    end::int as front_rank,
    case
      when not p.is_active then 'retired'
      when not p.is_visible or coalesce(m.availability, 'auto') = 'hidden' then 'hidden'
      when v.square_variation_id is null or not v.is_sellable then 'unavailable'
      else public.product_status(coalesce(m.availability, 'auto'), m.order_by_date, i.quantity, s.low_stock_threshold)
    end as state
  from public.catalog_products p
  left join public.catalog_variations v on v.square_variation_id = p.default_variation_id
  left join public.product_metadata m on m.square_item_id = p.square_item_id
  left join public.store_categories sc on sc.id = m.category_id
  left join public.inventory_snapshots i on i.square_variation_id = v.square_variation_id
  left join public.sales_stats stats on stats.square_item_id = p.square_item_id
  cross join public.store_settings s
)`;

/** One row of the `items` CTE above: a catalog item with its default variation's price and stock. */
export type ItemRow = Pick<
  CatalogProductRow,
  | 'name'
  | 'description'
  | 'source'
  | 'is_active'
  | 'is_visible'
  | 'replaced_by'
  | 'created_at'
  | 'updated_at'
  | 'synced_at'
  | 'square_updated_at'
  | 'square_created_at'
> &
  Pick<
    ProductMetadataRow,
    | 'series'
    | 'series_id'
    | 'character'
    | 'manufacturer'
    | 'product_line'
    | 'product_type'
    | 'product_version'
    | 'condition'
    | 'box_condition'
    | 'photos_show_box'
    | 'jan_code'
    | 'compare_at_cents'
    | 'order_by_date'
    | 'release_month'
    | 'max_per_customer'
    | 'is_featured'
    | 'sort_order'
    | 'category_id'
  > &
  SizeColumns &
  Pick<CatalogVariationRow, 'price_cents' | 'sku'> & {
    id: string;
    variation_id: string | null;
    sellable: boolean;
    availability: ProductMetadataRow['availability'];
    category: string | null;
    stock_count: InventorySnapshotRow['quantity'];
    rank: number | null;
    /** Position on the homepage (1 = first) for a featured product that shoppers can see, otherwise null. */
    front_rank: number | null;
    status: string;
    state: AdminState;
    variation_count: number;
    alerts_waiting: number;
    has_photo: boolean;
    /** When the product reached our database (`created_at` above is Square's date when known). */
    added_here_at: string;
  };

/** A variation as listed under its item (`catalog_variations` plus its stock). */
export type VariationListRow = Pick<
  CatalogVariationRow,
  'square_item_id' | 'square_variation_id' | 'name' | 'sku' | 'price_cents' | 'is_sellable'
> & { quantity: InventorySnapshotRow['quantity'] };

/** The most products "select all" picks at once. */
export const MAX_IDS = 500;
/** The most products one page of the admin list shows (its "Per page" goes up to this). */
export const MAX_PAGE = 500;

/** Admin catalog search: every item Square (or staff) put in the catalog, with search, filters, sorting and paging. */
@Injectable()
export class CatalogSearchService {
  constructor(private readonly db: Db) {}

  async search(query: CatalogSearchQuery) {
    const limit = Math.min(Math.max(Number(query.limit ?? 50) || 50, 1), MAX_PAGE);
    const offset = Math.max(Number(query.cursor ?? 0) || 0, 0);
    const { filter, params, order } = this.filters(query);

    const [rows, count] = await Promise.all([
      this.db.many<ItemRow>(
        `${ITEMS} select * from items ${filter} order by ${order} limit ${limit} offset ${offset}`,
        params,
      ),
      this.db.one<{ total: number }>(
        `${ITEMS} select count(*)::int as total from items ${filter}`,
        params,
      ),
    ]);
    const total = count?.total ?? 0;
    const next = offset + rows.length;
    return {
      items: await this.decorate(rows),
      total,
      frontPageSlots: FRONT_PAGE_SLOTS,
      ...(next < total ? { cursor: String(next) } : {}),
    };
  }

  /** The ids of every product matching the filters (up to `MAX_IDS`), in list order: "select all" across pages. */
  async ids(query: CatalogSearchQuery) {
    const { filter, params, order } = this.filters(query);
    const rows = await this.db.many<{ id: string }>(
      `${ITEMS} select id from items ${filter} order by ${order} limit ${MAX_IDS + 1}`,
      params,
    );
    return {
      ids: rows.slice(0, MAX_IDS).map((r) => r.id),
      truncated: rows.length > MAX_IDS,
    };
  }

  /** The WHERE clause, its parameters and the ORDER BY for the search, filters and sort in `query`. */
  private filters(query: CatalogSearchQuery) {
    // A product that was moved into Square keeps its old row (past orders, a safe retry) but is not listed twice.
    const where: string[] = ['replaced_by is null'];
    const params: unknown[] = [];
    const add = (clause: (n: string) => string, value: unknown) => {
      params.push(value);
      where.push(clause(`$${params.length}`));
    };

    // Every word must match somewhere: name, series, character, maker, JAN, category, SKU or a Square id.
    for (const term of (query.q ?? '').trim().split(/\s+/).filter(Boolean).slice(0, 6)) {
      params.push(likePattern(term), term);
      const like = `$${params.length - 1}`,
        exact = `$${params.length}`;
      where.push(`(name ilike ${like} or series ilike ${like} or character ilike ${like} or manufacturer ilike ${like} or product_line ilike ${like} or jan_code ilike ${like}
        or category ilike ${like} or id = ${exact} or variation_id = ${exact}
        or exists (select 1 from public.catalog_variations cv where cv.square_item_id = items.id
                    and (cv.sku ilike ${like} or cv.name ilike ${like} or cv.square_variation_id = ${exact})))`);
    }

    const states = (query.status ?? '')
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean);
    for (const s of states)
      if (!(ADMIN_STATES as readonly string[]).includes(s))
        throw new AppError(`Unknown status "${s}".`);
    if (states.length) add((n) => `state = any(${n}::text[])`, states);

    if (query.source) {
      if (query.source !== 'square' && query.source !== 'manual')
        throw new AppError('Source must be square or manual.');
      add((n) => `source = ${n}`, query.source);
    }
    if (query.categoryId) {
      if (query.categoryId === 'none') where.push('category_id is null');
      else if (UUID.test(query.categoryId))
        add(
          (n) => `category_id in (select id from cat_paths where ${n}::uuid = any(lineage))`,
          query.categoryId,
        );
      else throw new AppError('Invalid category.');
    }
    if (query.seriesId) {
      if (query.seriesId === 'none') where.push('series_id is null');
      else if (UUID.test(query.seriesId)) add((n) => `series_id = ${n}::uuid`, query.seriesId);
      else throw new AppError('Invalid series.');
    }
    if (flag(query.featured)) where.push('is_featured');
    if (flag(query.alerts)) where.push('alerts_waiting > 0');
    if (flag(query.noPhoto)) where.push('not has_photo');
    // Added, or changed (in Square, or here for a hand-entered product), in the last N hours.
    if (query.changedWithin != null && query.changedWithin !== '') {
      const hours = Number(query.changedWithin);
      if (!Number.isInteger(hours) || hours < 1 || hours > 24 * 90)
        throw new AppError('changedWithin must be a number of hours (1 to 2160).');
      add(
        (n) =>
          `greatest(created_at, coalesce(square_updated_at, updated_at)) >= now() - make_interval(hours => ${n}::int)`,
        hours,
      );
    }
    // Added between two days (YYYY-MM-DD, both included, in the shop's time zone), by Square's date or ours.
    const addedBy = query.addedBy || 'square';
    if (addedBy !== 'square' && addedBy !== 'here')
      throw new AppError('addedBy must be square or here.');
    const addedColumn = addedBy === 'square' ? 'created_at' : 'added_here_at';
    for (const [key, op] of [
      ['addedFrom', '>='],
      ['addedTo', '<='],
    ] as const) {
      const day = query[key];
      if (day == null || day === '') continue;
      if (!/^\d{4}-\d{2}-\d{2}$/.test(day) || Number.isNaN(Date.parse(day)))
        throw new AppError(`${key} must be a date (YYYY-MM-DD).`);
      add((n) => `${shopWallSql(addedColumn)}::date ${op} ${n}::date`, day);
    }
    for (const [key, op] of [
      ['min', '>='],
      ['max', '<='],
    ] as const) {
      const raw = query[key];
      if (raw == null || raw === '') continue;
      const dollars = Number(raw);
      if (!Number.isFinite(dollars) || dollars < 0) throw new AppError(`Invalid ${key} price.`);
      add((n) => `price_cents ${op} ${n}`, Math.round(dollars * 100));
    }

    const sortKey = query.sort ?? 'created';
    if (!SORTS[sortKey]) throw new AppError(`Unknown sort "${sortKey}".`);
    // Text sorts read A→Z by default; dates, prices and counts read biggest/newest first.
    const dir =
      query.dir ??
      (sortKey === 'name' || sortKey === 'category' || sortKey === 'front' ? 'asc' : 'desc');
    if (dir !== 'asc' && dir !== 'desc') throw new AppError('dir must be asc or desc.');
    const filter = where.length ? `where ${where.join(' and ')}` : '';
    return { filter, params, order: `${SORTS[sortKey]} ${dir} nulls last, lower(name), id` };
  }

  /** Totals for the filter chips, over the whole catalog (not the current filters). */
  async counts() {
    const row = await this.db.one<Record<string, number | string | null>>(
      `${ITEMS} select count(*)::int as total,
         ${ADMIN_STATES.map((s) => `count(*) filter (where state = '${s}')::int as "${s}"`).join(', ')},
         count(*) filter (where source = 'manual')::int as manual,
         count(*) filter (where source = 'square')::int as square,
         count(*) filter (where is_featured)::int as featured,
         count(*) filter (where alerts_waiting > 0)::int as alerts,
         count(*) filter (where not has_photo)::int as no_photo,
         max(synced_at) filter (where source = 'square') as last_synced_at
       from items where replaced_by is null`,
    );
    return {
      total: row?.total ?? 0,
      states: Object.fromEntries(ADMIN_STATES.map((s) => [s, Number(row?.[s] ?? 0)])),
      manual: row?.manual ?? 0,
      square: row?.square ?? 0,
      featured: row?.featured ?? 0,
      alerts: row?.alerts ?? 0,
      noPhoto: row?.no_photo ?? 0,
      lastSyncedAt: row?.last_synced_at ?? null,
    };
  }

  /** Adds the per-item lists (photos, variations) for just the rows on this page and maps to the API shape. */
  private async decorate(rows: ItemRow[]) {
    if (!rows.length) return [];
    const ids = rows.map((r) => r.id);
    const manualIds = rows.filter((r) => r.source === 'manual').map((r) => r.id);
    const [images, variations, reserved] = await Promise.all([
      this.db.many<Pick<ProductImageRow, 'square_item_id' | 'image_url'>>(
        'select square_item_id, image_url from public.product_images where square_item_id = any($1::text[]) order by sort_order',
        [ids],
      ),
      this.db.many<VariationListRow>(
        `select cv.square_item_id, cv.square_variation_id, cv.name, cv.sku, cv.price_cents, cv.is_sellable, i.quantity
           from public.catalog_variations cv left join public.inventory_snapshots i on i.square_variation_id = cv.square_variation_id
          where cv.square_item_id = any($1::text[]) order by cv.created_at, cv.square_variation_id`,
        [ids],
      ),
      manualIds.length
        ? this.db.many<{ id: string; units: number }>(
            `select oi.square_item_id as id, sum(oi.quantity)::int as units
               from public.order_items oi join public.orders o on o.id = oi.order_id
              where oi.square_item_id = any($1::text[]) and ${RESERVED_PREORDER} group by 1`,
            [manualIds],
          )
        : [],
    ]);
    const reservedByItem = new Map(reserved.map((r) => [r.id, Number(r.units)]));
    const photosByItem = new Map<string, string[]>();
    for (const r of images)
      photosByItem.set(r.square_item_id, [
        ...(photosByItem.get(r.square_item_id) ?? []),
        r.image_url,
      ]);
    const variationsByItem = new Map<string, VariationListRow[]>();
    for (const v of variations)
      variationsByItem.set(v.square_item_id, [
        ...(variationsByItem.get(v.square_item_id) ?? []),
        v,
      ]);

    return rows.map((r) => ({
      id: r.id,
      variationId: r.variation_id,
      name: r.name,
      description: r.description,
      series: r.series,
      seriesId: r.series_id,
      character: r.character,
      manufacturer: r.manufacturer,
      productLine: r.product_line ?? null,
      productType: r.product_type ?? null,
      version: r.product_version ?? null,
      ...conditionFields(r),
      category: r.category,
      categoryId: r.category_id ?? null,
      images: photosByItem.get(r.id) ?? [],
      // Where the first photo is kept: Square, our own storage, somewhere else, or nowhere.
      photoSource: photoLocation(photosByItem.get(r.id)?.[0]),
      // Set on a hand-entered product that was moved into Square: the id of its Square replacement.
      replacedBy: r.replaced_by,
      priceCents: r.price_cents,
      compareAtCents: r.compare_at_cents,
      currency: 'CAD',
      status: r.status,
      state: r.state,
      stockCount: r.stock_count,
      // Hand-entered products: paid pre-orders still to be sent, which the shop keeps back from the count (QuoteService.held).
      reservedPreorders: reservedByItem.get(r.id) ?? 0,
      releaseMonth: r.release_month,
      orderByDate: r.order_by_date,
      rank: r.rank,
      maxPerCustomer: r.max_per_customer,
      // Its own packed size (grams, cm) for courier rates; null where its category's or the shop's is used.
      parcelWeightG: r.parcel_weight_g,
      parcelLengthCm: r.parcel_length_cm,
      parcelWidthCm: r.parcel_width_cm,
      parcelHeightCm: r.parcel_height_cm,
      createdAt: r.created_at,
      squareCreatedAt: r.square_created_at,
      addedHereAt: r.added_here_at,
      janCode: r.jan_code,
      availability: r.availability,
      isFeatured: r.is_featured,
      sortOrder: r.sort_order,
      frontPage: r.front_rank,
      source: r.source,
      alertsWaiting: r.alerts_waiting,
      // Admin-only: how Square (or staff) last touched it, and what can actually be bought.
      isActive: r.is_active,
      isVisible: r.is_visible,
      sellable: r.sellable,
      sku: r.sku,
      variationCount: r.variation_count,
      // Default variation first, then the rest in the order they were created (a stable sort keeps that order).
      variations: (variationsByItem.get(r.id) ?? [])
        .map((v) => ({
          id: v.square_variation_id,
          name: v.name,
          sku: v.sku,
          priceCents: v.price_cents,
          sellable: v.is_sellable,
          stockCount: v.quantity,
          isDefault: v.square_variation_id === r.variation_id,
        }))
        .sort((a, b) => Number(b.isDefault) - Number(a.isDefault)),
      updatedAt: r.square_updated_at ?? r.updated_at,
      syncedAt: r.synced_at,
    }));
  }
}
