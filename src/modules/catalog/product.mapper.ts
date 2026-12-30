import type { StorefrontModel, StorefrontProductRow } from '../../database/rows.js';
import { shownPrice } from '../sales/live-sales.js';

/** A product's 3D model for the storefront, or undefined when it has none (or a hidden one): the file's address and what it is. */
export function publicModel(
  model: StorefrontModel | null | undefined,
): StorefrontModel | undefined {
  if (!model || typeof model.url !== 'string' || !model.url) return undefined;
  return {
    url: model.url,
    kind: model.kind,
    label: model.label,
    heightMm: model.heightMm ?? null,
    posterUrl: model.posterUrl ?? null,
  };
}

const modelOf = (p: StorefrontProductRow): { model?: StorefrontModel } => {
  const model = publicModel(p.model);
  return model ? { model } : {};
};

/** Its photos' alt texts by address, or nothing when no photo has one. Plain text: a page must escape it. */
const altsOf = (p: StorefrontProductRow): { alts?: Record<string, string> } =>
  p.image_alts && Object.keys(p.image_alts).length ? { alts: p.image_alts } : {};

/** The product shape the storefront receives, built from a `storefront_products` row. */
export function publicProduct(p: StorefrontProductRow) {
  return {
    id: p.id,
    variationId: p.variation_id,
    name: p.name,
    series: p.series,
    character: p.character,
    // the version its box names and the kind of product: with the character they make the short name a product card shows
    version: p.product_version ?? null,
    productType: p.product_type ?? null,
    category: p.category,
    categoryId: p.category_id ?? null,
    images: p.images ?? [],
    // the photos that are transparent cut-outs: the storefront shows them on the shop background
    cutouts: p.cutout_images ?? [],
    // photos the admin moved or zoomed inside their square, by address (the rest sit in the middle)
    frames: p.photo_frames ?? {},
    ...altsOf(p),
    // its own price and struck-out price, or a live sale's (Admin > Sales; the same rule the cart is charged by)
    ...shownPrice(p),
    currency: p.currency,
    status: p.status,
    stockCount: p.stock_count,
    releaseMonth: p.release_month,
    orderByDate: p.order_by_date,
    rank: p.rank,
    maxPerCustomer: p.max_per_customer,
    // its 3D model, only when it has one shown on the website (the model's own sentence says what it is)
    ...modelOf(p),
  };
}
export type PublicProduct = ReturnType<typeof publicProduct>;
