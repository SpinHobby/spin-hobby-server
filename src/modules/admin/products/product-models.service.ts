import { Injectable } from '@nestjs/common';
import { AppError, notFound } from '../../../common/errors.js';
import { Db, type Queryable } from '../../../database/db.service.js';
import type { ProductModelRow } from '../../../database/rows.js';
import { AdminLog } from '../admin-log.service.js';
import {
  heightMm,
  modelKind,
  modelLabel,
  modelUrl,
  posterUrl,
  type ModelKind,
} from './product-model.js';

/** A product's 3D model as staff see it (shoppers get the same without `hidden`, and only when it is not hidden). */
export interface StaffProductModel {
  url: string;
  kind: ModelKind;
  label: string;
  heightMm: number | null;
  posterUrl: string | null;
  hidden: boolean;
  updatedAt: string;
}

const staffModel = (r: ProductModelRow): StaffProductModel => ({
  url: r.model_url,
  kind: r.kind,
  label: r.label,
  heightMm: r.height_mm,
  posterUrl: r.poster_url,
  hidden: r.hidden,
  updatedAt: r.updated_at,
});

/** A model to write, checked by the same rules as staff's PUT /admin/products/:id/model (ProductModelDto). */
export function checkedModel(model: Omit<StaffProductModel, 'updatedAt'>) {
  if (typeof model.hidden !== 'boolean') throw new AppError('"hidden" must be true or false.');
  return {
    url: modelUrl(model.url),
    kind: modelKind(model.kind),
    label: modelLabel(model.label),
    heightMm: heightMm(model.heightMm),
    posterUrl: posterUrl(model.posterUrl),
    hidden: model.hidden,
  };
}

/**
 * Each product's 3D model (product_models): the address of its model file, what kind of model it is, the sentence shown with it and the
 * item's real height. Only the address is kept: the file is stored elsewhere and never fetched or carried by the shop. The storefront view
 * shows the model of a product that has one and is not hidden.
 */
@Injectable()
export class ProductModelsService {
  constructor(
    private readonly db: Db,
    private readonly log: AdminLog,
  ) {}

  /** The product's model, hidden or not; null when it has none. */
  async get(itemId: string): Promise<StaffProductModel | null> {
    const row = await this.db.one<ProductModelRow>(
      'select * from public.product_models where square_item_id = $1',
      [itemId],
    );
    return row ? staffModel(row) : null;
  }

  /** Sets the product's model (all of it: one model per product). */
  async set(
    adminId: string,
    itemId: string,
    model: Omit<StaffProductModel, 'updatedAt'>,
  ): Promise<StaffProductModel> {
    const product = await this.db.one(
      'select 1 from public.catalog_products where square_item_id = $1',
      [itemId],
    );
    if (!product) throw notFound('Product');
    const row = await this.write(itemId, model);
    await this.log.write(adminId, 'product.model_set', itemId, {
      kind: model.kind,
      heightMm: model.heightMm,
      hidden: model.hidden,
    });
    return staffModel(row!);
  }

  /**
   * Writes the product's model (checked by `checkedModel`), replacing what is there; with `overHiddenOnly`, only when the product has no
   * model or its model is hidden (a shown model is left exactly as it is, and null is returned). The product must exist; no log line is
   * written here. Used by `set` and by the 3D model jobs inside their own transactions.
   */
  async write(
    itemId: string,
    model: Omit<StaffProductModel, 'updatedAt'>,
    tx?: Queryable,
    overHiddenOnly = false,
  ): Promise<ProductModelRow | null> {
    const m = checkedModel(model);
    return this.db.one<ProductModelRow>(
      `insert into public.product_models (square_item_id, model_url, kind, label, height_mm, poster_url, hidden)
       values ($1, $2, $3, $4, $5, $6, $7)
       on conflict (square_item_id) do update set model_url = excluded.model_url, kind = excluded.kind, label = excluded.label,
         height_mm = excluded.height_mm, poster_url = excluded.poster_url, hidden = excluded.hidden
       ${overHiddenOnly ? 'where public.product_models.hidden' : ''}
       returning *`,
      [itemId, m.url, m.kind, m.label, m.heightMm, m.posterUrl, m.hidden],
      tx,
    );
  }

  /** Forgets the product's model (the file itself, kept elsewhere, is not touched). */
  async remove(adminId: string, itemId: string): Promise<boolean> {
    const gone = await this.db.one(
      'delete from public.product_models where square_item_id = $1 returning square_item_id',
      [itemId],
    );
    if (gone) await this.log.write(adminId, 'product.model_removed', itemId);
    return Boolean(gone);
  }
}
