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

/** The places a product's shipping is priced to, near to far (each one's city hall). */
const DESTINATIONS = [
  { country: 'CA', province: 'AB', city: 'Calgary', postalCode: 'T2P 2M5' },
  { country: 'CA', province: 'ON', city: 'Toronto', postalCode: 'M5H 2N2' },
  { country: 'CA', province: 'NS', city: 'Halifax', postalCode: 'B3J 3A5' },
  { country: 'US', province: 'NY', city: 'New York', postalCode: '10007' },
] as const satisfies readonly Omit<ShippingRequest, 'items'>[];

type SizedProduct = ProductSizeRow & { id: string; name: string; category: string | null };

/** Admin help with shipping costs. The sizes and prices are the ones checkout uses (ShippingRatesService). Changes nothing. */
@Injectable()
export class AdminShippingService {
  constructor(
    private readonly db: Db,
    private readonly store: StoreService,
    private readonly shipping: ShippingRatesService,
  ) {}

  async packedSizes() {
    const [products, categories, settings] = await Promise.all([
      this.db.many<SizedProduct>(
        `select sp.id, sp.name, sp.category, m.category_id, ${SIZE_FIELDS.map((f) => `m.${f}`).join(', ')}
           from public.storefront_products sp left join public.product_metadata m on m.square_item_id = sp.id
          order by lower(sp.category) nulls last, lower(sp.name), sp.id`,
      ),
      this.shipping.categorySizes(),
      this.store.settings(),
    ]);
    const counts: Record<SizeSource, number> = { product: 0, category: 0, shop: 0 };
    const usingDefault: Pick<SizedProduct, 'id' | 'name' | 'category'>[] = [];
    for (const p of products) {
      const { source } = packedSize(p, categories, settings);
      counts[source] += 1;
      if (source === 'shop') usingDefault.push({ id: p.id, name: p.name, category: p.category });
    }
    return { total: products.length, counts, usingDefault };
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
