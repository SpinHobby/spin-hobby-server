import { Injectable, Logger } from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import { Currency, EcomVisibility, SquareClient as SquareSdk, SquareEnvironment } from 'square';
import { processForSquare } from '../../modules/cashier/image-processing.js';
import {
  CASHIER_CATEGORY_ID,
  SQUARE_CATALOG_API_VERSION,
  squareAccessToken,
  squareBaseUrl,
  squareIsProduction,
  squareLocationId,
} from '../../config/square.config.js';
import type { ExternalJson } from '../../common/external-json.js';
import type { PhotoSide } from '../../common/photo-side.js';
import { isArchived, isHiddenInSquareItself } from './visibility.js';
import { AppError, errorText } from '../../common/errors.js';
import { escapeHtml } from '../../common/html.js';

/** Square takes at most 1,000 ids per read and 1,000 objects per batch written. */
const MAX_BATCH = 1000;
/** Tries per call when Square asks us to slow down. */
const MAX_ATTEMPTS = 4;
/** A safety stop for reading the whole catalog (100 objects or more per page). */
const MAX_LIST_PAGES = 2000;

/** The fields `setVariationFields` can change on a variation. */
export interface VariationFields {
  sku?: string;
  /** Digits; null clears the barcode. */
  upc?: string | null;
}

export interface VariationFieldsResult {
  saved: string[];
  skipped: { id: string; reason: string }[];
  failed: { id: string; error: string }[];
}

/** Square refused a REST call: its message, the HTTP status and Square's error code when it gave one. */
export class SquareApiError extends Error {
  constructor(
    message: string,
    readonly status: number,
    readonly code?: string,
  ) {
    super(message);
  }
}

/** Saved by someone else since it was read: Square's optimistic version check failed. */
const isVersionMismatch = (error: unknown) =>
  error instanceof SquareApiError && (error.status === 409 || error.code === 'VERSION_MISMATCH');

/**
 * Refused because of something in the request (a bad value, a stale version), so a smaller batch may go through.
 * Not when Square is busy or the token is refused: every batch would fail the same way.
 */
const refusedForContent = (error: unknown) =>
  error instanceof SquareApiError &&
  error.status >= 400 &&
  error.status < 500 &&
  ![401, 403, 429].includes(error.status) &&
  error.code !== 'RATE_LIMITED';

/**
 * Square takes a stock adjustment only within 24 hours of its `occurred_at`. One that could not be made is asked again with the same
 * time for this long, then with a time this much later, and so on.
 */
const ADJUSTMENT_STEP_MS = 12 * 60 * 60_000;
const MAX_KEY = 128;

/** A response body as JSON ({} when empty), or null when it isn't JSON (an outage page, say). */
function parseJson(text: string): ExternalJson | null {
  try {
    return text ? JSON.parse(text) : {};
  } catch {
    return null;
  }
}

const chunks = <T>(list: T[], size: number): T[][] =>
  Array.from({ length: Math.ceil(list.length / size) }, (_, i) =>
    list.slice(i * size, (i + 1) * size),
  );

/** The in-stock count of a variation in Square's answer to a stock change, or null when it has none. */
function inStockCount(
  counts: {
    catalogObjectId?: string | null;
    state?: string | null;
    quantity?: string | null;
  }[] = [],
  variationId: string,
): number | null {
  const counted = counts.find(
    (c) => c.catalogObjectId === variationId && (c.state ?? 'IN_STOCK') === 'IN_STOCK',
  );
  return counted?.quantity != null ? Number(counted.quantity) : null;
}

/**
 * Square catalog calls for the cashier tool: searching items, creating and editing them, and stock counts.
 * (Checkout, refunds and the catalog sync use `SquareHttpClient` instead.)
 *
 * Most calls go through the official SDK. Creating and editing an item are the exception: they call the REST
 * endpoint directly (see `batchUpsert`), because the SDK silently drops a field we need to send.
 */
@Injectable()
export class SquareCatalogClient {
  private readonly logger = new Logger(SquareCatalogClient.name);

  private warn(message: string, error?: unknown) {
    this.logger.warn(`${message} ${error === undefined ? '' : errorText(error)}`.trim());
  }

  private readonly client = new SquareSdk({
    token: squareAccessToken(),
    environment: squareIsProduction() ? SquareEnvironment.Production : SquareEnvironment.Sandbox,
  });

  // Unfiltered version of searchCatalog for internal/admin use (e.g. the
  // cashier tool's "Edit Existing" picker) - includes hidden convention
  // items, unlike the public storefront search.
  async searchAllItems(keywords?: string, cursor?: string, limit?: number) {
    const response = await this.client.catalog.search({
      objectTypes: ['ITEM'],
      includeRelatedObjects: true,
      cursor,
      limit,
      query: keywords ? { textQuery: { keywords: [keywords] } } : undefined,
    });

    return {
      items: response.objects || [],
      relatedObjects: response.relatedObjects || [],
      cursor: response.cursor,
    };
  }

  async getItem(id: string) {
    const response = await this.client.catalog.batchGet({
      objectIds: [id],
      includeRelatedObjects: true,
    });

    return {
      item: response.objects?.[0] || null,
      relatedObjects: response.relatedObjects || [],
    };
  }

  async listCategories() {
    const response = await this.client.catalog.search({
      objectTypes: ['CATEGORY'],
    });

    return response.objects || [];
  }

  // Finds an existing CATEGORY object by exact (case-insensitive) name, or
  // creates one. Used to keep cashier-assigned product categories (see
  // productCategories.ts) from creating duplicates on repeat calls.
  async getOrCreateCategoryId(name: string): Promise<string> {
    const existing = await this.listCategories();
    const match = existing.find(
      (c) =>
        (c as { categoryData?: { name?: string } }).categoryData?.name?.toLowerCase() ===
        name.toLowerCase(),
    );
    if (match?.id) return match.id;

    const response = await this.client.catalog.batchUpsert({
      idempotencyKey: randomUUID(),
      batches: [
        {
          objects: [
            {
              type: 'CATEGORY' as const,
              id: '#category',
              categoryData: { name },
            },
          ],
        },
      ],
    });

    const created = response.objects?.[0];
    if (!created?.id) {
      throw new Error(`Failed to create category "${name}"`);
    }
    return created.id;
  }

  /** The categories an item belongs to: the shop category, plus the "not for the website" marker when hidden. */
  private categoriesFor(categoryId: string | undefined, hidden: boolean) {
    return [
      ...(categoryId ? [{ id: categoryId }] : []),
      ...(hidden && CASHIER_CATEGORY_ID ? [{ id: CASHIER_CATEGORY_ID }] : []),
    ];
  }

  /**
   * Creates or replaces one catalog ITEM through Square's REST endpoint and returns the saved object.
   * The SDK's request serializer for catalog.batchUpsert doesn't know about `ecom_visibility` yet (a real,
   * documented Square field that is present on read responses but silently stripped on write through the
   * SDK), so this one write is made directly. `failureMessage` is used when Square gives no reason.
   */
  /** Headers for the direct REST calls (the same pinned API version for every catalog write). */
  private restHeaders() {
    return {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${squareAccessToken()}`,
      'Square-Version': SQUARE_CATALOG_API_VERSION,
    };
  }

  /** One catalog object exactly as Square stores it (every field, in Square's own JSON shape), or null. */
  private async retrieveObject(id: string): Promise<ExternalJson | null> {
    const data = await this.send(
      '/v2/catalog/batch-retrieve',
      { object_ids: [id] },
      'Failed to read the item from Square',
    );
    return data.objects?.[0] || null;
  }

  private async batchUpsert(object: Record<string, unknown>, failureMessage: string) {
    const data = await this.send(
      '/v2/catalog/batch-upsert',
      { idempotency_key: randomUUID(), batches: [{ objects: [object] }] },
      failureMessage,
    );
    return data.objects?.[0] || null;
  }

  /**
   * Removes an item from Square together with its variations and the photos attached to it. Used to undo a
   * product that was created by mistake (a failed move). An item that is already gone counts as done.
   */
  async deleteItem(itemId: string): Promise<void> {
    const object = await this.retrieveObject(itemId);
    if (!object) return;
    const imageIds: string[] = object.item_data?.image_ids ?? [];
    const response = await fetch(`${squareBaseUrl()}/v2/catalog/batch-delete`, {
      method: 'POST',
      headers: this.restHeaders(),
      body: JSON.stringify({ object_ids: [itemId, ...imageIds] }),
    });
    const data: ExternalJson = await response.json().catch(() => ({}));
    if (!response.ok)
      throw new Error(data?.errors?.[0]?.detail || 'Failed to delete the item from Square');
  }

  /** Makes `photo` the item's primary picture. A failure is logged, never thrown: the item itself is already saved. */
  private async attachPhoto(
    itemId: string,
    name: string,
    photo: Buffer,
    maxSide: PhotoSide,
    isPrimary = true,
  ) {
    try {
      const processedPhoto = await processForSquare(photo, maxSide);
      await this.client.catalog.images.create({
        request: {
          idempotencyKey: randomUUID(),
          objectId: itemId,
          isPrimary,
          image: { type: 'IMAGE' as const, id: '#image', imageData: { name } },
        },
        imageFile: new Blob([new Uint8Array(processedPhoto.data)], {
          type: processedPhoto.contentType,
        }),
      });
      return true;
    } catch (error) {
      this.warn('Error attaching photo to Square catalog item:', error);
      return false;
    }
  }

  /**
   * Uploads one new picture for an item and returns its id. It is NOT put in the item's photo list here (the caller
   * sets the order with `setItemImageIds`), so nothing already on the item changes.
   */
  async createImage(
    itemId: string,
    name: string,
    photo: { data: Buffer; contentType: string },
  ): Promise<string> {
    const created = await this.client.catalog.images.create({
      request: {
        idempotencyKey: randomUUID(),
        objectId: itemId,
        isPrimary: false,
        image: { type: 'IMAGE' as const, id: '#image', imageData: { name } },
      },
      imageFile: new Blob([new Uint8Array(photo.data)], { type: photo.contentType }),
    });
    const id = created.image?.id;
    if (!id) throw new AppError('Square did not return the new photo.', 502);
    return id;
  }

  /** The ids of the photos on an item, in order (the first is the main one). */
  async readImageIds(itemId: string): Promise<string[]> {
    const item = await this.retrieveObject(itemId);
    if (!item || item.type !== 'ITEM')
      throw new AppError('This item was not found in Square.', 404);
    return (item.item_data?.image_ids ?? []) as string[];
  }

  /** Picture addresses by id (a picture Square no longer has is simply missing from the result). */
  async imageUrls(ids: string[]): Promise<Record<string, string>> {
    if (!ids.length) return {};
    const response = await fetch(`${squareBaseUrl()}/v2/catalog/batch-retrieve`, {
      method: 'POST',
      headers: this.restHeaders(),
      body: JSON.stringify({ object_ids: ids }),
    });
    const data: ExternalJson = await response.json();
    if (!response.ok)
      throw new Error(data?.errors?.[0]?.detail || 'Failed to read the photos from Square');
    const urls: Record<string, string> = {};
    for (const o of (data.objects ?? []) as ExternalJson[])
      if (o.type === 'IMAGE' && !o.is_deleted && o.image_data?.url) urls[o.id] = o.image_data.url;
    return urls;
  }

  /**
   * Changes an item's description and nothing else: the item is read from Square and saved back as it was, with only
   * the description replaced (plain text, kept as paragraphs).
   */
  async setItemDescription(itemId: string, description: string): Promise<void> {
    await this.setItemText(itemId, { description });
  }

  /**
   * Changes an item's name, description or both, and nothing else: the item is read from Square and saved back as it
   * was, with only the parts given replaced (the description is plain text, kept as paragraphs).
   */
  async setItemText(itemId: string, text: { name?: string; description?: string }): Promise<void> {
    const { name, description } = text;
    if (name === undefined && description === undefined) return;
    const existing = await this.retrieveObject(itemId);
    if (!existing || existing.type !== 'ITEM' || !existing.item_data)
      throw new AppError('This item was not found in Square.', 404);
    const { updated_at: _updatedAt, created_at: _createdAt, ...writable } = existing; // read-only in Square
    if (description === undefined) {
      await this.batchUpsert(
        { ...writable, item_data: { ...existing.item_data, name } },
        'Failed to update the name in Square',
      );
      return;
    }
    const {
      description: _description,
      description_plaintext: _plain, // read-only: Square makes it from the HTML
      ...itemData
    } = existing.item_data;
    const html = description
      .split(/\n{2,}/)
      .map((p) => p.trim())
      .filter(Boolean)
      .map((p) => `<p>${escapeHtml(p).replace(/\n/g, '<br>')}</p>`)
      .join('');
    await this.batchUpsert(
      {
        ...writable,
        item_data: { ...itemData, ...(name !== undefined ? { name } : {}), description_html: html },
      },
      name !== undefined
        ? 'Failed to update the name and description in Square'
        : 'Failed to update the description in Square',
    );
  }

  /**
   * Sets which photos an item shows and in what order. A photo left out is detached, not deleted: it stays in
   * Square's catalog and can be put back. Everything else on the item is sent back as it was read.
   */
  async setItemImageIds(itemId: string, imageIds: string[]): Promise<void> {
    const existing = await this.retrieveObject(itemId);
    if (!existing || existing.type !== 'ITEM' || !existing.item_data)
      throw new AppError('This item was not found in Square.', 404);
    const { updated_at: _updatedAt, created_at: _createdAt, ...writable } = existing; // read-only in Square
    await this.batchUpsert(
      { ...writable, item_data: { ...existing.item_data, image_ids: imageIds } },
      'Failed to update the item photos in Square',
    );
  }

  /**
   * Gives variations a SKU (the code Square's POS finds an item by, typed or scanned). Each variation is read from
   * Square and saved back with only its SKU changed; one that already has a SKU in Square is left alone (a SKU is
   * never overwritten) and is missing from the result. Returns the variation ids that were saved; throws when Square
   * refused any of them.
   */
  async setVariationSkus(skus: Record<string, string>): Promise<string[]> {
    const result = await this.setVariationFields(
      Object.fromEntries(Object.entries(skus).map(([id, sku]) => [id, { sku }])),
      { skipIfSkuSet: true },
    );
    if (result.failed.length) throw new Error(result.failed[0].error);
    return result.saved;
  }

  /**
   * Changes the SKU and/or barcode (UPC / EAN / JAN) of many variations, and nothing else: each variation is read
   * from Square and saved back as it was (its version included), with only the fields given replaced. A `upc` of
   * null clears the barcode. With `skipIfSkuSet`, a variation that already has a SKU in Square is left alone (a SKU
   * is never overwritten). Square saves each batch whole or not at all, so a batch it refuses because of what is in
   * it is split in halves and tried again, until only the variations it refuses fail, each with its own reason.
   */
  async setVariationFields(
    updates: Record<string, VariationFields>,
    opts: { skipIfSkuSet?: boolean } = {},
  ): Promise<VariationFieldsResult> {
    const result: VariationFieldsResult = { saved: [], skipped: [], failed: [] };
    const save = async (ids: string[]): Promise<void> => {
      const prepare = async () => {
        const read = await this.send(
          '/v2/catalog/batch-retrieve',
          { object_ids: ids },
          'Failed to read the items from Square',
        );
        const byId = new Map(((read.objects ?? []) as ExternalJson[]).map((o) => [o.id, o]));
        const objects: ExternalJson[] = [];
        const skipped: VariationFieldsResult['skipped'] = [];
        for (const id of ids) {
          const found = byId.get(id);
          const fields = updates[id];
          if (!found || found.type !== 'ITEM_VARIATION' || found.is_deleted) {
            skipped.push({ id, reason: 'Not found in Square.' });
            continue;
          }
          if (
            opts.skipIfSkuSet &&
            fields.sku !== undefined &&
            found.item_variation_data?.sku?.trim()
          ) {
            skipped.push({ id, reason: 'Already has a SKU in Square.' });
            continue;
          }
          const { updated_at: _updatedAt, created_at: _createdAt, ...writable } = found; // read-only in Square
          const { upc: oldUpc, ...data } = found.item_variation_data ?? {};
          const upc = fields.upc === undefined ? oldUpc : fields.upc || undefined; // left out = cleared
          objects.push({
            ...writable,
            item_variation_data: {
              ...data,
              ...(fields.sku !== undefined ? { sku: fields.sku } : {}),
              ...(upc ? { upc } : {}),
            },
          });
        }
        return { objects, skipped };
      };
      const write = (objects: ExternalJson[]) =>
        this.send(
          '/v2/catalog/batch-upsert',
          { idempotency_key: randomUUID(), batches: [{ objects }] },
          'Failed to save the variations in Square',
        );

      let prepared: Awaited<ReturnType<typeof prepare>> | null = null;
      try {
        prepared = await prepare();
        if (prepared.objects.length) {
          try {
            await write(prepared.objects);
          } catch (error) {
            // Changed in Square since it was read (someone edited it at the till): read again and try once more.
            if (!isVersionMismatch(error)) throw error;
            prepared = await prepare();
            if (prepared.objects.length) await write(prepared.objects);
          }
        }
        result.saved.push(...prepared.objects.map((o) => o.id as string));
        result.skipped.push(...prepared.skipped);
      } catch (error) {
        result.skipped.push(...(prepared?.skipped ?? []));
        const written = prepared?.objects.map((o) => o.id as string) ?? [];
        if (written.length > 1 && refusedForContent(error)) {
          const half = Math.ceil(written.length / 2);
          await save(written.slice(0, half));
          await save(written.slice(half));
          return;
        }
        const skippedIds = new Set(prepared?.skipped.map((s) => s.id));
        for (const id of ids)
          if (!skippedIds.has(id)) result.failed.push({ id, error: errorText(error) });
      }
    };
    for (const ids of chunks(Object.keys(updates), MAX_BATCH)) await save(ids);
    return result;
  }

  /**
   * Every SKU in Square's catalog (trimmed, in capitals), read page by page. Used to give out a SKU that nothing in
   * Square has yet, items deleted from our copy included.
   */
  async listAllVariationSkus(): Promise<string[]> {
    const skus: string[] = [];
    let cursor: string | undefined;
    for (let page = 0; page < MAX_LIST_PAGES; page++) {
      const query = new URLSearchParams({ types: 'ITEM_VARIATION' });
      if (cursor) query.set('cursor', cursor);
      const data = await this.send(
        `/v2/catalog/list?${query}`,
        undefined,
        'Failed to read the SKUs from Square',
      );
      for (const o of (data.objects ?? []) as ExternalJson[]) {
        const sku = o.item_variation_data?.sku;
        if (typeof sku === 'string' && sku.trim()) skus.push(sku.trim().toUpperCase());
      }
      cursor = data.cursor || undefined;
      if (!cursor) return skus;
    }
    throw new Error('Square returned too many pages of SKUs.');
  }

  /**
   * One REST call to Square's catalog (a POST with `body`, or a GET without), retried when Square asks us to slow
   * down (HTTP 429 / RATE_LIMITED): after the Retry-After it gives, else 1, 2 then 4 seconds, four tries in all.
   * An answer that is not JSON (an outage page) becomes a clear error rather than a parse error.
   */
  private async send(path: string, body: unknown, failureMessage: string): Promise<ExternalJson> {
    for (let attempt = 1; ; attempt++) {
      const response = await fetch(`${squareBaseUrl()}${path}`, {
        method: body === undefined ? 'GET' : 'POST',
        headers: this.restHeaders(),
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      });
      const data = parseJson(await response.text().catch(() => ''));
      if (response.ok && data) return data;
      const code: string | undefined = data?.errors?.[0]?.code;
      if ((response.status === 429 || code === 'RATE_LIMITED') && attempt < MAX_ATTEMPTS) {
        const retryAfter = Number(response.headers.get('retry-after'));
        await this.sleep(
          Number.isFinite(retryAfter) && retryAfter > 0
            ? retryAfter * 1000
            : 1000 * 2 ** (attempt - 1),
        );
        continue;
      }
      throw new SquareApiError(
        data?.errors?.[0]?.detail ||
          (data ? failureMessage : `${failureMessage} (Square answered ${response.status}).`),
        response.status,
        code,
      );
    }
  }

  /** Waits before a retry; replaced in tests so they don't wait. */
  sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

  /** Permanently removes pictures from Square's catalog. They must already be detached from the item. */
  async deleteImages(imageIds: string[]): Promise<void> {
    if (!imageIds.length) return;
    const response = await fetch(`${squareBaseUrl()}/v2/catalog/batch-delete`, {
      method: 'POST',
      headers: this.restHeaders(),
      body: JSON.stringify({ object_ids: imageIds }),
    });
    const data: ExternalJson = await response.json().catch(() => ({}));
    if (!response.ok)
      throw new Error(data?.errors?.[0]?.detail || 'Failed to delete the photo from Square');
  }

  /**
   * Adds photos to an item, each at most `maxSide` on its long side (see `processForSquare`; the first becomes the main picture).
   * Returns how many were saved, so a caller that deletes its own copies can check they all arrived.
   */
  async attachPhotos(
    itemId: string,
    name: string,
    photos: Buffer[],
    maxSide: PhotoSide,
  ): Promise<number> {
    let saved = 0;
    for (const [index, photo] of photos.entries()) {
      if (await this.attachPhoto(itemId, name, photo, maxSide, index === 0)) saved += 1;
    }
    return saved;
  }

  /**
   * Hides an item from (or shows it on) the website by adding or removing the "hidden from the website" category
   * in Square (CASHIER_CATEGORY_ID). The item is read from Square and saved back with only its categories
   * changed, so its variations, photos, taxes and every other setting stay exactly as they were.
   * Returns the item's category ids afterwards.
   */
  async setItemHidden(itemId: string, hidden: boolean): Promise<string[]> {
    const existing = await this.retrieveObject(itemId);
    if (!existing || existing.type !== 'ITEM' || !existing.item_data)
      throw new AppError('This item was not found in Square.', 404);
    // Square's own settings (online visibility, location availability) cannot be changed through the API
    // for this account, so say so rather than appear to show an item that would stay hidden.
    if (!hidden && isHiddenInSquareItself(existing))
      throw new AppError(
        'This product is hidden in Square itself (its online visibility or location availability). Show it in the Square Dashboard, then try again.',
        409,
      );
    if (!hidden && isArchived(existing))
      throw new AppError(
        'This product is archived in Square. Use "Unarchive & show" to put it back on the website.',
        409,
      );
    const categories = ((existing.item_data.categories ?? []) as { id: string }[]).filter(Boolean);
    const marked = categories.some((c) => c.id === CASHIER_CATEGORY_ID);
    if (marked === hidden) return categories.map((c) => c.id); // already in the wanted state: no write
    const next = hidden
      ? [...categories, { id: CASHIER_CATEGORY_ID }]
      : categories.filter((c) => c.id !== CASHIER_CATEGORY_ID);
    const { updated_at: _updatedAt, created_at: _createdAt, ...writable } = existing; // read-only in Square
    const saved = await this.batchUpsert(
      { ...writable, item_data: { ...existing.item_data, categories: next } },
      'Failed to update the item in Square',
    );
    return ((saved?.item_data?.categories ?? next) as { id: string }[]).map((c) => c.id);
  }

  /**
   * Takes an item off sale: archives it in Square (gone from the POS and Square Online; not deleted, and it can be
   * unarchived in the Square Dashboard) and adds the "hidden from the website" category, so our website hides it
   * whatever Square reports later. Like setItemHidden, everything else about the item is saved back as it was.
   * Returns the item's category ids afterwards and the ids of its variations.
   */
  async archiveAndHideItem(
    itemId: string,
  ): Promise<{ categoryIds: string[]; variationIds: string[] }> {
    const existing = await this.retrieveObject(itemId);
    if (!existing || existing.type !== 'ITEM' || !existing.item_data)
      throw new AppError('This item was not found in Square.', 404);
    const variationIds = ((existing.item_data.variations ?? []) as { id: string }[]).map(
      (v) => v.id,
    );
    const categories = ((existing.item_data.categories ?? []) as { id: string }[]).filter(Boolean);
    const marked = categories.some((c) => c.id === CASHIER_CATEGORY_ID);
    const next = marked ? categories : [...categories, { id: CASHIER_CATEGORY_ID }];
    if (marked && existing.item_data.is_archived === true)
      return { categoryIds: next.map((c) => c.id), variationIds }; // already done: no write
    const { updated_at: _updatedAt, created_at: _createdAt, ...writable } = existing; // read-only in Square
    const saved = await this.batchUpsert(
      { ...writable, item_data: { ...existing.item_data, categories: next, is_archived: true } },
      'Failed to archive the item in Square',
    );
    return {
      categoryIds: ((saved?.item_data?.categories ?? next) as { id: string }[]).map((c) => c.id),
      variationIds,
    };
  }

  /**
   * Undoes archiveAndHideItem: unarchives the item in Square and removes the "hidden from the website" category, leaving
   * everything else (stock included) as it is. `hiddenInSquare` is true when Square's own settings still keep it off
   * the website (online visibility or location turned off in the Square Dashboard), which the API can't change.
   */
  async unarchiveAndShowItem(
    itemId: string,
  ): Promise<{ categoryIds: string[]; hiddenInSquare: boolean }> {
    const existing = await this.retrieveObject(itemId);
    if (!existing || existing.type !== 'ITEM' || !existing.item_data)
      throw new AppError('This item was not found in Square.', 404);
    const hiddenInSquare = isHiddenInSquareItself(existing);
    const categories = ((existing.item_data.categories ?? []) as { id: string }[]).filter(Boolean);
    const next = categories.filter((c) => c.id !== CASHIER_CATEGORY_ID);
    if (next.length === categories.length && existing.item_data.is_archived !== true)
      return { categoryIds: next.map((c) => c.id), hiddenInSquare }; // nothing to undo: no write
    const { updated_at: _updatedAt, created_at: _createdAt, ...writable } = existing; // read-only in Square
    const saved = await this.batchUpsert(
      { ...writable, item_data: { ...existing.item_data, categories: next, is_archived: false } },
      'Failed to unarchive the item in Square',
    );
    return {
      categoryIds: ((saved?.item_data?.categories ?? next) as { id: string }[]).map((c) => c.id),
      hiddenInSquare,
    };
  }

  /**
   * Sets these variations' stock at our location to exactly 0, as one absolute count each (PHYSICAL_COUNT), so the
   * result is 0 whatever the count was. A variation whose stock wasn't tracked is counted from then on, at 0.
   */
  async setStockToZero(variationIds: string[]): Promise<void> {
    const locationId = squareLocationId();
    const occurredAt = new Date().toISOString();
    // Square takes at most 100 changes per call
    for (let i = 0; i < variationIds.length; i += 100) {
      await this.client.inventory.batchCreateChanges({
        idempotencyKey: randomUUID(),
        changes: variationIds.slice(i, i + 100).map((catalogObjectId) => ({
          type: 'PHYSICAL_COUNT' as const,
          physicalCount: {
            catalogObjectId,
            state: 'IN_STOCK' as const,
            locationId,
            quantity: '0',
            occurredAt,
          },
        })),
      });
    }
  }

  // Create a single catalog item scoped to this location only (not present at
  // other locations the merchant may have). Used by the cashier tool for two
  // workflows: convention one-offs (hidden from the storefront, chargeable in
  // Square POS) and website inventory entries (visible, stock-tracked).
  async createLocationItem(item: {
    name: string;
    description?: string;
    price: number; // smallest currency unit, e.g. cents
    photo?: { buffer: Buffer; maxSide: PhotoSide };
    hidden: boolean;
    categoryId?: string;
    /** Barcode (UPC / EAN / JAN), digits only; Square's POS scans it. */
    upc?: string;
    /** false: Square does not count it, so it can always be bought. Counted when left out. */
    trackInventory?: boolean;
  }) {
    const locationId = squareLocationId();
    const categories = this.categoriesFor(item.categoryId, item.hidden);

    const createdItem = await this.batchUpsert(
      {
        type: 'ITEM',
        id: '#item',
        present_at_all_locations: false,
        present_at_location_ids: locationId ? [locationId] : undefined,
        item_data: {
          name: item.name,
          description: item.description,
          // Square ignores ecom_visibility on write for this account (new
          // items auto-publish to Square Online regardless), and our own
          // storefront doesn't consult it anyway - it queries the catalog
          // directly. The real "hide from our website" signal is category
          // membership (see CASHIER_CATEGORY_ID).
          ecom_visibility: item.hidden ? EcomVisibility.Hidden : EcomVisibility.Visible,
          categories: categories.length > 0 ? categories : undefined,
          reporting_category: item.categoryId ? { id: item.categoryId } : undefined,
          variations: [
            {
              type: 'ITEM_VARIATION',
              id: '#item-variation',
              present_at_all_locations: false,
              present_at_location_ids: locationId ? [locationId] : undefined,
              item_variation_data: {
                item_id: '#item',
                name: 'Regular',
                pricing_type: 'FIXED_PRICING',
                price_money: { amount: item.price, currency: Currency.Cad },
                // the shop counts what it has: without this the stock set right after is not tracked
                track_inventory: item.trackInventory ?? true,
                ...(item.upc ? { upc: item.upc } : {}),
              },
            },
          ],
        },
      },
      'Failed to create Square catalog item',
    );

    if (createdItem?.id && item.photo)
      await this.attachPhoto(createdItem.id, item.name, item.photo.buffer, item.photo.maxSide);

    return createdItem;
  }

  /**
   * Saves the cashier's edits to an existing item: name, description, price (of the first variation), category,
   * hidden/visible, and optionally a new main photo or removing the photos. The item is read from Square and saved
   * back as it was (versions included, for Square's check that nobody changed it meanwhile), with only those fields
   * replaced: SKUs, barcodes, stock tracking, location settings, other variations and every other field stay.
   */
  async updateLocationItem(update: {
    itemId: string;
    name: string;
    description?: string;
    price: number; // smallest currency unit, e.g. cents
    hidden: boolean;
    categoryId?: string;
    photo?: { buffer: Buffer; maxSide: PhotoSide };
    removePhoto?: boolean;
  }) {
    const existing = await this.retrieveObject(update.itemId);
    if (!existing || existing.type !== 'ITEM' || !existing.item_data) {
      throw new Error(`Item ${update.itemId} not found`);
    }
    const [first, ...otherVariations] = (existing.item_data.variations ?? []) as ExternalJson[];
    if (!first || first.type !== 'ITEM_VARIATION') {
      throw new Error(`Item ${update.itemId} has no variation to update`);
    }

    // The cashier picks one shop category: the one it showed (the first that isn't the "not for the website" marker,
    // see `classify`). A new pick replaces that one and becomes the reporting category; the same pick changes
    // nothing. Any other category the item is in stays, and the marker follows `hidden`.
    const current = ((existing.item_data.categories ?? []) as { id: string }[]).filter(
      (c) => c?.id && c.id !== CASHIER_CATEGORY_ID,
    );
    const shownId = current[0]?.id;
    const changed = update.categoryId !== shownId;
    const others = current.filter(
      (c) => c.id !== update.categoryId && (!changed || c.id !== shownId),
    );
    const shop = this.categoriesFor(update.categoryId, false);
    const categories = [...shop, ...others, ...this.categoriesFor(undefined, update.hidden)];
    const oldReporting: { id: string } | undefined = existing.item_data.reporting_category;
    const reporting =
      update.categoryId && (changed || !oldReporting?.id)
        ? { id: update.categoryId }
        : oldReporting?.id && oldReporting.id !== (changed ? shownId : undefined)
          ? oldReporting
          : undefined;

    const { updated_at: _updatedAt, created_at: _createdAt, ...writable } = existing; // read-only in Square
    const {
      reporting_category: _reporting,
      categories: _categories,
      ...itemData
    } = existing.item_data;
    if (update.description !== undefined) {
      // a plain description replaces the formatted one (Square makes the plain-text copy itself)
      delete itemData.description_html;
      delete itemData.description_plaintext;
      itemData.description = update.description;
    }

    const updatedItem = await this.batchUpsert(
      {
        ...writable,
        item_data: {
          ...itemData,
          name: update.name,
          ecom_visibility: update.hidden ? EcomVisibility.Hidden : EcomVisibility.Visible,
          ...(categories.length ? { categories } : {}),
          ...(reporting ? { reporting_category: reporting } : {}),
          // a replacement photo is attached below, as the new main picture
          image_ids: update.removePhoto || update.photo ? [] : (existing.item_data.image_ids ?? []),
          variations: [
            {
              ...first,
              item_variation_data: {
                ...first.item_variation_data,
                pricing_type: 'FIXED_PRICING',
                price_money: { amount: update.price, currency: Currency.Cad },
              },
            },
            ...otherVariations,
          ],
        },
      },
      'Failed to update Square catalog item',
    );

    if (updatedItem?.id && update.photo)
      await this.attachPhoto(
        updatedItem.id,
        update.name,
        update.photo.buffer,
        update.photo.maxSide,
      );

    return updatedItem;
  }

  // Current IN_STOCK counts for the given item VARIATION ids at this location.
  // Square keeps one count per state (damaged, sold, reserved ...), so only the
  // in-stock one is asked for and read. A variation missing from the returned
  // map has no in-stock count: untracked in Square, or never counted in.
  async getInventoryCounts(variationIds: string[]): Promise<Record<string, number>> {
    if (variationIds.length === 0) return {};

    const locationId = squareLocationId();
    const page = await this.client.inventory.batchGetCounts({
      catalogObjectIds: variationIds,
      locationIds: locationId ? [locationId] : undefined,
      states: ['IN_STOCK'],
    });

    const counts: Record<string, number> = {};
    for await (const count of page) {
      if (count.state && count.state !== 'IN_STOCK') continue;
      if (count.catalogObjectId && count.quantity != null) {
        counts[count.catalogObjectId] = Number(count.quantity);
      }
    }
    return counts;
  }

  // Sets the starting stock count for a freshly-created variation. This is a
  // PHYSICAL_COUNT (an absolute snapshot), not an ADJUSTMENT, since there's
  // no prior state to transition from - the cashier tool is the one entering
  // the real-world count for the first time.
  //
  // Returns the in-stock count Square reports for the variation in its answer, or null when it reports none. That answer is the count as
  // set; reading the count back straight after (batch-retrieve) can still show the old number for a while.
  async setInitialInventoryCount(variationId: string, quantity: number): Promise<number | null> {
    const locationId = squareLocationId();

    const answer = await this.client.inventory.batchCreateChanges({
      idempotencyKey: randomUUID(),
      changes: [
        {
          type: 'PHYSICAL_COUNT' as const,
          physicalCount: {
            catalogObjectId: variationId,
            state: 'IN_STOCK' as const,
            locationId,
            quantity: String(quantity),
            occurredAt: new Date().toISOString(),
          },
        },
      ],
    });
    return inStockCount(answer?.counts, variationId);
  }

  /**
   * Changes a variation's stock by `delta` units as one Square adjustment (not an absolute count, so a sale at the till at the same moment is
   * not overwritten): a sale elsewhere moves units from IN_STOCK to SOLD, units coming back move from NONE to IN_STOCK.
   *
   * `idempotencyKey` and `occurredAt` name the change: a caller that tries again passes the same two, however much later, and the change
   * counts once. Within 12 hours the very same request is sent again. After that Square would refuse the old time (and may have
   * forgotten the key), so Square is first asked whether an earlier try was applied, and if not the change is sent with a later time and
   * a key of its own, again the same for each try of the next 12 hours. When Square cannot say, nothing is sent and this throws.
   *
   * Returns the in-stock count Square reports in its answer, or null when it reports none or nothing had to be sent.
   */
  async adjustStock(
    variationId: string,
    delta: number,
    idempotencyKey: string,
    occurredAt = new Date().toISOString(),
  ): Promise<number | null> {
    if (!delta) return null;
    const locationId = squareLocationId();
    const key = idempotencyKey.slice(0, MAX_KEY);
    const adjustment = {
      referenceId: key, // so a later try finds it
      catalogObjectId: variationId,
      fromLocationId: locationId,
      toLocationId: locationId,
      fromState: delta < 0 ? ('IN_STOCK' as const) : ('NONE' as const),
      toState: delta < 0 ? ('SOLD' as const) : ('IN_STOCK' as const),
      quantity: String(Math.abs(delta)),
      occurredAt,
    };
    const first = Date.parse(occurredAt);
    const steps = Math.max(0, Math.floor((Date.now() - first) / ADJUSTMENT_STEP_MS)) || 0;
    if (steps && (await this.adjustmentMade(adjustment))) return null;
    const suffix = steps ? `-r${steps}` : '';
    const answer = await this.client.inventory.batchCreateChanges({
      idempotencyKey: key.slice(0, MAX_KEY - suffix.length) + suffix,
      changes: [
        {
          type: 'ADJUSTMENT' as const,
          adjustment: steps
            ? {
                ...adjustment,
                occurredAt: new Date(first + steps * ADJUSTMENT_STEP_MS).toISOString(),
              }
            : adjustment,
        },
      ],
    });
    return inStockCount(answer?.counts, variationId);
  }

  /**
   * Did Square apply this adjustment in an earlier try? Known by its reference, or, for one made before references were sent, by being the
   * same change at the same moment.
   */
  private async adjustmentMade(wanted: {
    referenceId: string;
    catalogObjectId: string;
    fromState: string;
    toState: string;
    quantity: string;
    occurredAt: string;
  }): Promise<boolean> {
    const locationId = squareLocationId();
    const at = Date.parse(wanted.occurredAt);
    const changes = await this.client.inventory.batchGetChanges({
      catalogObjectIds: [wanted.catalogObjectId],
      locationIds: locationId ? [locationId] : undefined,
      types: ['ADJUSTMENT'],
      updatedAfter: new Date(at - 5 * 60_000).toISOString(),
    });
    for await (const { adjustment: made } of changes) {
      if (!made) continue;
      if (made.referenceId === wanted.referenceId) return true;
      if (
        !made.referenceId &&
        made.fromState === wanted.fromState &&
        made.toState === wanted.toState &&
        Number(made.quantity) === Number(wanted.quantity) &&
        Math.abs(Date.parse(made.occurredAt ?? '') - at) < 1000
      )
        return true;
    }
    return false;
  }
}
