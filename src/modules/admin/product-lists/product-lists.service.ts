import { Injectable } from '@nestjs/common';
import { AppError, notFound } from '../../../common/errors.js';
import { likePattern } from '../../../common/validation/rules.js';
import { Db } from '../../../database/db.service.js';
import type { ProductListRow } from '../../../database/rows.js';
import { AdminLog } from '../admin-log.service.js';
import { CATEGORY_PATHS, UUID } from '../products/catalog-search.service.js';
import {
  buildCatalogueXlsx,
  catalogueFileName,
  type CatalogueRow,
  type ThumbnailFetcher,
} from './catalogue-xlsx.js';
import { catalogueThumbnail } from './catalogue-photos.js';
import type { ExportDto, ProductListItemsQuery, SaveListDto } from './dto/product-lists.dto.js';

// Product lists: catalogues for consignment partners. One row per variation that can be sold, of a product that is in
// the catalog (not deleted in Square, not moved into Square). Prices, stock, SKUs and barcodes are always read live, so a
// saved list opened later shows today's figures.

/** The most rows the list screen gets at once. */
export const MAX_ROWS = 3000;

/** Every sellable variation of a listed product, with what the catalogue shows. `where` adds conditions. */
const ROWS = (where = '') => `with recursive ${CATEGORY_PATHS}
  select v.square_variation_id as variation_id, p.square_item_id as item_id, p.name, nullif(btrim(v.name), '') as variation_name,
    (select count(*)::int from public.catalog_variations sv where sv.square_item_id = p.square_item_id and sv.is_sellable) as variation_count,
    m.series, coalesce(sc.name, p.category) as category, v.price_cents, i.quantity as stock,
    nullif(btrim(v.sku), '') as sku, nullif(btrim(v.upc), '') as upc, nullif(btrim(m.jan_code), '') as jan_code,
    (select pi.image_url from public.product_images pi where pi.square_item_id = p.square_item_id order by pi.sort_order, pi.created_at limit 1) as image_url,
    p.source, p.is_visible as visible
  from public.catalog_variations v
  join public.catalog_products p on p.square_item_id = v.square_item_id
  left join public.product_metadata m on m.square_item_id = p.square_item_id
  left join public.store_categories sc on sc.id = m.category_id
  left join public.inventory_snapshots i on i.square_variation_id = v.square_variation_id
  where p.is_active and p.replaced_by is null and v.is_sellable ${where}`;

interface RowQueryResult {
  variation_id: string;
  item_id: string;
  name: string;
  variation_name: string | null;
  variation_count: number;
  series: string | null;
  category: string | null;
  price_cents: number;
  stock: number | null;
  sku: string | null;
  upc: string | null;
  jan_code: string | null;
  image_url: string | null;
  source: 'square' | 'manual';
  visible: boolean;
}

/** One catalogue row as the API gives it. */
export interface ProductListEntry {
  variationId: string;
  itemId: string;
  name: string;
  /** Only when the item has more than one variation to tell apart. */
  variationName: string | null;
  variationCount: number;
  series: string | null;
  category: string | null;
  priceCents: number;
  /** null when Square doesn't count the stock (counted as in stock). */
  stock: number | null;
  sku: string | null;
  upc: string | null;
  imageUrl: string | null;
  source: 'square' | 'manual';
  /** Shown on the website (false after "Zero & hide" or the Hide switch). */
  visible: boolean;
}

const toEntry = (r: RowQueryResult): ProductListEntry => ({
  variationId: r.variation_id,
  itemId: r.item_id,
  name: r.name,
  variationName: r.variation_count > 1 ? r.variation_name : null,
  variationCount: r.variation_count,
  series: r.series,
  category: r.category,
  priceCents: r.price_cents,
  stock: r.stock,
  sku: r.sku,
  // the product's JAN stands in for the barcode only when it can't belong to another variation
  upc: r.upc ?? (r.variation_count === 1 ? r.jan_code : null),
  imageUrl: r.image_url,
  source: r.source,
  visible: r.visible,
});

/** The name a partner reads: the item's, with the variation's when there is more than one. */
export const displayName = (e: Pick<ProductListEntry, 'name' | 'variationName'>) =>
  e.variationName ? `${e.name} – ${e.variationName}` : e.name;

/** The shop's day, YYYY-MM-DD (Toronto time, like the rest of the admin). */
const shopDate = () =>
  new Intl.DateTimeFormat('en-CA', {
    timeZone: 'America/Toronto',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).format(new Date());

interface SavedListSummary {
  id: string;
  name: string;
  partner: string;
  share_percent: number;
  item_count: number;
  updated_at: string;
}

@Injectable()
export class ProductListsService {
  /** Fetches each product photo for the spreadsheet; replaced in tests. */
  thumbnail: ThumbnailFetcher = catalogueThumbnail;

  constructor(
    private readonly db: Db,
    private readonly log: AdminLog,
  ) {}

  /** The rows the list screen shows, sorted by name then variation name (at most MAX_ROWS). */
  async items(query: ProductListItemsQuery) {
    const where: string[] = [];
    const params: unknown[] = [];
    for (const term of (query.q ?? '').trim().split(/\s+/).filter(Boolean).slice(0, 6)) {
      params.push(likePattern(term));
      const n = `$${params.length}`;
      where.push(
        `(p.name ilike ${n} or v.name ilike ${n} or m.series ilike ${n} or v.sku ilike ${n} or v.upc ilike ${n} or m.jan_code ilike ${n})`,
      );
    }
    if (query.categoryId) {
      if (!UUID.test(query.categoryId)) throw new AppError('Invalid category.');
      params.push(query.categoryId);
      where.push(
        `m.category_id in (select id from cat_paths where $${params.length}::uuid = any(lineage))`,
      );
    }
    const inStock = query.inStock ?? 'true';
    if (inStock !== 'true' && inStock !== 'false')
      throw new AppError('inStock must be true or false.');
    // a product whose stock Square doesn't count is treated as in stock
    if (inStock === 'true') where.push('(i.quantity is null or i.quantity > 0)');
    const upc = query.upc || '';
    if (upc !== '' && upc !== 'has' && upc !== 'missing')
      throw new AppError('upc must be has or missing.');
    // the same rule as the UPC column (toEntry): the variation's own UPC, or the product's JAN when it has one variation only
    if (upc) {
      const barcode = `coalesce(nullif(btrim(v.upc), ''), case when (select count(*) from public.catalog_variations sv
        where sv.square_item_id = p.square_item_id and sv.is_sellable) = 1 then nullif(btrim(m.jan_code), '') end)`;
      where.push(`${barcode} is ${upc === 'has' ? 'not null' : 'null'}`);
    }

    const rows = await this.db.many<RowQueryResult>(
      `${ROWS(where.map((w) => `and ${w}`).join(' '))}
       order by lower(p.name), lower(coalesce(v.name, '')), v.square_variation_id limit ${MAX_ROWS + 1}`,
      params,
    );
    return { items: rows.slice(0, MAX_ROWS).map(toEntry), truncated: rows.length > MAX_ROWS };
  }

  /** The live rows for these variations, in the order given; ids no longer listed are left out. */
  async rowsFor(variationIds: string[]): Promise<ProductListEntry[]> {
    if (!variationIds.length) return [];
    const rows = await this.db.many<RowQueryResult>(
      ROWS('and v.square_variation_id = any($1::text[])'),
      [variationIds],
    );
    const byId = new Map(rows.map((r) => [r.variation_id, toEntry(r)]));
    return variationIds.map((id) => byId.get(id)).filter((r): r is ProductListEntry => !!r);
  }

  /** The partner catalogue as an .xlsx file, rows in the order given; `skipped` counts the ids no longer listed. */
  async export(dto: ExportDto): Promise<{ fileName: string; bytes: Buffer; skipped: number }> {
    const entries = await this.rowsFor(dto.variationIds);
    if (!entries.length) throw new AppError('None of these products can be listed.', 404);
    const date = shopDate();
    const rows: CatalogueRow[] = entries.map((e) => ({
      sku: e.sku,
      upc: e.upc,
      name: displayName(e),
      series: e.series,
      category: e.category,
      stock: e.stock,
      priceCents: e.priceCents,
      imageUrl: e.imageUrl,
    }));
    const bytes = await buildCatalogueXlsx(
      rows,
      { partner: dto.partner, sharePercent: dto.sharePercent, date, columns: dto.columns },
      this.thumbnail,
    );
    return {
      fileName: catalogueFileName(dto.partner, date),
      bytes,
      skipped: dto.variationIds.length - entries.length,
    };
  }

  /** Every saved list, most recently changed first. */
  async savedLists() {
    const rows = await this.db.many<SavedListSummary>(
      `select l.id, l.name, l.partner, l.share_percent, l.updated_at,
         (select count(*)::int from public.product_list_items li where li.list_id = l.id) as item_count
         from public.product_lists l order by l.updated_at desc, l.name`,
    );
    return rows.map((r) => ({
      id: r.id,
      name: r.name,
      partner: r.partner,
      sharePercent: r.share_percent,
      itemCount: r.item_count,
      updatedAt: r.updated_at,
    }));
  }

  /** A saved list with today's rows, in its order (out-of-stock ones too), and the ids that can no longer be listed. */
  async savedList(id: string) {
    const list = await this.db.one<ProductListRow>(
      'select * from public.product_lists where id = $1',
      [id],
    );
    if (!list) throw notFound('Product list');
    const items = await this.db.many<{ variation_id: string }>(
      'select variation_id from public.product_list_items where list_id = $1 order by position',
      [id],
    );
    const variationIds = items.map((i) => i.variation_id);
    const rows = await this.rowsFor(variationIds);
    const found = new Set(rows.map((r) => r.variationId));
    return {
      list: this.listView(list, variationIds),
      rows,
      missing: variationIds.filter((v) => !found.has(v)),
    };
  }

  /** Saves a new list (`id` null) or replaces an existing one's name, partner, share and variations. */
  async saveList(adminId: string, id: string | null, dto: SaveListDto) {
    const saved = await this.db.transaction(async (tx) => {
      const list = id
        ? await this.db.one<ProductListRow>(
            `update public.product_lists set name = $2, partner = $3, share_percent = $4 where id = $1 returning *`,
            [id, dto.name, dto.partner, dto.sharePercent],
            tx,
          )
        : await this.db.one<ProductListRow>(
            `insert into public.product_lists (name, partner, share_percent, created_by) values ($1, $2, $3, $4) returning *`,
            [dto.name, dto.partner, dto.sharePercent, adminId],
            tx,
          );
      if (!list) throw notFound('Product list');
      await this.db.exec('delete from public.product_list_items where list_id = $1', [list.id], tx);
      await this.db.exec(
        `insert into public.product_list_items (list_id, variation_id, position)
         select $1, v.id, v.position::int from unnest($2::text[]) with ordinality as v(id, position)`,
        [list.id, dto.variationIds],
        tx,
      );
      await this.log.write(
        adminId,
        'product_list.saved',
        list.id,
        { name: list.name, partner: list.partner, items: dto.variationIds.length, new: !id },
        tx,
      );
      return list;
    });
    return this.listView(saved, dto.variationIds);
  }

  async deleteList(adminId: string, id: string) {
    const gone = await this.db.one<Pick<ProductListRow, 'id' | 'name'>>(
      'delete from public.product_lists where id = $1 returning id, name',
      [id],
    );
    if (!gone) throw notFound('Product list');
    await this.log.write(adminId, 'product_list.deleted', id, { name: gone.name });
  }

  private listView(list: ProductListRow, variationIds: string[]) {
    return {
      id: list.id,
      name: list.name,
      partner: list.partner,
      sharePercent: list.share_percent,
      variationIds,
      updatedAt: list.updated_at,
    };
  }
}
