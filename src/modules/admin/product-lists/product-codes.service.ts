import { Injectable, Logger } from '@nestjs/common';
import { AppError, errorText, notFound } from '../../../common/errors.js';
import { squareAccessToken } from '../../../config/square.config.js';
import { Db, type Queryable } from '../../../database/db.service.js';
import { SquareCatalogClient } from '../../../integrations/square/square-catalog.client.js';
import { isManualId } from '../../catalog/manual-id.js';
import { SquareSyncService } from '../../square-sync/square-sync.service.js';
import { AdminLog } from '../admin-log.service.js';
import type { SkuAssignmentDto } from './dto/product-lists.dto.js';
import { allocateSkus, isShopNumberSku, skuKey } from './sku-allocator.js';
import { parseUpc, upcForms } from './upc.js';

// The codes on a product list row: the shop's 5-digit item id (saved as the variation's SKU) and the barcode (UPC / JAN).
// Both are saved in Square first, for Square products, so the till finds the item by them and the next sync brings back
// the same values; then in our copy. A hand-entered product only has our copy.

/** Held while SKUs are checked and saved, so two people never give out the same number. */
const SKU_LOCK_KEY = 5_1215_2026;

/** Every SKU our database knows: all variations (retired, unsellable and hand-entered too) and eBay listings. */
const ALL_DB_SKUS = `select sku from public.catalog_variations where nullif(btrim(sku), '') is not null
  union select sku from public.ebay_listings`;

/** A variation with what deciding about its SKU or barcode needs. */
const VARIATION = `select v.square_variation_id as variation_id, v.square_item_id as item_id, p.name, nullif(btrim(v.name), '') as variation_name,
    nullif(btrim(v.sku), '') as sku, p.source, p.is_active, p.replaced_by,
    (select count(*)::int from public.catalog_variations sv where sv.square_item_id = p.square_item_id and sv.is_sellable) as variation_count
  from public.catalog_variations v join public.catalog_products p on p.square_item_id = v.square_item_id`;

interface VariationInfo {
  variation_id: string;
  item_id: string;
  name: string;
  variation_name: string | null;
  sku: string | null;
  source: 'square' | 'manual';
  is_active: boolean;
  replaced_by: string | null;
  variation_count: number;
}

const nameOf = (v: VariationInfo) =>
  v.variation_count > 1 && v.variation_name ? `${v.name} – ${v.variation_name}` : v.name;
const inSquare = (v: VariationInfo) => v.source === 'square' && !isManualId(v.item_id);
const retired = (v: VariationInfo) => !v.is_active || v.replaced_by !== null;

@Injectable()
export class ProductCodesService {
  private readonly logger = new Logger(ProductCodesService.name);

  constructor(
    private readonly db: Db,
    private readonly square: SquareCatalogClient,
    private readonly sync: SquareSyncService,
    private readonly log: AdminLog,
  ) {}

  /** The SKUs the selected variations without one would get. Nothing is saved. */
  async previewSkus(variationIds: string[]) {
    const found = await this.variations(variationIds);
    const assignments: { variationId: string; itemId: string; name: string; sku: string }[] = [];
    const skipped: { variationId: string; name: string; reason: string; sku: string | null }[] = [];
    const needing: VariationInfo[] = [];
    for (const id of variationIds) {
      const v = found.get(id);
      // the id stands in for the name, so the screen still has something to show
      if (!v) skipped.push({ variationId: id, name: id, reason: 'Not found.', sku: null });
      else if (v.sku)
        skipped.push({
          variationId: id,
          name: nameOf(v),
          reason: 'Already has a SKU.',
          sku: v.sku,
        });
      else if (retired(v))
        skipped.push({ variationId: id, name: nameOf(v), reason: 'Retired.', sku: null });
      else needing.push(v);
    }
    if (needing.length) {
      const fresh = allocateSkus(await this.takenSkus(), needing.length);
      needing.forEach((v, i) =>
        assignments.push({
          variationId: v.variation_id,
          itemId: v.item_id,
          name: nameOf(v),
          sku: fresh[i],
        }),
      );
    }
    return { assignments, skipped };
  }

  /**
   * Saves the SKUs a preview gave out. Checked again first, under a lock: if any was taken since the preview nothing is
   * saved (409). A variation that got a SKU meanwhile, or that Square refuses, is reported in `failed` and left as it is.
   *
   * A SKU Square accepted is saved, whatever happens here afterwards: Square can't be rolled back with our database.
   * So it is recorded (our copy, the audit log, a refresh from Square) outside the locked transaction, even when that
   * transaction fails, and a failure here leaves our copy to the next sync rather than reporting the SKU as not saved.
   */
  async applySkus(adminId: string, assignments: SkuAssignmentDto[]) {
    for (const a of assignments)
      if (!isShopNumberSku(a.sku))
        throw new AppError(`"${a.sku}" is not a 5-digit SKU from 10000 to 99999.`);

    const failed: { variationId: string; name: string; error: string }[] = [];
    const ready: (SkuAssignmentDto & { info: VariationInfo })[] = [];
    const savedInSquare = new Set<string>();
    const savedHere = new Set<string>();
    try {
      const local = await this.db.transaction(async (tx) => {
        await this.db.exec('select pg_advisory_xact_lock($1)', [SKU_LOCK_KEY], tx);
        const taken = new Set((await this.takenSkus(tx)).map(skuKey));
        if (assignments.some((a) => taken.has(skuKey(a.sku))))
          throw new AppError('Some SKUs were taken since the preview. Preview again.', 409);

        const found = await this.variations(
          assignments.map((a) => a.variationId),
          tx,
        );
        for (const a of assignments) {
          const v = found.get(a.variationId);
          const name = v ? nameOf(v) : a.variationId;
          if (!v) failed.push({ variationId: a.variationId, name, error: 'Not found.' });
          else if (v.sku)
            failed.push({
              variationId: a.variationId,
              name,
              error: `Already has the SKU ${v.sku}.`,
            });
          else if (retired(v)) failed.push({ variationId: a.variationId, name, error: 'Retired.' });
          else ready.push({ ...a, info: v });
        }

        // Square first: a SKU only counts once the till can find it. One it already has a SKU for is never overwritten.
        const forSquare = ready.filter((a) => inSquare(a.info));
        if (forSquare.length) {
          const result = await this.square.setVariationFields(
            Object.fromEntries(forSquare.map((a) => [a.variationId, { sku: a.sku }])),
            { skipIfSkuSet: true },
          );
          for (const id of result.saved) savedInSquare.add(id);
          const problems = new Map<string, string>([
            ...result.skipped.map((s) => [s.id, s.reason] as const),
            ...result.failed.map((f) => [f.id, f.error] as const),
          ]);
          for (const a of forSquare)
            if (!savedInSquare.has(a.variationId))
              failed.push({
                variationId: a.variationId,
                name: nameOf(a.info),
                error: problems.get(a.variationId) ?? 'Square did not save it.',
              });
        }

        // A hand-entered product's SKU lives only here, so it is written under the lock (and counts once committed).
        const result = { saved: [] as string[], failed: [] as typeof failed };
        for (const a of ready.filter((r) => !inSquare(r.info))) {
          if (await this.recordSku(a.variationId, a.sku, tx)) result.saved.push(a.variationId);
          else
            result.failed.push({
              variationId: a.variationId,
              name: nameOf(a.info),
              error: 'Already has a SKU.',
            });
        }
        return result;
      });
      for (const id of local.saved) savedHere.add(id);
      failed.push(...local.failed);
    } catch (error) {
      if (!savedInSquare.size) throw error;
      this.logger.error(
        `Saving SKUs failed after Square saved ${savedInSquare.size} of them: ${errorText(error)}`,
      );
      for (const a of ready)
        if (!inSquare(a.info))
          failed.push({
            variationId: a.variationId,
            name: nameOf(a.info),
            error: `Not saved: ${errorText(error)}`,
          });
    }

    const saved: { variationId: string; sku: string }[] = [];
    const itemsToSync = new Set<string>();
    for (const a of ready) {
      if (savedInSquare.has(a.variationId)) {
        // our copy, never over a SKU it has; when that fails, the refresh below (or the next sync) brings Square's
        await this.recordSku(a.variationId, a.sku).catch((error: unknown) =>
          this.logger.warn(`Copying SKU ${a.sku} to ${a.variationId} failed: ${errorText(error)}`),
        );
        itemsToSync.add(a.info.item_id);
      } else if (!savedHere.has(a.variationId)) continue;
      saved.push({ variationId: a.variationId, sku: a.sku });
    }
    if (saved.length) {
      const skus = Object.fromEntries(saved.map((s) => [s.variationId, s.sku]));
      await this.log
        .write(adminId, 'products.skus_assigned', 'product-lists', { skus })
        .catch((error: unknown) =>
          this.logger.error(
            `Could not log the SKUs assigned ${JSON.stringify(skus)}: ${errorText(error)}`,
          ),
        );
    }
    if (itemsToSync.size)
      await this.sync
        .syncItems([...itemsToSync])
        .catch((e) => this.logger.warn(`Refreshing items after new SKUs failed: ${errorText(e)}`));
    return { saved, failed };
  }

  /**
   * Writes a variation's SKU unless it has another one already (true when it now holds this one, a sync having
   * copied it from Square first included).
   */
  private async recordSku(variationId: string, sku: string, tx?: Queryable) {
    const row = await this.db.one(
      `update public.catalog_variations set sku = $2
        where square_variation_id = $1 and (nullif(btrim(sku), '') is null or upper(btrim(sku)) = upper($2))
        returning square_variation_id`,
      [variationId, sku],
      tx,
    );
    return row !== null;
  }

  /**
   * Sets (or, with an empty value, clears) a variation's barcode. A wrong check digit or a code another product already
   * has is saved anyway, with a warning. The product's JAN follows when it has a single variation to sell.
   */
  async setUpc(adminId: string, variationId: string, raw: string) {
    const parsed = parseUpc(raw);
    if (parsed.error) throw new AppError(parsed.error);
    const code = parsed.code;
    const v = (await this.variations([variationId])).get(variationId);
    if (!v) throw notFound('Variation');

    const warnings: string[] = [];
    if (code && !parsed.checkDigitOk)
      warnings.push(
        "The last digit (check digit) doesn't match: check the number was typed or scanned right.",
      );
    if (code) {
      const others = await this.db.many<{ name: string }>(
        `select distinct p.name from public.catalog_products p
          where p.square_item_id <> $2 and (
            exists (select 1 from public.catalog_variations cv where cv.square_item_id = p.square_item_id and btrim(cv.upc) = any($1::text[]))
            or exists (select 1 from public.product_metadata m where m.square_item_id = p.square_item_id and btrim(m.jan_code) = any($1::text[])))
          order by p.name limit 3`,
        [upcForms(code), v.item_id],
      );
      if (others.length)
        warnings.push(
          `Another product already has this code: ${others.map((o) => o.name).join(', ')}.`,
        );
    }

    if (inSquare(v)) {
      // Square takes 12-14 digits here. An 8-digit code is kept as scanned, so the till still finds it by that scan,
      // but Square then can't edit the barcode in its Dashboard or POS (this page still can).
      if (parsed.kind === 'EAN-8')
        warnings.push(
          "Saved as the 8-digit code, so the till finds it when scanned. Square's Dashboard and POS can't edit an 8-digit barcode: change or clear it here.",
        );
      const result = await this.square.setVariationFields({ [variationId]: { upc: code } });
      if (!result.saved.includes(variationId))
        throw new AppError(
          `Square refused the barcode: ${result.failed[0]?.error ?? result.skipped[0]?.reason ?? 'unknown reason'}`,
          502,
        );
    }
    await this.db.exec(
      'update public.catalog_variations set upc = $2 where square_variation_id = $1',
      [variationId, code],
    );
    if (v.variation_count === 1) {
      const holder = code
        ? await this.db.one<{ name: string }>(
            `select p.name from public.product_metadata m join public.catalog_products p on p.square_item_id = m.square_item_id
              where m.jan_code = $1 and m.square_item_id <> $2`,
            [code, v.item_id],
          )
        : null;
      if (holder) warnings.push(`Not saved as the product's JAN: ${holder.name} already has it.`);
      else
        await this.db
          .exec(
            `insert into public.product_metadata (square_item_id, jan_code) values ($1, $2)
             on conflict (square_item_id) do update set jan_code = excluded.jan_code`,
            [v.item_id, code],
          )
          .catch((error: unknown) => {
            // taken at the same moment by another product (jan_code is unique)
            if ((error as { code?: string })?.code !== '23505') throw error;
            warnings.push("Not saved as the product's JAN: another product already has it.");
          });
    }
    await this.log.write(adminId, 'products.upc_set', v.item_id, { variationId, upc: code });
    return { upc: code, warnings };
  }

  private async variations(ids: string[], tx?: Queryable) {
    const rows = await this.db.many<VariationInfo>(
      `${VARIATION} where v.square_variation_id = any($1::text[])`,
      [ids],
      tx,
    );
    return new Map(rows.map((r) => [r.variation_id, r]));
  }

  /** Every SKU in use, in our database and in Square (when Square is set up). */
  private async takenSkus(tx?: Queryable): Promise<string[]> {
    const rows = await this.db.many<{ sku: string }>(ALL_DB_SKUS, [], tx);
    let inSquareNow: string[] = [];
    if (squareAccessToken())
      inSquareNow = await this.square.listAllVariationSkus().catch((error: unknown) => {
        throw new AppError(`Could not read the SKUs in Square: ${errorText(error)}`, 502);
      });
    return [...rows.map((r) => r.sku), ...inSquareNow];
  }
}
