import { Injectable, Logger } from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import { AppError, errorText, notFound } from '../../../common/errors.js';
import { inventoryEvents } from '../../../common/inventory-events.js';
import type { PhotoSide } from '../../../common/photo-side.js';
import { Db } from '../../../database/db.service.js';
import { squareAccessToken, squareLocationId } from '../../../config/square.config.js';
import { SquareCatalogClient } from '../../../integrations/square/square-catalog.client.js';
import { StorageService } from '../../../integrations/storage/storage.service.js';
import { lockStock } from '../../orders/lock-stock.js';
import { cropToArtworkRegion } from '../../cashier/image-processing.js';
import { SquareSyncService } from '../../square-sync/square-sync.service.js';
import { StoreService } from '../../store/store.service.js';
import { AdminLog } from '../admin-log.service.js';
import { SeriesService } from '../series/series.service.js';
import { downloadPhoto } from './download-photo.js';
import type { QuickAddDto } from './dto/quick-add.dto.js';

/** Square's own message, shown instead of a generic server error. */
function fromSquare(error: unknown): never {
  if (error instanceof AppError) throw error;
  throw new AppError(`Square said: ${errorText(error)}`, 502);
}

/**
 * Entered with "Don't track stock": always available, so Square must not count it. A pre-order with no stock typed stays counted: once it
 * is out, it is an ordinary product again and must not be endless.
 */
const notCounted = (dto: QuickAddDto) => dto.stockCount == null && dto.availability !== 'preorder';

export interface ExistingProduct {
  id: string;
  name: string;
  source: 'square' | 'manual';
  stockCount: number | null;
  isActive: boolean;
}

/**
 * Adding a product the new way: it is created in Square (name, description, price, barcode, category, polished
 * photos, starting stock), brought into our database straight away, and given its storefront details. If any
 * step fails the Square copy is removed again, so a failed add leaves nothing behind.
 */
@Injectable()
export class QuickAddService {
  private readonly logger = new Logger(QuickAddService.name);

  constructor(
    private readonly db: Db,
    private readonly square: SquareCatalogClient,
    private readonly sync: SquareSyncService,
    private readonly storage: StorageService,
    private readonly log: AdminLog,
    private readonly series: SeriesService,
    private readonly store: StoreService,
  ) {}

  /** The product that already carries this barcode (in Square's data or in our own JAN field), if any. */
  async findByBarcode(code: string): Promise<ExistingProduct | null> {
    const row = await this.db.one<{
      id: string;
      name: string;
      source: 'square' | 'manual';
      stock: number | null;
      is_active: boolean;
    }>(
      `select p.square_item_id as id, p.name, p.source, p.is_active, i.quantity as stock
         from public.catalog_products p
         left join public.catalog_variations v on v.square_variation_id = p.default_variation_id
         left join public.inventory_snapshots i on i.square_variation_id = v.square_variation_id
         left join public.product_metadata m on m.square_item_id = p.square_item_id
        where p.replaced_by is null and (v.upc = $1 or m.jan_code = $1)
        order by p.is_active desc, p.created_at limit 1`,
      [code],
    );
    return row
      ? {
          id: row.id,
          name: row.name,
          source: row.source,
          stockCount: row.stock,
          isActive: row.is_active,
        }
      : null;
  }

  /**
   * Adds units to the stock of something already listed: in Square, or in our database for a product kept only there. Returns the new count.
   * `once` names this one addition: trying it again with the same name (after an error, or an answer that never came) counts once.
   */
  async addStock(
    adminId: string,
    itemId: string,
    quantity: number,
    once: string = randomUUID(),
  ): Promise<number> {
    const product = await this.db.one<{
      source: string;
      variation_id: string | null;
      untracked: boolean;
    }>(
      `select p.source, p.default_variation_id as variation_id,
              i.square_variation_id is not null and i.quantity is null as untracked
         from public.catalog_products p
         left join public.inventory_snapshots i on i.square_variation_id = p.default_variation_id
        where p.square_item_id = $1`,
      [itemId],
    );
    if (!product) throw notFound('Product');
    if (product.source === 'manual' && product.variation_id)
      return this.addHere(adminId, itemId, product.variation_id, quantity, once);
    if (product.source !== 'square' || !product.variation_id)
      throw new AppError('This product cannot be restocked here. Edit it in its drawer.');
    const next = product.untracked
      ? await this.firstCount(itemId, product.variation_id, quantity)
      : await this.addInSquare(adminId, itemId, product.variation_id, quantity, once);
    await this.log.write(adminId, 'product.stock_added', itemId, { quantity, next });
    return next;
  }

  /** Adds the units to our own count, unless this addition is already in the admin log, written together with it. */
  private addHere(
    adminId: string,
    itemId: string,
    variationId: string,
    quantity: number,
    once: string,
  ): Promise<number> {
    return this.db.transaction(async (tx) => {
      await lockStock(this.db, [variationId], tx); // the same press sent twice takes turns
      const done = await this.db.one<{ quantity: number | null }>(
        `select (select quantity from public.inventory_snapshots where square_variation_id = $3) as quantity
           from public.admin_logs
          where action = 'product.stock_added' and target = $1 and data @> $2::jsonb limit 1`,
        [itemId, JSON.stringify({ once, quantity }), variationId],
        tx,
      );
      if (done) return done.quantity ?? 0;
      const row = await this.db.one<{ quantity: number }>(
        `insert into public.inventory_snapshots (square_variation_id, quantity, synced_at) values ($1, $2, now())
         on conflict (square_variation_id) do update set quantity = coalesce(inventory_snapshots.quantity, 0) + excluded.quantity, synced_at = now()
         returning quantity`,
        [variationId, quantity],
        tx,
      );
      const next = row!.quantity;
      await this.log.write(adminId, 'product.stock_added', itemId, { quantity, next, once }, tx);
      return next;
    });
  }

  /** Square keeps no count of it yet: it gets one, what it reports (normally nothing) and the new units. */
  private async firstCount(itemId: string, variationId: string, quantity: number) {
    const counts = await this.square.getInventoryCounts([variationId]).catch(fromSquare);
    const next = (counts[variationId] ?? 0) + quantity;
    await this.square.setInitialInventoryCount(variationId, next).catch(fromSquare);
    await this.copyAfterAdding(itemId, variationId);
    await this.keepStock(variationId, next);
    return next;
  }

  /** Adds the units to Square's own count (not a new absolute count, so a sale at the same moment stays counted). */
  private async addInSquare(
    adminId: string,
    itemId: string,
    variationId: string,
    quantity: number,
    once: string,
  ) {
    const { at, again } = await this.additionTime(adminId, itemId, quantity, once);
    const counted = await this.square
      .adjustStock(variationId, quantity, `spin-hobby-add-${once}-${Date.parse(at)}`, at)
      .catch(fromSquare);
    const copied = await this.copyAfterAdding(itemId, variationId);
    // Square answers a repeated request with its first answer, which can be older than the count just read
    // (and its count can be below 0 when more was sold than it had; ours stops at 0, as in the stock webhook)
    if (!again && counted !== null) await this.keepStock(variationId, Math.max(0, counted));
    else if (!again && !copied)
      // (synced_at stays: our copy still lacks whatever was sold since that sync)
      await this.db.exec(
        'update public.inventory_snapshots set quantity = quantity + $2 where square_variation_id = $1',
        [variationId, quantity],
      );
    const row = await this.db.one<{ quantity: number | null }>(
      'select quantity from public.inventory_snapshots where square_variation_id = $1',
      [variationId],
    );
    return row?.quantity ?? counted ?? quantity;
  }

  /**
   * When this addition was first asked for. Square only recognises a repeated request when all of it is the same, its time too, and takes
   * no time older than a day, so the first one is written down before Square is asked, and a later try of the same addition uses it.
   */
  private async additionTime(adminId: string, itemId: string, quantity: number, once: string) {
    const first = await this.db.one<{ at: string }>(
      `select data ->> 'at' as at from public.admin_logs
        where action = 'product.stock_adding' and target = $1 and data @> $2::jsonb
          and created_at > now() - interval '23 hours'
        order by id desc limit 1`,
      [itemId, JSON.stringify({ once, quantity })],
    );
    if (first) return { at: first.at, again: true };
    const at = new Date().toISOString();
    await this.log.write(adminId, 'product.stock_adding', itemId, { once, quantity, at });
    return { at, again: false };
  }

  /** Reads the product from Square again. Square already has the units, so a failure here is noted, not reported as "nothing was added". */
  private async copyAfterAdding(itemId: string, variationId: string): Promise<boolean> {
    try {
      await this.sync.syncItems([itemId]);
      return true;
    } catch (error) {
      this.logger.warn(
        `Stock was added to ${itemId}, but reading it back from Square failed: ${errorText(error)}`,
      );
      inventoryEvents.changed([variationId]);
      return false;
    }
  }

  /** `chosenSide`: the size to keep this product's photos at; left out, the shop's own setting. */
  async add(adminId: string, dto: QuickAddDto, chosenSide?: PhotoSide) {
    if (!squareAccessToken() || !squareLocationId())
      throw new AppError('Square is not connected, so products cannot be added there yet.', 503);
    if (dto.availability === 'preorder' && !dto.orderByDate)
      throw new AppError('Pre-orders need an order-by date.');
    if (
      dto.categoryId &&
      !(await this.db.one('select 1 from public.store_categories where id = $1', [dto.categoryId]))
    )
      throw new AppError('Category not found.', 404);

    // Read every photo first: if one cannot be read nothing has been created yet.
    const buffers = await Promise.all(dto.imageUrls.map((url) => downloadPhoto(url)));
    if (dto.artworkCrop && buffers.length)
      buffers[0] = await cropToArtworkRegion(buffers[0], dto.artworkCrop);

    const photoSide = chosenSide ?? (await this.store.photoSide());

    const squareCategoryId = dto.category?.trim()
      ? await this.square.getOrCreateCategoryId(dto.category.trim()).catch(() => undefined)
      : undefined;
    const created = await this.square
      .createLocationItem({
        name: dto.name,
        description: dto.description ?? undefined,
        price: dto.priceCents,
        hidden: dto.hidden,
        categoryId: squareCategoryId,
        upc: dto.barcode ?? dto.janCode ?? undefined,
        ...(notCounted(dto) ? { trackInventory: false } : {}),
      })
      .catch(fromSquare);
    const itemId = created?.id as string | undefined;
    const variationId = created?.item_data?.variations?.[0]?.id as string | undefined;
    if (!itemId || !variationId) throw new AppError('Square did not return the new item.', 502);

    try {
      if (buffers.length) {
        const saved = await this.square.attachPhotos(itemId, dto.name, buffers, photoSide);
        if (saved < buffers.length)
          throw new AppError(`Square accepted only ${saved} of ${buffers.length} photos.`, 502);
      }
      if (dto.stockCount != null) {
        const counted = await this.square
          .setInitialInventoryCount(variationId, dto.stockCount)
          .catch(fromSquare);
        if (counted != null && counted !== dto.stockCount)
          throw new AppError(`Square counted ${counted} in stock, not ${dto.stockCount}.`, 502);
      }
      await this.sync.syncItems([itemId]).catch(fromSquare);
      if (dto.stockCount != null) await this.keepStock(variationId, dto.stockCount);
      await this.checkCopy(itemId, dto, buffers.length);
      await this.saveStorefrontDetails(itemId, dto);
    } catch (error) {
      await this.undo(itemId);
      throw error instanceof AppError
        ? new AppError(
            `${error.message} Nothing was added: your photos and details are still here, so try again.`,
            error.status,
          )
        : error;
    }

    // The photos now live in Square; the temporary copies we stored for the upload are not needed.
    await this.storage.deleteImages(dto.imageUrls).catch(() => undefined);
    await this.log.write(adminId, 'product.added_to_square', itemId, {
      name: dto.name,
      photos: buffers.length,
    });
    return { id: itemId, name: dto.name, photos: buffers.length };
  }

  /**
   * Our copy of the stock is the count Square confirmed when it was set. Read back from Square straight after, a new item's count could
   * still be 0 for longer than 15 seconds, and the check after adding then said "the stock differs" and undid a good item (the live admin,
   * 2026-11-19); the next sync reads Square's count as usual.
   */
  private async keepStock(variationId: string, quantity: number) {
    await this.db.exec(
      `insert into public.inventory_snapshots (square_variation_id, quantity, synced_at) values ($1, $2, now())
       on conflict (square_variation_id) do update set quantity = excluded.quantity, synced_at = excluded.synced_at`,
      [variationId, quantity],
    );
  }

  /** What our database now holds for the new item must match what was entered. */
  private async checkCopy(itemId: string, dto: QuickAddDto, photoCount: number) {
    const copy = await this.db.one<{
      name: string;
      price_cents: number | null;
      stock: number | null;
      photos: number;
    }>(
      `select p.name, v.price_cents, i.quantity as stock,
              (select count(*)::int from public.product_images pi where pi.square_item_id = p.square_item_id) as photos
         from public.catalog_products p
         left join public.catalog_variations v on v.square_variation_id = p.default_variation_id
         left join public.inventory_snapshots i on i.square_variation_id = v.square_variation_id
        where p.square_item_id = $1 and p.source = 'square'`,
      [itemId],
    );
    const problems: string[] = [];
    if (!copy) problems.push('it did not arrive from Square');
    else {
      if (copy.name.trim() !== dto.name.trim()) problems.push('the name differs');
      if (Number(copy.price_cents) !== dto.priceCents) problems.push('the price differs');
      if (dto.stockCount != null && Number(copy.stock ?? NaN) !== dto.stockCount)
        problems.push('the stock differs');
      if (notCounted(dto) && copy.stock != null) problems.push('the stock differs');
      if (copy.photos < photoCount)
        problems.push(`only ${copy.photos} of ${photoCount} photos arrived`);
    }
    if (problems.length)
      throw new AppError(`The new Square item did not match (${problems.join(', ')}).`, 502);
  }

  /** Series, shop category, pre-order dates and the other details only the storefront keeps. */
  private async saveStorefrontDetails(itemId: string, dto: QuickAddDto) {
    await this.db.transaction(async (tx) => {
      const series = await this.series.resolve(dto.series, tx);
      const last = dto.isFeatured
        ? await this.db.one<{ next: number }>(
            'select coalesce(max(sort_order), 0) + 1 as next from public.product_metadata where is_featured',
            [],
            tx,
          )
        : null;
      await this.db.exec(
        `insert into public.product_metadata
           (square_item_id, series, series_id, jan_code, category_id, availability, order_by_date, release_month,
            compare_at_cents, max_per_customer, is_featured, sort_order, manufacturer, product_line, product_type, character, product_version,
            condition, box_condition)
         values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, $18, $19)
         on conflict (square_item_id) do update set series = excluded.series, series_id = excluded.series_id, jan_code = excluded.jan_code,
           category_id = coalesce(excluded.category_id, public.product_metadata.category_id), availability = excluded.availability,
           order_by_date = excluded.order_by_date, release_month = excluded.release_month,
           compare_at_cents = excluded.compare_at_cents, max_per_customer = excluded.max_per_customer,
           is_featured = excluded.is_featured, sort_order = excluded.sort_order,
           manufacturer = excluded.manufacturer, product_line = excluded.product_line,
           product_type = excluded.product_type,
           character = coalesce(excluded.character, public.product_metadata.character),
           product_version = coalesce(excluded.product_version, public.product_metadata.product_version),
           condition = excluded.condition, box_condition = excluded.box_condition`,
        [
          itemId,
          series?.name ?? null,
          series?.id ?? null,
          dto.barcode ?? dto.janCode,
          dto.categoryId,
          dto.availability,
          dto.orderByDate,
          dto.releaseMonth,
          dto.compareAtCents,
          dto.maxPerCustomer,
          dto.isFeatured,
          last?.next ?? 0,
          dto.manufacturer ?? null,
          dto.productLine ?? null,
          dto.productType ?? null,
          dto.character ?? null,
          dto.version ?? null,
          dto.condition ?? null,
          dto.boxCondition ?? null,
        ],
        tx,
      );
    });
  }

  /** Takes the half-made item out of Square and out of our copy of it. Best effort: it reports nothing itself. */
  private async undo(itemId: string) {
    try {
      await this.square.deleteItem(itemId);
      await this.db.exec(
        "delete from public.catalog_products where square_item_id = $1 and source = 'square'",
        [itemId],
      );
    } catch {
      /* the next sync shows it, and it can be deleted in Square */
    }
  }
}
