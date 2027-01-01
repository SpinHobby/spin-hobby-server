import { afterAll, describe, expect, it } from 'vitest';
import { startShop } from '../support/shop.js';

const shop = await startShop();
afterAll(shop.close);
const { http, pglite } = shop;

describe('storefront catalog', () => {
  it('lists visible products in the public shape and hides hidden ones', async () => {
    const res = await http.get('/products?limit=60').expect(200);
    expect(res.body.total).toBe(5);
    expect(res.body.items.map((p: any) => p.id)).not.toContain('HID1');
    const fig = res.body.items.find((p: any) => p.id === 'FIG1');
    expect(fig).toEqual({
      id: 'FIG1',
      variationId: 'FIG1_V',
      name: 'Rem 1/7 Scale Figure',
      series: 'Re:Zero',
      character: null,
      version: null,
      productType: null,
      category: 'Scale Figures',
      categoryId: null,
      images: ['https://img/fig1.jpg'],
      cutouts: [],
      frames: {},
      priceCents: 22900,
      compareAtCents: null,
      currency: 'CAD',
      status: 'pre',
      stockCount: null,
      releaseMonth: '2027-03-01',
      orderByDate: expect.stringMatching(/^\d{4}-\d{2}-\d{2}T/),
      rank: 1,
      maxPerCustomer: null,
    });
  });

  it('gives search engines every visible product with its description, JAN code and category path', async () => {
    const res = await http.get('/products/feed').expect(200);
    const ids = res.body.items.map((p: any) => p.id);
    expect(ids).toHaveLength(5);
    expect(ids).not.toContain('HID1');
    const fig = res.body.items.find((p: any) => p.id === 'FIG1');
    expect(fig).toMatchObject({
      id: 'FIG1',
      name: 'Rem 1/7 Scale Figure',
      priceCents: 22900,
      status: 'pre',
    });
    expect(fig).toHaveProperty('description');
    expect(fig).toHaveProperty('janCode');
    expect(fig).toHaveProperty('categoryPath');
    expect(fig).toHaveProperty('manufacturer');
    expect(fig.createdAt).toEqual(expect.any(String));
  });

  it("gives the feed Square's barcode when the product details have none (Google Shopping's GTIN)", async () => {
    await pglite.query(
      "update public.catalog_variations set upc = '4549660000001' where square_variation_id = 'PRZ1_V'",
    );
    const items = (await http.get('/products/feed').expect(200)).body.items;
    expect(items.find((p: any) => p.id === 'PRZ1').janCode).toBe('4549660000001');
    expect(items.find((p: any) => p.id === 'FIG1').janCode).toBe('4580000000001'); // ours wins
    await pglite.query(
      "update public.catalog_variations set upc = null where square_variation_id = 'PRZ1_V'",
    );
  });

  it('filters by series address form, whatever the punctuation', async () => {
    expect((await http.get('/products?series=re-zero')).body.items.map((p: any) => p.id)).toEqual([
      'FIG1',
    ]);
    expect((await http.get('/products?series=RE-ZERO')).body.items.map((p: any) => p.id)).toEqual([
      'FIG1',
    ]);
    expect((await http.get('/products?series=no-such-series')).body.items).toEqual([]);
  });

  it('ignores accents, case and punctuation in a search', async () => {
    for (const q of ['r%C3%A9m', 're%20zero', 'RE-ZERO', 'rem%201%2F7', 'rem%20%201-7'])
      expect((await http.get(`/products?q=${q}`)).body.items.map((p: any) => p.id)).toEqual([
        'FIG1',
      ]);
  });

  it('understands synonyms, Japanese names, plurals and filters written in the search', async () => {
    const ids = async (q: string) =>
      (await http.get(`/products?q=${encodeURIComponent(q)}&limit=60`)).body.items
        .map((p: any) => p.id)
        .sort();
    expect(await ids('rezero')).toEqual(['FIG1']);
    expect(await ids('リゼロ')).toEqual(['FIG1']);
    expect(await ids('初音ミク')).toEqual(['PRZ1']); // "Miku Prize Figure" only says Miku
    expect(await ids('pins')).toEqual(['BDG1']); // a badge, and never "Spin" anything
    expect(await ids('plushies')).toEqual(['OLD1']);
    expect(await ids('figures under $70')).toEqual(['CHB1', 'PRZ1']);
    const pre = (await http.get('/products?q=figure%20pre-order')).body;
    expect(pre.items.map((p: any) => p.id)).toEqual(['FIG1']);
    expect(pre.understood).toEqual(['pre-orders']);
  });

  it('suggests products and series while typing', async () => {
    const res = (await http.get('/products/suggest?q=re%20zer').expect(200)).body;
    expect(res.products.map((p: any) => p.id)).toEqual(['FIG1']);
    expect(res.series).toEqual([{ name: 'Re:Zero', slug: 're-zero', count: 1 }]);
    expect((await http.get('/products/suggest?q=').expect(200)).body).toEqual({
      success: true,
      products: [],
      series: [],
      categories: [],
    });
  });

  it('offers the search with its typos fixed when nothing matches', async () => {
    const typo = (await http.get('/products?q=reem%20figur')).body;
    expect(typo.items).toEqual([]);
    expect(typo.didYouMean).toBe('rem figure');
    expect(
      (await http.get(`/products?q=${encodeURIComponent(typo.didYouMean)}`)).body.items.map(
        (p: any) => p.id,
      ),
    ).toEqual(['FIG1']);
    // nothing close, or a fix that still finds nothing under the same filters: no suggestion
    expect((await http.get('/products?q=zzzzqqq')).body.didYouMean).toBeUndefined();
    expect((await http.get('/products?q=reem&status=out')).body.didYouMean).toBeUndefined();
    expect((await http.get('/products?q=rem')).body.didYouMean).toBeUndefined();
  });

  it('finds products through typos straight away, and says they are close matches', async () => {
    const res = (await http.get('/products?q=mikku%20prize%20figuer')).body;
    expect(res.items.map((p: any) => p.id)).toEqual(['PRZ1']);
    expect(res.closeMatches).toBe(true);
    expect(res.didYouMean).toBe('miku prize figure');
    expect(
      (await http.get('/products/suggest?q=mikku')).body.products.map((p: any) => p.id),
    ).toEqual(['PRZ1']);
    // short words have too many neighbours to guess at, and exact results are not "close"
    expect((await http.get('/products?q=reem')).body.items).toEqual([]);
    expect((await http.get('/products?q=miku')).body.closeMatches).toBeUndefined();
  });

  it('puts what shoppers view and add to cart first among equally good matches', async () => {
    const ids = async () => (await http.get('/products?q=figure')).body.items.map((p: any) => p.id);
    await pglite.query(
      `insert into public.analytics_daily (day, event, product_id, count) values
        (current_date, 'product_view', 'CHB1', 5), (current_date, 'add_to_cart', 'PRZ1', 1),
        (current_date - 90, 'product_view', 'FIG1', 50)`,
    );
    expect(await ids()).toEqual(['CHB1', 'PRZ1', 'FIG1']); // FIG1's views are too old to count

    // most items are one of a kind, so a sale lifts the rest of its series: a sold Re:Zero one-off lifts the Rem figure
    await pglite.query(
      "update public.product_metadata set series = 'Re:Zero' where square_item_id = 'HID1'",
    );
    const order = await pglite.query<{ id: number }>(
      `insert into public.orders (status, provider, subtotal_cents, shipping_cents, total_cents, shipping_method, billing_email,
         billing_address, shipping_address) values ('paid', 'square', 1000, 0, 1000, 'standard', 'fan@example.com', '{}', '{}')
       returning id`,
    );
    await pglite.query(
      `insert into public.order_items (order_id, square_item_id, square_variation_id, name, unit_price_cents, quantity)
       values ($1, 'HID1', 'HID1_V', 'Hidden Convention One-off', 1000, 1)`,
      [order.rows[0].id],
    );
    expect(await ids()).toEqual(['FIG1', 'CHB1', 'PRZ1']);

    // what can't be bought any more goes after what can, however popular
    await pglite.query(
      "update public.inventory_snapshots set quantity = 0 where square_variation_id = 'CHB1_V'",
    );
    expect(await ids()).toEqual(['FIG1', 'PRZ1', 'CHB1']);

    await pglite.query(
      "update public.inventory_snapshots set quantity = 2 where square_variation_id = 'CHB1_V'",
    );
    await pglite.query('delete from public.orders where id = $1', [order.rows[0].id]);
    await pglite.query(
      "update public.product_metadata set series = null where square_item_id = 'HID1'",
    );
    await pglite.query('delete from public.analytics_daily');
  });

  it('derives status from stock and pre-order dates like the storefront expects', async () => {
    const res = await http.get('/products?limit=60').expect(200);
    const status = Object.fromEntries(res.body.items.map((p: any) => [p.id, p.status]));
    expect(status).toMatchObject({
      FIG1: 'pre',
      PRZ1: 'in',
      CHB1: 'low',
      BDG1: 'out',
      OLD1: 'closed',
    });
  });

  it('filters by category, status, price and search (series / JAN) and pages with a cursor', async () => {
    expect(
      (await http.get('/products?category=Prize%20Figures')).body.items.map((p: any) => p.id),
    ).toEqual(['PRZ1']);
    expect(
      (await http.get('/products?status=in,low&sort=price_asc')).body.items.map((p: any) => p.id),
    ).toEqual(['PRZ1', 'CHB1']);
    expect(
      (await http.get('/products?min=50&max=100')).body.items.map((p: any) => p.id).sort(),
    ).toEqual(['CHB1', 'OLD1']);
    expect((await http.get('/products?min=25&max=39')).body.items).toEqual([]); // max is exclusive ($39 falls in the next bucket)
    expect((await http.get('/products?q=re:zero')).body.items.map((p: any) => p.id)).toEqual([
      'FIG1',
    ]);
    expect((await http.get('/products?q=4580000000001')).body.items.map((p: any) => p.id)).toEqual([
      'FIG1',
    ]);
    expect((await http.get('/products?q=100%25')).body.items).toEqual([]); // LIKE wildcards are escaped
    // each word on its own, across fields: "rem" is in the name, "re:zero" in the series
    expect((await http.get('/products?q=rem%20re:zero')).body.items.map((p: any) => p.id)).toEqual([
      'FIG1',
    ]);
    expect((await http.get('/products?q=figure%20rem')).body.items.map((p: any) => p.id)).toEqual([
      'FIG1',
    ]);
    const first = (await http.get('/products?limit=2&sort=price_desc')).body;
    expect(first.cursor).toBe('2');
    const second = (await http.get(`/products?limit=2&sort=price_desc&cursor=${first.cursor}`))
      .body;
    expect([...first.items, ...second.items].map((p: any) => p.id)).toEqual([
      'FIG1',
      'CHB1',
      'OLD1',
      'PRZ1',
    ]);
  });

  it('serves facets, shortcut lists and the homepage payload', async () => {
    const facets = (await http.get('/products/facets').expect(200)).body;
    expect(facets.status).toEqual({ in: 2, pre: 1, out: 2 });
    expect(facets.price.map((b: any) => b.count)).toEqual([1, 3, 0, 1]); // $18 | $39 $55 $64 | - | $229
    expect((await http.get('/products/preorders')).body.items.map((p: any) => p.id)).toEqual([
      'FIG1',
    ]);
    expect((await http.get('/products/ranking')).body.items.map((p: any) => p.id)).toEqual([
      'FIG1',
      'PRZ1',
    ]);
    const home = (await http.get('/homepage').expect(200)).body;
    expect(home.featuredItems.map((p: any) => p.id)).toEqual(['FIG1']);
    expect(home.preorders.map((p: any) => p.id)).toEqual(['FIG1']);
    expect(home.newInStock.map((p: any) => p.id).sort()).toEqual(['CHB1', 'PRZ1']);
    expect(home.categories).toEqual([]);
    // No slides/events configured yet: the server supplies the welcome defaults.
    expect(home.slides.map((sl: any) => sl.headline)).toEqual([
      'New arrivals every week',
      'Free shipping on orders $75+',
      'Join our Discord community',
    ]);
    expect(home.events.map((e: any) => e.name)).toContain('Otafest');
    expect(home.promos).toEqual({ closingSoon: 1, maxDiscountPct: 19 }); // FIG1 closes in 20 days; CHB1 $64 vs $79
  });

  it('lists an item without an online price last from low to high, and in no price range', async () => {
    const ids = async (q: string) =>
      (await http.get(`/products?limit=60&${q}`).expect(200)).body.items.map((p: any) => p.id);
    const setPrice = (cents: number) =>
      pglite.query(
        "update public.catalog_variations set price_cents = $1 where square_item_id = 'PRZ1'",
        [cents],
      );
    await setPrice(0);
    try {
      const all = await ids('sort=price_asc');
      expect(all).toHaveLength(5);
      expect(all.at(-1)).toBe('PRZ1');
      expect(await ids('sort=new')).toContain('PRZ1');
      expect(await ids('q=figure')).toContain('PRZ1');
      for (const q of ['max=25', 'min=0&max=25', 'min=0', 'max=1000', 'q=figure%20under%20%2450'])
        expect(await ids(q), q).not.toContain('PRZ1');
      expect(await ids('max=1000')).toHaveLength(4);
    } finally {
      await setPrice(3900);
    }
  });

  it("counts only what can be bought now in the home page's biggest reduction", async () => {
    const maxOff = async () =>
      (await http.get('/homepage').expect(200)).body.promos.maxDiscountPct as number;
    const price = async (item: string, cents: number, compareAt: number | null) => {
      await pglite.query(
        'update public.catalog_variations set price_cents = $2 where square_item_id = $1',
        [item, cents],
      );
      await pglite.query(
        'update public.product_metadata set compare_at_cents = $2 where square_item_id = $1',
        [item, compareAt],
      );
    };
    const PRICES: [string, number][] = (
      await pglite.query<{ item: string; cents: number }>(
        "select square_item_id as item, price_cents as cents from public.catalog_variations where square_item_id in ('BDG1', 'PRZ1', 'FIG1', 'CHB1')",
      )
    ).rows.map((r) => [r.item, r.cents]);
    try {
      await price('BDG1', 1500, 3000); // sold out, half price
      expect(await maxOff()).toBe(19);
      await price('PRZ1', 0, 3900); // in stock, no online price
      expect(await maxOff()).toBe(19);
      await price('CHB1', 6400, null);
      expect(await maxOff()).toBe(0);
      await price('FIG1', 17175, 22900); // a pre-order can be bought
      expect(await maxOff()).toBe(25);
    } finally {
      for (const [item, cents] of PRICES) await price(item, cents, item === 'CHB1' ? 7900 : null);
    }
    expect(await maxOff()).toBe(19);
  });

  it('writes a free shipping amount of a thousand dollars or more with a comma', async () => {
    const setTo = (cents: number) =>
      pglite.query('update public.store_settings set free_shipping_threshold_cents = $1', [cents]);
    await setTo(123_450);
    try {
      const home = (await http.get('/homepage').expect(200)).body;
      expect(home.slides[1].headline).toBe('Free shipping on orders $1,234.50+');
      expect(home.freeShippingThresholdCents).toBe(123_450);
    } finally {
      await setTo(7500);
    }
  });

  it('exposes public checkout config driven by store settings', async () => {
    const res = await http.get('/checkout/config').expect(200);
    expect(res.body).toMatchObject({
      provider: 'paypal',
      paypalClientId: 'pp-client',
      squareEnv: 'sandbox',
      freeShippingThresholdCents: 7500,
      handlingDaysMin: 2,
      handlingDaysMax: 3,
      fxCadUsd: 0.73,
      fxSource: 'settings',
    });
  });
});

describe('storefront sections and server-side filters', () => {
  it('filters by menu section, sale, wishlist ids and featured order', async () => {
    const ids = (url: string) => http.get(url).then((r) => r.body.items.map((p: any) => p.id));
    expect((await ids('/products?group=figures&limit=60')).sort()).toEqual([
      'CHB1',
      'FIG1',
      'PRZ1',
    ]);
    expect(await ids('/products?group=preorders')).toEqual(['FIG1']);
    expect((await ids('/products?group=new&limit=60')).sort()).toEqual(['CHB1', 'PRZ1']);
    expect(await ids('/products?group=sale')).toEqual(['CHB1']);
    expect(await ids('/products?group=plushies')).toEqual(['OLD1']);
    expect((await ids('/products?ids=PRZ1,BDG1,HID1')).sort()).toEqual(['BDG1', 'PRZ1']);
    expect(await ids('/products?ids=')).toEqual([]);
    expect((await ids('/products?sort=featured&limit=60'))[0]).toBe('FIG1');
    await http
      .get('/products?group=nonsense')
      .expect(400, { success: false, error: 'Unknown section.' });
    await http.get('/products?categoryId=nope').expect(400);
  });
});

describe('new arrivals', () => {
  it('go by the day a product was added in Square, not when it was last synced or first seen here', async () => {
    const order = async () =>
      ((await http.get('/homepage').expect(200)).body.newInStock as { id: string }[]).map(
        (p) => p.id,
      );
    // Square says CHB1 was added long ago and PRZ1 recently, even though our own rows were all created together.
    await pglite.query(
      "update public.catalog_products set square_created_at = '2026-01-01T00:00:00Z' where square_item_id = 'CHB1'",
    );
    await pglite.query(
      "update public.catalog_products set square_created_at = '2026-10-01T00:00:00Z' where square_item_id = 'PRZ1'",
    );
    expect(await order()).toEqual(['PRZ1', 'CHB1']);
    // A later edit or sync (updated_at) changes nothing.
    await pglite.query(
      "update public.catalog_products set updated_at = now() where square_item_id = 'CHB1'",
    );
    expect(await order()).toEqual(['PRZ1', 'CHB1']);
    // And the other way round.
    await pglite.query(
      "update public.catalog_products set square_created_at = '2025-01-01T00:00:00Z' where square_item_id = 'PRZ1'",
    );
    expect(await order()).toEqual(['CHB1', 'PRZ1']);
  });
});
