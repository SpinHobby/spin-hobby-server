import { Injectable } from '@nestjs/common';
import { AppError, notFound } from '../../../common/errors.js';
import { Db } from '../../../database/db.service.js';
import { shownPrice, type SaleRow } from '../../sales/live-sales.js';
import {
  packedSize,
  SIZE_FIELDS,
  type ProductSizeRow,
  type SizeSource,
} from '../../shipping/packed-size.js';
import {
  ShippingRatesService,
  type ShippingRequest,
} from '../../shipping/shipping-rates.service.js';
import { StoreService } from '../../store/store.service.js';
import { AdminLog } from '../admin-log.service.js';
import type { PackedSizeItem } from './dto/packed-sizes.dto.js';

/** The places a product's shipping is priced to, near to far (each one's city hall). */
const DESTINATIONS = [
  { country: 'CA', province: 'AB', city: 'Calgary', postalCode: 'T2P 2M5' },
  { country: 'CA', province: 'ON', city: 'Toronto', postalCode: 'M5H 2N2' },
  { country: 'CA', province: 'NS', city: 'Halifax', postalCode: 'B3J 3A5' },
  { country: 'US', province: 'NY', city: 'New York', postalCode: '10007' },
] as const satisfies readonly Omit<ShippingRequest, 'items'>[];

type SizedProduct = ProductSizeRow & {
  id: string;
  name: string;
  category: string | null;
  price_cents: number;
  product_type: string | null;
  image: string | null;
};

/** Admin help with shipping costs: the sizes and prices are the ones checkout uses (ShippingRatesService). Writes only products' sizes. */
@Injectable()
export class AdminShippingService {
  constructor(
    private readonly db: Db,
    private readonly store: StoreService,
    private readonly shipping: ShippingRatesService,
    private readonly log: AdminLog,
  ) {}

  /**
   * Where the visible products' sizes come from. `usingDefault` are the products with no size of their own or from a category, and
   * `categories` the shop categories whose size would cover some of those (their subcategories' products too), each with how many.
   */
  async packedSizes() {
    const [products, categories, settings] = await Promise.all([
      this.db.many<SizedProduct>(
        `select sp.id, sp.name, sp.category, sp.price_cents, sp.product_type, sp.images[1] as image, m.category_id, ${SIZE_FIELDS.map((f) => `m.${f}`).join(', ')}
           from public.storefront_products sp left join public.product_metadata m on m.square_item_id = sp.id
          order by lower(sp.category) nulls last, lower(sp.name), sp.id`,
      ),
      this.shipping.categorySizes(),
      this.store.settings(),
    ]);
    const counts: Record<SizeSource, number> = { product: 0, category: 0, shop: 0 };
    const usingDefault = [];
    const covers = new Map<string, number>();
    for (const p of products) {
      const { size, source } = packedSize(p, categories, settings);
      counts[source] += 1;
      if (source !== 'shop') continue;
      usingDefault.push({
        id: p.id,
        name: p.name,
        category: p.category,
        /** The shop category, or null when `category` is only Square's (which can't hold a size) or there is none. */
        categoryId: p.category_id,
        imageUrl: p.image,
        priceCents: p.price_cents,
        productType: p.product_type,
        size,
      });
      // none of the categories above such a product has a size, so one given to any of them would reach it
      let at = p.category_id ? categories.get(p.category_id) : undefined;
      for (let n = 0; at && n < 10; n++) {
        covers.set(at.id, (covers.get(at.id) ?? 0) + 1);
        at = at.parent_id ? categories.get(at.parent_id) : undefined;
      }
    }
    const names = await this.db.many<{ id: string; name: string }>(
      'select id, name from public.store_categories where id = any($1::uuid[]) order by sort_order, name',
      [[...covers.keys()]],
    );
    return {
      total: products.length,
      counts,
      usingDefault,
      categories: names.map(({ id, name }) => ({
        id,
        name,
        parentId: categories.get(id)?.parent_id ?? null,
        products: covers.get(id) ?? 0,
      })),
    };
  }

  /** Saves each product's own packed size (a null part is cleared). All or nothing: an id that is not a product refuses them all. */
  savePackedSizes(adminId: string, items: PackedSizeItem[]) {
    return this.db.transaction(async (tx) => {
      const ids = items.map((i) => i.id);
      const known = new Set(
        (
          await this.db.many<{ id: string }>(
            'select square_item_id as id from public.catalog_products where square_item_id = any($1::text[])',
            [ids],
            tx,
          )
        ).map((r) => r.id),
      );
      const unknown = ids.filter((id) => !known.has(id));
      if (unknown.length)
        throw new AppError(`Product not found: ${unknown.join(', ')}. Nothing was saved.`, 404);
      // in id order, so two people saving the same products at once wait for each other instead of deadlocking
      await this.db.exec(
        `insert into public.product_metadata (square_item_id, ${SIZE_FIELDS.join(', ')})
         select * from unnest($1::text[], $2::int[], $3::int[], $4::int[], $5::int[]) as t(id, weight, length, width, height) order by t.id
         on conflict (square_item_id) do update set ${SIZE_FIELDS.map((f) => `${f} = excluded.${f}`).join(', ')}`,
        [
          ids,
          items.map((i) => i.weightG),
          items.map((i) => i.lengthCm),
          items.map((i) => i.widthCm),
          items.map((i) => i.heightCm),
        ],
        tx,
      );
      await this.log.write(
        adminId,
        'product.packed_sizes',
        'products',
        { count: items.length },
        tx,
      );
      return { saved: items.length };
    });
  }

  /**
   * The cheapest courier to each sample place for one of the product (its default variation), at the courier's full price. The range
   * runs over the live prices; the shop's flat prices make it only when there is no live one.
   */
  async range(squareItemId: string) {
    const product = await this.db.one<SaleRow & { variation_id: string | null }>(
      `select p.square_item_id as id, v.square_variation_id as variation_id, v.price_cents,
              sp.compare_at_cents, sp.status, sp.series, sp.category, sp.category_id
         from public.catalog_products p
         left join public.catalog_variations v on v.square_variation_id = p.default_variation_id
         left join public.storefront_products sp on sp.id = p.square_item_id
        where p.square_item_id = $1`,
      [squareItemId],
    );
    if (!product) throw notFound('Product');
    if (!product.variation_id)
      throw new AppError('This product has nothing to sell, so there is nothing to ship.');
    const settings = await this.store.settings();
    const { priceCents } = shownPrice(product);
    const items = [{ variationId: product.variation_id, quantity: 1 }];
    const quotes = await Promise.all(
      DESTINATIONS.map((to) => this.shipping.options({ ...to, items }, settings, priceCents)),
    );
    const destinations = quotes.map(({ live, options: [cheapest] }, i) => ({
      place: `${DESTINATIONS[i].city}, ${DESTINATIONS[i].province}`,
      live,
      carrier: cheapest.carrier,
      service: cheapest.service,
      cents: cheapest.fullCents,
    }));
    const anyLive = destinations.some((d) => d.live);
    const range = destinations.filter((d) => d.live === anyLive).map((d) => d.cents);
    return {
      liveRates: this.shipping.liveReady(settings),
      parcel: await this.shipping.parcel(items, settings),
      priceCents,
      freeShippingThresholdCents: Number(settings.free_shipping_threshold_cents),
      /** The item alone reaches the free-shipping amount, so the shop pays the cheapest courier. */
      shipsFree: quotes[0].options[0].free,
      lowCents: Math.min(...range),
      highCents: Math.max(...range),
      destinations,
    };
  }
}
