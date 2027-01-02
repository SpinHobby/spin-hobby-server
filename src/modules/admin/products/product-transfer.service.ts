import { Injectable, Logger } from '@nestjs/common';
import { AppError, errorText, notFound } from '../../../common/errors.js';
import { Db, type Queryable } from '../../../database/db.service.js';
import type { CatalogProductRow } from '../../../database/rows.js';
import { SquareCatalogClient } from '../../../integrations/square/square-catalog.client.js';
import { squareAccessToken, squareLocationId } from '../../../config/square.config.js';
import { PhotoCleanupService } from '../../catalog/photo-cleanup.service.js';
import { lockStock } from '../../orders/lock-stock.js';
import { RESERVED_PREORDER } from '../../orders/reserved-preorder.js';
import { SquareSyncService } from '../../square-sync/square-sync.service.js';
import { StoreService } from '../../store/store.service.js';
import { AdminLog } from '../admin-log.service.js';
import { downloadPhoto } from './download-photo.js';

/** What the move needs to know about a hand-entered product. */
interface LocalProduct extends Pick<
  CatalogProductRow,
  'square_item_id' | 'name' | 'description' | 'category' | 'source' | 'is_active' | 'is_visible'
> {
  default_variation_id: string | null;
  replaced_by: string | null;
  price_cents: number | null;
  stock: number | null;
  availability: string | null;
}

/**
 * Stock not counted: always available, so Square must not count it either. One sold ahead (pre-order, backorder) stays counted in Square:
 * it must not become endless once it is an ordinary product again.
 */
const notCounted = (p: LocalProduct) =>
  p.stock == null && p.availability !== 'preorder' && p.availability !== 'backorder';

/** A checkout for the product is still unpaid, or its payment is still unsure, so its units can't be handed over to Square yet. */
const openCheckout = () =>
  new AppError(
    'Someone is checking out with this product right now. Try again in about 30 minutes.',
    409,
    'OPEN_CHECKOUT',
  );

/** Paid pre-orders still wait for their units, which are kept back from the shop's own count: Square's would sell them to others. */
const preordersToShip = (orderIds: number[]) => {
  const more = orderIds.length - 5;
  const numbers =
    orderIds
      .slice(0, 5)
      .map((id) => `#${id}`)
      .join(', ') + (more > 0 ? ` and ${more} more` : '');
  return new AppError(
    orderIds.length === 1
      ? `This product has a paid pre-order still to ship (order ${numbers}), and its units are kept for it here. Ship or refund it first, then move the product.`
      : `This product has ${orderIds.length} paid pre-orders still to ship (orders ${numbers}), and their units are kept for them here. Ship or refund them first, then move the product.`,
    409,
    'PREORDERS_TO_SHIP',
  );
};

/** Square's own message, shown to the admin instead of a generic server error. */
function fromSquare(error: unknown): never {
  if (error instanceof AppError) throw error;
  throw new AppError(`Square said: ${errorText(error)}`, 502);
}

/**
 * Two things an admin can do to a product from the Products list:
 *  - show or hide it on the website (for a Square product the change is made in Square too, so the two stay in step);
 *  - move a hand-entered product into Square, which frees the space its photos used in our storage.
 */
@Injectable()
export class ProductTransferService {
  private readonly logger = new Logger(ProductTransferService.name);
  private readonly moving = new Set<string>();
  /** Products being zeroed and hidden right now (a double click doesn't start a second run). */
  private readonly zeroing = new Set<string>();

  constructor(
    private readonly db: Db,
    private readonly square: SquareCatalogClient,
    private readonly sync: SquareSyncService,
    private readonly photos: PhotoCleanupService,
    private readonly log: AdminLog,
    private readonly store: StoreService,
  ) {}

  /**
   * Shows or hides a product on the website. Square products get (or lose) the "hidden from the website"
   * category in Square itself, so Square and our database always agree; hand-entered products are updated here.
   */
  async setVisible(adminId: string, itemId: string, visible: boolean) {
    const product = await this.db.one<Pick<CatalogProductRow, 'source' | 'is_active'>>(
      'select source, is_active from public.catalog_products where square_item_id = $1',
      [itemId],
    );
    if (!product) throw notFound('Product');
    if (!product.is_active) throw new AppError('This product is retired, so it cannot be shown.');

    if (product.source === 'square') {
      const categoryIds = await this.square.setItemHidden(itemId, !visible).catch(fromSquare);
      await this.db.exec(
        'update public.catalog_products set is_visible = $2, category_ids = $3 where square_item_id = $1',
        [itemId, visible, categoryIds],
      );
    } else {
      await this.db.exec(
        'update public.catalog_products set is_visible = $2 where square_item_id = $1',
        [itemId, visible],
      );
    }
    // The older "Hidden" availability setting would keep the product off the shop; showing means showing.
    if (visible) {
      await this.db.exec(
        "update public.product_metadata set availability = 'auto' where square_item_id = $1 and availability = 'hidden'",
        [itemId],
      );
    }
    await this.log.write(adminId, visible ? 'product.shown' : 'product.hidden', itemId, {
      source: product.source,
    });
    return { visible };
  }

  /**
   * "Zero & hide": takes a product off sale everywhere in one step. Its stock becomes 0 (every variation) and it is
   * hidden from the website; a Square product is also archived in Square, so it leaves the POS and Square Online.
   * Stock goes first: if hiding then fails, the product is at least sold out, and the message says what was done.
   * Running it again finishes the job (both steps are safe to repeat).
   */
  async zeroAndHide(adminId: string, itemId: string) {
    const product = await this.db.one<Pick<CatalogProductRow, 'source' | 'is_active' | 'name'>>(
      'select source, is_active, name from public.catalog_products where square_item_id = $1',
      [itemId],
    );
    if (!product) throw notFound('Product');
    if (!product.is_active)
      throw new AppError('This product is retired, so there is nothing to hide.');
    if (this.zeroing.has(itemId)) throw new AppError('This product is already being hidden.', 409);
    this.zeroing.add(itemId);
    try {
      const ours = (
        await this.db.many<{ square_variation_id: string }>(
          'select square_variation_id from public.catalog_variations where square_item_id = $1',
          [itemId],
        )
      ).map((v) => v.square_variation_id);

      let categoryIds: string[] | null = null;
      if (product.source === 'square') {
        await this.square.setStockToZero(ours).catch((e: unknown) => {
          throw new AppError(`Nothing was changed. Square said: ${errorText(e)}`, 502);
        });
        await this.zeroLocalStock(ours);
        const archived = await this.square.archiveAndHideItem(itemId).catch((e: unknown) => {
          throw new AppError(
            `Stock is now 0, but Square could not archive and hide the product: ${errorText(e)} Press the button again to finish.`,
            502,
          );
        });
        // variations Square has that our copy doesn't yet: zero them too, so none is left on sale
        const missed = archived.variationIds.filter((id) => !ours.includes(id));
        if (missed.length) await this.square.setStockToZero(missed).catch(() => undefined);
        categoryIds = archived.categoryIds;
        await this.db.exec(
          'update public.catalog_products set is_visible = false, category_ids = $2 where square_item_id = $1',
          [itemId, categoryIds],
        );
      } else {
        await this.zeroLocalStock(ours);
        await this.db.exec(
          'update public.catalog_products set is_visible = false where square_item_id = $1',
          [itemId],
        );
      }
      await this.log.write(adminId, 'product.zeroed_and_hidden', itemId, {
        source: product.source,
        variations: ours.length,
      });
      return { stock: 0, visible: false, archived: product.source === 'square' };
    } finally {
      this.zeroing.delete(itemId);
    }
  }

  /**
   * "Unarchive & show", the undo of zeroAndHide: a Square product is unarchived in Square and loses the "hidden from
   * the website" category; any product is shown on the website again. The stock is left as it is (staff set it).
   * When Square's own settings still hide the item, it stays hidden here too and `warning` says what to change.
   */
  async unarchiveAndShow(adminId: string, itemId: string) {
    const product = await this.db.one<Pick<CatalogProductRow, 'source' | 'is_active'>>(
      'select source, is_active from public.catalog_products where square_item_id = $1',
      [itemId],
    );
    if (!product) throw notFound('Product');
    if (!product.is_active) throw new AppError('This product is retired, so it cannot be shown.');

    let visible = true;
    let warning: string | null = null;
    if (product.source === 'square') {
      const shown = await this.square.unarchiveAndShowItem(itemId).catch((e: unknown) => {
        throw new AppError(`Nothing was changed. Square said: ${errorText(e)}`, 502);
      });
      if (shown.hiddenInSquare) {
        visible = false;
        warning =
          'Unarchived in Square, but Square itself still hides it (its online visibility or location). Turn that on in the Square Dashboard to show it on the website.';
      }
      await this.db.exec(
        'update public.catalog_products set is_visible = $2, category_ids = $3 where square_item_id = $1',
        [itemId, visible, shown.categoryIds],
      );
    } else {
      await this.db.exec(
        'update public.catalog_products set is_visible = true where square_item_id = $1',
        [itemId],
      );
    }
    if (visible)
      await this.db.exec(
        "update public.product_metadata set availability = 'auto' where square_item_id = $1 and availability = 'hidden'",
        [itemId],
      );
    await this.log.write(adminId, 'product.unarchived_and_shown', itemId, {
      source: product.source,
      visible,
    });
    return { visible, archived: false, warning };
  }

  /** Our copy of the stock: 0 for every one of these variations (a missing row is added). */
  private async zeroLocalStock(variationIds: string[]) {
    if (!variationIds.length) return;
    await this.db.exec(
      `insert into public.inventory_snapshots (square_variation_id, quantity, synced_at)
         select unnest($1::text[]), 0, now()
       on conflict (square_variation_id) do update set quantity = 0, synced_at = now()`,
      [variationIds],
    );
  }

  /**
   * Moves a hand-entered product into Square:
   *  1. creates it there (name, description, price, category, photos, stock),
   *  2. brings the new Square item into our database,
   *  3. carries over what only we hold (series, JAN, featured, shop category, wishlists, shoppers' notes, restock alerts),
   *  4. retires the old hand-entered row and deletes its photos from our storage.
   * Square gives the product a new id; the old id stays on past orders. If it stops half way, running it again
   * continues where it stopped (it never creates a second copy in Square).
   *
   * Nobody can check out with the product while it moves (takeOffSale), and it is not moved while someone already is or a paid
   * pre-order waits for its units: the count Square gets must still be the shop's own count, all of it free to sell, when the old row
   * is retired. Whenever the move ends without that, the product is back on sale here.
   */
  async transferToSquare(adminId: string, itemId: string) {
    if (!squareAccessToken() || !squareLocationId())
      throw new AppError('Square is not connected, so products cannot be moved there yet.', 503);
    if (this.moving.has(itemId)) throw new AppError('This product is already being moved.', 409);
    this.moving.add(itemId);
    try {
      const loaded = await this.loadLocal(itemId);
      if (!loaded.is_active) {
        // Already moved: report where it went and make sure nothing is left over. Never touches Square again
        // (that would reset its stock to the old number).
        if (!loaded.replaced_by)
          throw new AppError('This product is retired, so it cannot be moved.');
        const photosRemoved = await this.photos.purgeReplacedProducts().catch(() => 0);
        return {
          id: loaded.replaced_by,
          name: loaded.name,
          photosMoved: 0,
          photosRemoved,
          alreadyMoved: true,
        };
      }

      const photoUrls = (
        await this.db.many<{ image_url: string }>(
          'select image_url from public.product_images where square_item_id = $1 order by sort_order',
          [itemId],
        )
      ).map((p) => p.image_url);

      const product = { ...loaded, stock: await this.takeOffSale(loaded) };
      let squareId: string | null;
      try {
        // A copy left in Square by an earlier attempt is reused, unless it has been removed since.
        squareId = product.replaced_by;
        if (squareId && !(await this.square.getItem(squareId).catch(() => null))?.item) {
          await this.db.exec(
            'update public.catalog_products set replaced_by = null where square_item_id = $1',
            [itemId],
          );
          squareId = null;
        }
        squareId ??= await this.createInSquare(product);
        try {
          await this.addPhotosAndStock(squareId, product, photoUrls);
          await this.sync.syncItems([squareId]).catch(fromSquare);
          await this.verifyCopy(product, squareId, photoUrls.length);
          await this.carryOver(product, squareId);
        } catch (error) {
          throw await this.revert(product, squareId, error);
        }
      } catch (error) {
        await this.backOnSale(itemId);
        throw error;
      }

      let photosRemoved = 0;
      try {
        photosRemoved = await this.photos.purgeReplacedProducts();
      } catch {
        /* the next sync retries; the move itself is done */
      }
      await this.log.write(adminId, 'product.moved_to_square', itemId, {
        squareId,
        photos: photoUrls.length,
      });
      return {
        id: squareId,
        name: product.name,
        photosMoved: photoUrls.length,
        photosRemoved,
        alreadyMoved: false,
      };
    } finally {
      this.moving.delete(itemId);
    }
  }

  private async loadLocal(itemId: string): Promise<LocalProduct> {
    const product = await this.db.one<LocalProduct>(
      `select p.square_item_id, p.name, p.description, p.category, p.source, p.is_active, p.is_visible,
              p.default_variation_id, p.replaced_by, v.price_cents, i.quantity as stock, m.availability
         from public.catalog_products p
         left join public.catalog_variations v on v.square_variation_id = p.default_variation_id
         left join public.inventory_snapshots i on i.square_variation_id = v.square_variation_id
         left join public.product_metadata m on m.square_item_id = p.square_item_id
        where p.square_item_id = $1`,
      [itemId],
    );
    if (!product) throw notFound('Product');
    if (product.source !== 'manual')
      throw new AppError('Only products kept in our own database can be moved into Square.');
    if (product.price_cents == null) throw new AppError('This product has no price to move.');
    return product;
  }

  /** The product's variations, with their stock locked until `tx` ends: no checkout or charge for them starts meanwhile. */
  private async lockVariations(itemId: string, tx: Queryable): Promise<string[]> {
    const ids = (
      await this.db.many<{ id: string }>(
        'select square_variation_id as id from public.catalog_variations where square_item_id = $1',
        [itemId],
        tx,
      )
    ).map((v) => v.id);
    await lockStock(this.db, ids, tx);
    return ids;
  }

  /**
   * Why a product with these variations can't be handed over to Square now, or null when it can: an unpaid order for one is open (inside
   * its hold, or with a payment that may still arrive), or a paid pre-order of one has not shipped. Read under lockVariations.
   */
  private async notYet(variationIds: string[], tx: Queryable): Promise<AppError | null> {
    const open = await this.db.one(
      `select 1 from public.orders o
         join public.order_items it on it.order_id = o.id
        where o.status = 'pending' and it.square_variation_id = any($1::text[])
        limit 1`,
      [variationIds],
      tx,
    );
    if (open) return openCheckout();
    const preorders = await this.db.many<{ id: number }>(
      `select distinct o.id from public.orders o
         join public.order_items oi on oi.order_id = o.id
        where ${RESERVED_PREORDER} and oi.square_variation_id = any($1::text[])
        order by o.id`,
      [variationIds],
      tx,
    );
    return preorders.length ? preordersToShip(preorders.map((o) => o.id)) : null;
  }

  /** The product's own stock count, which a payment or refund can't change until `tx` ends. */
  private async lockedStock(product: LocalProduct, tx: Queryable): Promise<number | null> {
    const row = await this.db.one<{ quantity: number | null }>(
      'select quantity from public.inventory_snapshots where square_variation_id = $1 for update',
      [product.default_variation_id],
      tx,
    );
    return row?.quantity ?? null;
  }

  /**
   * Before anything happens in Square: the product can't be bought from here on, and its stock is read as it is then. Refused while
   * an order still counts on it here (notYet); it then stays on sale, or comes back on sale if a restart cut an earlier move short.
   */
  private async takeOffSale(product: LocalProduct): Promise<number | null> {
    const { refused, stock } = await this.db.transaction(async (tx) => {
      const ids = await this.lockVariations(product.square_item_id, tx);
      const refused = await this.notYet(ids, tx);
      await this.db.exec(
        'update public.catalog_variations set is_sellable = $2 where square_item_id = $1',
        [product.square_item_id, !!refused],
        tx,
      );
      return { refused, stock: refused ? null : await this.lockedStock(product, tx) };
    });
    if (refused) throw refused;
    return stock;
  }

  /** The move did not happen: the product can be bought here again. Never hides why the move failed. */
  private async backOnSale(itemId: string) {
    await this.db
      .exec(
        `update public.catalog_variations v set is_sellable = true
           from public.catalog_products p
          where v.square_item_id = $1 and p.square_item_id = v.square_item_id and p.is_active`,
        [itemId],
      )
      .catch((e: unknown) =>
        this.logger.error(`${itemId} could not be put back on sale: ${errorText(e)}`),
      );
  }

  /** Step 1: the item in Square, and a note on our row saying where it went (so a retry never makes a second copy). */
  private async createInSquare(product: LocalProduct): Promise<string> {
    let categoryId: string | undefined;
    if (product.category?.trim()) {
      categoryId = await this.square
        .getOrCreateCategoryId(product.category.trim())
        .catch(() => undefined);
    }
    const created = await this.square
      .createLocationItem({
        name: product.name,
        description: product.description ?? undefined,
        price: Number(product.price_cents),
        hidden: !product.is_visible || product.availability === 'hidden',
        categoryId,
        ...(notCounted(product) ? { trackInventory: false } : {}),
      })
      .catch(fromSquare);
    if (!created?.id) throw new AppError('Square did not return the new item.', 502);
    try {
      await this.db.exec(
        'update public.catalog_products set replaced_by = $2 where square_item_id = $1',
        [product.square_item_id, created.id],
      );
    } catch (error) {
      await this.square.deleteItem(created.id as string).catch(() => undefined); // do not leave an unnoticed copy
      throw error;
    }
    return created.id as string;
  }

  /** Step 2: photos and starting stock. Photos already in Square (from an earlier attempt) are not added twice. */
  private async addPhotosAndStock(squareId: string, product: LocalProduct, photoUrls: string[]) {
    const { item } = await this.square.getItem(squareId).catch(fromSquare);
    if (!item || item.type !== 'ITEM')
      throw new AppError('The new Square item could not be read back.', 502);
    const alreadyThere = (item.itemData?.imageIds ?? []).length;
    const toAdd = photoUrls.slice(alreadyThere);
    if (toAdd.length) {
      const buffers = await Promise.all(toAdd.map((url) => downloadPhoto(url)));
      const saved = await this.square.attachPhotos(
        squareId,
        product.name,
        buffers,
        await this.store.photoSide(),
      );
      if (saved < toAdd.length)
        throw new AppError(`Square accepted only ${saved} of ${toAdd.length} photos.`, 502);
    }
    const variationId = item.itemData?.variations?.[0]?.id;
    if (variationId && product.stock != null) {
      await this.square.setInitialInventoryCount(variationId, product.stock).catch(fromSquare);
    }
  }

  /**
   * Step 3: checks the Square copy as our database now sees it (after the sync) against the product we are
   * about to retire. Nothing has been changed or deleted here yet, so a mismatch simply cancels the move.
   */
  private async verifyCopy(product: LocalProduct, squareId: string, photoCount: number) {
    const copy = await this.db.one<{
      name: string;
      is_active: boolean;
      is_visible: boolean;
      price_cents: number | null;
      stock: number | null;
      photos: number;
    }>(
      `select p.name, p.is_active, p.is_visible, v.price_cents, i.quantity as stock,
              (select count(*)::int from public.product_images pi where pi.square_item_id = p.square_item_id) as photos
         from public.catalog_products p
         left join public.catalog_variations v on v.square_variation_id = p.default_variation_id
         left join public.inventory_snapshots i on i.square_variation_id = v.square_variation_id
        where p.square_item_id = $1 and p.source = 'square'`,
      [squareId],
    );
    const problems: string[] = [];
    if (!copy) problems.push('it did not arrive from Square');
    else {
      if (!copy.is_active) problems.push('it is not active in Square');
      if (copy.name.trim() !== product.name.trim()) problems.push('the name differs');
      if (Number(copy.price_cents) !== Number(product.price_cents))
        problems.push('the price differs');
      if (product.stock != null && Number(copy.stock ?? NaN) !== Number(product.stock))
        problems.push('the stock differs');
      // also a copy left by an earlier try that Square counts: it would show as sold out
      if (notCounted(product) && copy.stock != null) problems.push('the stock differs');
      if (copy.photos < photoCount)
        problems.push(`only ${copy.photos} of ${photoCount} photos arrived`);
      const wantHidden = !product.is_visible || product.availability === 'hidden';
      if (wantHidden === copy.is_visible)
        problems.push(
          wantHidden ? 'it is visible but should be hidden' : 'it is hidden but should be visible',
        );
    }
    if (problems.length)
      throw new AppError(`The copy in Square did not match (${problems.join(', ')}).`, 502);
  }

  /**
   * A step failed: take the copy out of Square again so the product is exactly as it was, and say so.
   * If Square will not let go of the copy, keep the note on our row so the next try reuses it instead of
   * making a second one. Nothing is ever deleted from our side before the move has fully succeeded.
   */
  private async revert(product: LocalProduct, squareId: string, error: unknown): Promise<unknown> {
    let undone = false;
    try {
      await this.square.deleteItem(squareId);
      await this.db.transaction(async (tx) => {
        await this.db.exec(
          "delete from public.catalog_products where square_item_id = $1 and source = 'square'",
          [squareId],
          tx,
        );
        await this.db.exec(
          'update public.catalog_products set replaced_by = null where square_item_id = $1',
          [product.square_item_id],
          tx,
        );
      });
      undone = true;
    } catch {
      /* reported below */
    }
    if (!(error instanceof AppError)) return error;
    const outcome = undone
      ? 'The move was undone: the product is back exactly as it was.'
      : 'The copy in Square could not be removed automatically; the next try will reuse it. Nothing was deleted here.';
    return new AppError(`${error.message} ${outcome}`, error.status, error.code);
  }

  /** Step 4: what only we hold moves to the Square product, and the old row is retired. */
  private async carryOver(product: LocalProduct, squareId: string) {
    const oldId = product.square_item_id;
    const mirrored = await this.db.one<Pick<CatalogProductRow, 'default_variation_id'>>(
      "select default_variation_id from public.catalog_products where square_item_id = $1 and source = 'square'",
      [squareId],
    );
    if (!mirrored)
      throw new AppError('The new Square item has not arrived in our database yet.', 502);

    await this.db.transaction(async (tx) => {
      // Square must take over exactly what the shop has now: nobody is paying for a unit or waiting for one they paid for, and none
      // was sold or added since the copy.
      const refused = await this.notYet(await this.lockVariations(oldId, tx), tx);
      if (refused) throw refused;
      if ((await this.lockedStock(product, tx)) !== product.stock)
        throw new AppError('The stock changed while the product was being moved.', 409);
      // Series, JAN code, featured, shop category, pre-order dates ... The sync may have given the Square item details of its own,
      // holding only a shop category it chose (SquareSyncService.fileNewProducts): used when ours has none, then replaced by ours.
      await this.db.exec(
        `update public.product_metadata o set category_id = n.category_id
           from public.product_metadata n
          where o.square_item_id = $1 and n.square_item_id = $2 and o.category_id is null`,
        [oldId, squareId],
        tx,
      );
      await this.db.exec(
        `delete from public.product_metadata
          where square_item_id = $2
            and exists (select 1 from public.product_metadata where square_item_id = $1)`,
        [oldId, squareId],
        tx,
      );
      await this.db.exec(
        'update public.product_metadata set square_item_id = $2 where square_item_id = $1',
        [oldId, squareId],
        tx,
      );
      // its own rewards rules (double points, a requirement to buy it)
      await this.db.exec(
        `update public.reward_product_rules set square_item_id = $2
          where square_item_id = $1
            and not exists (select 1 from public.reward_product_rules where square_item_id = $2)`,
        [oldId, squareId],
        tx,
      );
      await this.db.exec(
        `insert into public.wishlist_items (user_id, square_item_id, created_at)
         select user_id, $2, created_at from public.wishlist_items where square_item_id = $1
         on conflict do nothing`,
        [oldId, squareId],
        tx,
      );
      await this.db.exec(
        'delete from public.wishlist_items where square_item_id = $1',
        [oldId],
        tx,
      );
      // the photos went to Square in the same order: each keeps its alt text
      await this.db.exec(
        `update public.product_images n set alt_text = o.alt_text
           from public.product_images o
          where n.square_item_id = $2 and o.square_item_id = $1 and o.alt_text is not null
            and n.sort_order = o.sort_order`,
        [oldId, squareId],
        tx,
      );
      // shoppers' notes on it follow (one per shopper and product: a note already on the new id stays)
      await this.db.exec(
        `update public.notes n set product_id = $2
          where n.product_id = $1
            and not exists (select 1 from public.notes o where o.product_id = $2 and o.user_id = n.user_id)`,
        [oldId, squareId],
        tx,
      );
      if (product.default_variation_id && mirrored.default_variation_id) {
        await this.db.exec(
          `update public.stock_alerts set square_variation_id = $2
            where square_variation_id = $1
              and not exists (select 1 from public.stock_alerts a
                               where a.square_variation_id = $2 and a.email = public.stock_alerts.email)`,
          [product.default_variation_id, mirrored.default_variation_id],
          tx,
        );
        // a unit kept for a shopper stays kept for them, and the link in their email goes on working
        await this.db.exec(
          'update public.item_holds set square_variation_id = $2 where square_variation_id = $1 and ended_at is null',
          [product.default_variation_id, mirrored.default_variation_id],
          tx,
        );
      }
      // Past orders keep the old ids: a refund that puts their items back on sale finds the product in Square through this. The
      // clock is read now, with the stock locked, so every payment and refund is clearly before or after the move.
      if (product.default_variation_id && mirrored.default_variation_id) {
        await this.db.exec(
          `insert into public.moved_products (old_item_id, old_variation_id, square_item_id, square_variation_id, stock_tracked, moved_at)
           values ($1, $2, $3, $4, $5, clock_timestamp())`,
          [
            oldId,
            product.default_variation_id,
            squareId,
            mirrored.default_variation_id,
            product.stock != null,
          ],
          tx,
        );
      }
      // The product keeps the date it was first added here, not the day it was moved.
      await this.db.exec(
        `update public.catalog_products set square_created_at = (select created_at from public.catalog_products where square_item_id = $1)
          where square_item_id = $2`,
        [oldId, squareId],
        tx,
      );
      await this.db.exec(
        `update public.catalog_variations set is_sellable = false where square_item_id = $1`,
        [oldId],
        tx,
      );
      await this.db.exec(
        `update public.catalog_products set is_active = false, is_visible = false, replaced_by = $2
          where square_item_id = $1`,
        [oldId, squareId],
        tx,
      );
    });
  }
}
