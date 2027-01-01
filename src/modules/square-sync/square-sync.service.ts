import { inventoryEvents } from '../../common/inventory-events.js';
import { Injectable, Logger, OnModuleDestroy, OnModuleInit } from '@nestjs/common';
import { AppError, errorText } from '../../common/errors.js';
import { Db, type Queryable } from '../../database/db.service.js';
import type { CatalogProductRow } from '../../database/rows.js';
import { SquareHttpClient } from '../../integrations/square/square-http.client.js';
import {
  squareAccessToken,
  squareLocationId,
  squareSyncIntervalMinutes,
  squareSyncRetireMaxRatio,
} from '../../config/square.config.js';
import type { ExternalJson } from '../../common/external-json.js';
import { PhotoCleanupService } from '../catalog/photo-cleanup.service.js';
import { isHiddenFromWebsite } from '../../integrations/square/visibility.js';
import { mapCatalogPage } from './square-sync.mapper.js';
import {
  placeInShop,
  suggestCategory,
  type ShopCategoryRef,
} from '../admin/categories/standard-tree.js';

export interface SyncResult {
  products: number;
  variations: number;
  inventory: number;
  retired: number;
  completedAt: string;
}

const chunks = <T>(values: T[], size = 100) =>
  Array.from({ length: Math.ceil(values.length / size) }, (_, i) =>
    values.slice(i * size, i * size + size),
  );

/** Most of the active Square catalog one sync may retire before we assume Square returned a partial list. */
const retireMaxRatio = () => {
  const ratio = squareSyncRetireMaxRatio();
  return Number.isFinite(ratio) && ratio >= 0 ? ratio : 0.5;
};

/**
 * Mirrors the Square catalog (items, variations, images) and IN_STOCK inventory into Postgres.
 * Square stays the source of truth; storefront-only fields live in product_metadata and are untouched.
 * Each page is written with a handful of set-based statements rather than a query per row.
 */
@Injectable()
export class SquareSyncService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(SquareSyncService.name);
  private running: Promise<SyncResult> | null = null;
  private timer?: NodeJS.Timeout;

  constructor(
    private readonly db: Db,
    private readonly square: SquareHttpClient,
    private readonly photos: PhotoCleanupService,
  ) {}

  onModuleInit() {
    const minutes = squareSyncIntervalMinutes();
    if (minutes > 0) {
      this.timer = setInterval(
        () =>
          void this.run().catch((e) =>
            this.logger.error(`Scheduled Square sync failed: ${e.message}`),
          ),
        minutes * 60_000,
      );
      this.timer.unref();
      this.logger.log(`Square sync scheduled every ${minutes} min.`);
    }
  }

  onModuleDestroy() {
    clearInterval(this.timer);
    clearTimeout(this.requested);
  }

  /** Concurrent callers share the in-flight run instead of starting a second one. */
  run(): Promise<SyncResult> {
    if (!squareAccessToken())
      return Promise.reject(new AppError('Square catalog sync is not configured.', 503));
    this.running ??= this.runOnce().finally(() => {
      this.running = null;
    });
    return this.running;
  }

  private async runOnce(): Promise<SyncResult> {
    const started = Date.now();
    // the database's own clock (synced_at is written with it), to its full precision
    const since = (await this.db.one<{ at: string }>('select now()::text as at'))!.at;
    const categories = await this.categoryNames();
    let cursor: string | undefined;
    let products = 0;
    let hidden = 0;
    let variations = 0;
    const seenItems = new Set<string>();
    const tracked: string[] = [];
    const untracked: string[] = [];
    do {
      const data = await this.square.request('/v2/catalog/search-catalog-items', {
        product_types: ['REGULAR'],
        // left out, Square leaves archived items out, and one we archived (Zero & hide) would look deleted
        archived_state: 'ARCHIVED_STATE_ALL',
        limit: 100,
        ...(cursor ? { cursor } : {}),
      });
      const items: ExternalJson[] = data.items ?? [];
      const images = await this.imageObjects(items);
      const result = await this.db.transaction((tx) =>
        this.upsertPage(tx, items, images, categories),
      );
      products += result.products;
      variations += result.variations;
      for (const item of items) {
        if (item.type !== 'ITEM' || !item.item_data) continue;
        seenItems.add(item.id);
        if (isHiddenFromWebsite(item)) hidden += 1;
      }
      this.collectVariations(items, tracked, untracked);
      cursor = data.cursor;
    } while (cursor);
    const inventory = await this.syncInventory(tracked, untracked);
    // Only a pass that read the whole catalog may retire anything.
    const retired = await this.retireMissing(seenItems, since);
    await this.tidyPhotos();
    this.logger.log(
      `Square sync: ${products} products, ${variations} variations, ${inventory} stock counts, ${retired} retired, ${hidden} hidden from the website in ${Date.now() - started} ms`,
    );
    return { products, variations, inventory, retired, completedAt: new Date().toISOString() };
  }

  /** Sorts the live variations of these items into those Square counts stock for and those it does not. */
  private collectVariations(items: ExternalJson[], tracked: string[], untracked: string[]) {
    for (const item of items) {
      if (item.type !== 'ITEM' || !item.item_data) continue;
      for (const v of item.item_data.variations ?? []) {
        if (v.is_deleted) continue;
        // Square only counts stock for variations with tracking on; an explicit `false` means "sell freely".
        (v.item_variation_data?.track_inventory === false ? untracked : tracked).push(v.id);
      }
    }
  }

  /** Frees the storage of photos left behind by products that were moved into Square. Never fails a sync. */
  private async tidyPhotos() {
    try {
      const removed = await this.photos.purgeReplacedProducts();
      if (removed)
        this.logger.log(`Removed ${removed} leftover photo(s) of products moved into Square.`);
    } catch (error) {
      this.logger.warn(
        `Could not clean up leftover photos (will retry next sync): ${errorText(error)}`,
      );
    }
  }

  /**
   * Brings just these Square items (and their stock) into the database right now, without a full sync.
   * Used right after a product is created in Square, so it shows up immediately.
   */
  async syncItems(itemIds: string[]): Promise<{ products: number; variations: number }> {
    if (!squareAccessToken()) throw new AppError('Square catalog sync is not configured.', 503);
    let products = 0;
    let variations = 0;
    const tracked: string[] = [];
    const untracked: string[] = [];
    const categories = await this.categoryNames();
    for (const batch of chunks(itemIds, 1000)) {
      const data = await this.square.request('/v2/catalog/batch-retrieve', { object_ids: batch });
      const items = ((data.objects ?? []) as ExternalJson[]).filter((o) => o.type === 'ITEM');
      const images = await this.imageObjects(items);
      const result = await this.db.transaction((tx) =>
        this.upsertPage(tx, items, images, categories),
      );
      products += result.products;
      variations += result.variations;
      this.collectVariations(items, tracked, untracked);
    }
    await this.syncInventory(tracked, untracked);
    return { products, variations };
  }

  private requested?: NodeJS.Timeout;

  /**
   * Asks for a full sync soon. Square tells us (a webhook) that something in the catalog changed; a burst of
   * changes becomes one sync, started once things go quiet. If a sync is already running it finishes first,
   * so a change that arrived mid-run is never missed.
   */
  requestSync(delayMs = 20_000) {
    if (this.requested || !squareAccessToken()) return;
    this.requested = setTimeout(() => {
      this.requested = undefined;
      void (async () => {
        await this.running?.catch(() => undefined);
        await this.run();
      })().catch((e: unknown) =>
        this.logger.error(`Requested Square sync failed: ${errorText(e)}`),
      );
    }, delayMs);
    this.requested.unref();
  }

  /**
   * The picture records (with their URLs) for one page of items. Square's item search does not return related
   * objects, only the image ids on each item, so the pictures are looked up here, up to 1,000 ids per request.
   */
  private async imageObjects(items: ExternalJson[]): Promise<ExternalJson[]> {
    const ids = [
      ...new Set(items.flatMap((item) => (item.item_data?.image_ids ?? []) as string[])),
    ];
    const found: ExternalJson[] = [];
    for (const batch of chunks(ids, 1000)) {
      const data = await this.square.request('/v2/catalog/batch-retrieve', { object_ids: batch });
      found.push(...((data.objects ?? []) as ExternalJson[]));
    }
    return found;
  }

  private async categoryNames() {
    const names = new Map<string, string>();
    let cursor: string | undefined;
    do {
      const data = await this.square.request('/v2/catalog/search', {
        object_types: ['CATEGORY'],
        include_deleted_objects: false,
        limit: 100,
        ...(cursor ? { cursor } : {}),
      });
      for (const o of data.objects ?? [])
        if (o.type === 'CATEGORY' && o.category_data?.name) names.set(o.id, o.category_data.name);
      cursor = data.cursor;
    } while (cursor);
    return names;
  }

  private async upsertPage(
    tx: Queryable,
    items: ExternalJson[],
    related: ExternalJson[],
    categories: Map<string, string>,
  ) {
    const { catalogItems, productRows, variationRows, imageRows } = mapCatalogPage(
      items,
      related,
      categories,
    );
    if (!catalogItems.length) return { products: 0, variations: 0 };

    const written = await this.db.many<{
      id: string;
      name: string;
      category: string | null;
      is_new: boolean;
    }>(
      `insert into public.catalog_products (square_item_id, name, description, category, category_ids, default_variation_id, is_active, is_visible, square_updated_at, square_created_at, synced_at)
       select r.id, r.name, r.description, r.category, array(select jsonb_array_elements_text(r.category_ids)), r.default_variation_id, r.active, r.visible, r.updated_at, r.created_at, now()
         from jsonb_to_recordset($1::jsonb) as r(id text, name text, description text, category text, category_ids jsonb, default_variation_id text, active boolean, visible boolean, updated_at timestamptz, created_at timestamptz)
       on conflict (square_item_id) do update set name = excluded.name, description = excluded.description, category = excluded.category,
         category_ids = excluded.category_ids, default_variation_id = excluded.default_variation_id, is_active = excluded.is_active,
         is_visible = excluded.is_visible, square_updated_at = excluded.square_updated_at, synced_at = now(),
         square_created_at = coalesce(public.catalog_products.square_created_at, excluded.square_created_at)
       returning square_item_id as id, name, category, (xmax = 0) as is_new`,
      [JSON.stringify(productRows)],
      tx,
    );
    await this.fileNewProducts(
      tx,
      written.filter((p) => p.is_new),
    );
    if (variationRows.length) {
      await this.db.exec(
        `insert into public.catalog_variations (square_variation_id, square_item_id, name, sku, upc, price_cents, currency, is_sellable, square_updated_at, synced_at)
         select r.id, r.item_id, r.name, r.sku, r.upc, r.price, 'CAD', r.sellable, r.updated_at, now()
           from jsonb_to_recordset($1::jsonb) as r(id text, item_id text, name text, sku text, upc text, price integer, sellable boolean, updated_at timestamptz)
         on conflict (square_variation_id) do update set square_item_id = excluded.square_item_id, name = excluded.name, sku = excluded.sku, upc = excluded.upc,
           price_cents = excluded.price_cents, is_sellable = excluded.is_sellable, square_updated_at = excluded.square_updated_at, synced_at = now()`,
        [JSON.stringify(variationRows)],
        tx,
      );
    }
    // A variation Square no longer lists for an item can't be bought, but stays so old orders keep their reference.
    await this.db.exec(
      `update public.catalog_variations set is_sellable = false, synced_at = now()
        where square_item_id = any($1::text[]) and is_sellable and square_variation_id <> all($2::text[])`,
      [catalogItems.map((i) => i.id), variationRows.map((v) => v.id)],
      tx,
    );
    const before = await this.db.many<{ id: string | null; alt: string | null }>(
      'delete from public.product_images where square_item_id = any($1::text[]) returning square_image_id as id, alt_text as alt',
      [catalogItems.map((i) => i.id)],
      tx,
    );
    // the alt text is the shop's own (Square is not asked for one): a photo Square still has keeps it
    const alts = new Map(before.map((p) => [p.id, p.alt]));
    if (imageRows.size) {
      // one that was hidden and is shown again gets back the words it was hidden with
      const back = await this.db.many<{ id: string; alt: string }>(
        'select image_id as id, alt_text as alt from public.hidden_photos where image_id = any($1::text[]) and alt_text is not null',
        [[...imageRows.values()].map((r) => r.image_id).filter((id) => !alts.has(id))],
        tx,
      );
      for (const p of back) alts.set(p.id, p.alt);
      await this.db.exec(
        `insert into public.product_images (square_item_id, square_image_id, image_url, sort_order, alt_text)
         select r.item_id, r.image_id, r.url, r.sort, r.alt
           from jsonb_to_recordset($1::jsonb) as r(item_id text, image_id text, url text, sort integer, alt text)
         on conflict (square_image_id) do update set square_item_id = excluded.square_item_id, image_url = excluded.image_url, sort_order = excluded.sort_order`,
        [
          JSON.stringify(
            [...imageRows.values()].map((r) => ({ ...r, alt: alts.get(r.image_id) ?? null })),
          ),
        ],
        tx,
      );
    }
    return { products: catalogItems.length, variations: variationRows.length };
  }

  /**
   * Gives a product seen for the first time a shop category, from its name and Square category, so new stock does not
   * arrive unsorted. Only where the rules name a kind the shop has a category for; the rest waits for a person in
   * Admin > Categories > "Sort products…". A product already here is never touched, nor a category a person chose.
   */
  private async fileNewProducts(
    tx: Queryable,
    products: { id: string; name: string; category: string | null }[],
  ) {
    if (!products.length) return;
    const categories = await this.db.many<ShopCategoryRef>(
      'select id, parent_id, name from public.store_categories order by sort_order, name',
      [],
      tx,
    );
    if (!categories.length) return;
    const filed = products.flatMap((p) => {
      const suggestion = suggestCategory(p.name, p.category);
      const place =
        suggestion && placeInShop(suggestion, `${p.name} ${p.category ?? ''}`, categories);
      return place ? [{ id: p.id, category_id: place.id }] : [];
    });
    if (!filed.length) return;
    await this.db.exec(
      `insert into public.product_metadata (square_item_id, category_id)
       select r.id, r.category_id from jsonb_to_recordset($1::jsonb) as r(id text, category_id uuid)
       on conflict (square_item_id) do update set category_id = excluded.category_id
         where public.product_metadata.category_id is null`,
      [JSON.stringify(filed)],
      tx,
    );
    this.logger.log(`Put ${filed.length} of ${products.length} new product(s) in a shop category`);
  }

  private async syncInventory(tracked: string[], untracked: string[]) {
    const locationId = squareLocationId();
    if (!locationId || !(tracked.length + untracked.length)) return 0;
    let synced = 0;
    for (const ids of chunks(untracked)) {
      await this.writeInventory(
        ids.map((id) => ({ id, quantity: null })),
        new Date(),
      );
      synced += ids.length;
    }
    for (const ids of chunks(tracked)) {
      // Stamped with when we started reading, so a sale made while we read still counts as unreflected (see QuoteService.held).
      const readAt = new Date();
      const quantities = new Map<string, number>();
      const countedAt = new Map<string, number>();
      let cursor: string | undefined;
      do {
        const data = await this.square.request('/v2/inventory/counts/batch-retrieve', {
          catalog_object_ids: ids,
          location_ids: [locationId],
          states: ['IN_STOCK'],
          ...(cursor ? { cursor } : {}),
        });
        for (const c of data.counts ?? []) {
          quantities.set(
            c.catalog_object_id,
            (quantities.get(c.catalog_object_id) ?? 0) + Number(c.quantity ?? 0),
          );
          const at = Date.parse(c.calculated_at);
          if (at > (countedAt.get(c.catalog_object_id) ?? 0))
            countedAt.set(c.catalog_object_id, at);
        }
        cursor = data.cursor;
      } while (cursor);
      await this.writeInventory(
        ids.map((id) => {
          const at = countedAt.get(id);
          return {
            id,
            quantity: Math.max(0, quantities.get(id) ?? 0),
            counted_at: at === undefined ? null : new Date(at).toISOString(),
          };
        }),
        readAt,
      );
      synced += ids.length;
    }
    return synced;
  }

  /**
   * Always writes what the sync read. `counted_at` is when Square worked the count out (not when we read it, which can be later than a
   * count still on its way to us), so a webhook with an older count is recognised (WebhooksService.applyInventoryCounts).
   */
  private async writeInventory(
    rows: { id: string; quantity: number | null; counted_at?: string | null }[],
    readAt: Date,
  ) {
    await this.db.exec(
      `insert into public.inventory_snapshots as held (square_variation_id, quantity, square_updated_at, synced_at)
       select r.id, r.quantity, r.counted_at, $2::timestamptz from jsonb_to_recordset($1::jsonb) as r(id text, quantity integer, counted_at timestamptz)
       on conflict (square_variation_id) do update set quantity = excluded.quantity, synced_at = excluded.synced_at,
         square_updated_at = greatest(held.square_updated_at, excluded.square_updated_at)`,
      [JSON.stringify(rows), readAt.toISOString()],
    );
    inventoryEvents.changed(rows.filter((r) => r.quantity !== null).map((r) => r.id));
  }

  /**
   * Hides Square-sourced products that Square no longer returns (deleted there). Hand-entered products are never
   * touched, nor is one written since this pass started (`since`: it was added while we read). Refuses to act on an empty or suspiciously small result, which more likely means a partial read than a purge.
   */
  private async retireMissing(seen: Set<string>, since: string) {
    if (!seen.size) {
      this.logger.warn('Square returned no items; nothing was retired.');
      return 0;
    }
    const active = await this.db.many<
      Pick<CatalogProductRow, 'square_item_id'> & { before: boolean }
    >(
      "select square_item_id, synced_at < $1::timestamptz as before from public.catalog_products where source = 'square' and is_active",
      [since],
    );
    const missing = active
      .filter((r) => r.before && !seen.has(r.square_item_id))
      .map((r) => r.square_item_id);
    if (!missing.length) return 0;
    if (missing.length / active.length > retireMaxRatio()) {
      this.logger.warn(
        `Square sync would retire ${missing.length} of ${active.length} products (limit ${retireMaxRatio() * 100}%); skipped. Raise SQUARE_SYNC_RETIRE_MAX_RATIO if this is intentional.`,
      );
      return 0;
    }
    const retired = await this.db.many(
      `update public.catalog_products set is_active = false, synced_at = now()
        where square_item_id = any($1::text[]) and is_active and synced_at < $2::timestamptz returning square_item_id`,
      [missing, since],
    );
    this.logger.log(`Retired ${retired.length} product(s) deleted in Square.`);
    return retired.length;
  }
}
