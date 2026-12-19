import { afterAll, afterEach, describe, expect, it } from 'vitest';
import { SiteRebuildService } from '../../src/modules/catalog/site-rebuild.service.js';
import { mockFetch } from '../support/harness.js';
import { address, startShop } from '../support/shop.js';

process.env.SALE_EVENTS = 'on';
const shop = await startShop();
afterAll(async () => {
  delete process.env.SALE_EVENTS;
  await shop.close();
});
const { http, pglite, owner, staff, shopper } = shop;

// The sample shop (test/support/shop.ts): PRZ1 Miku Prize Figure $39.00 (12 in stock), CHB1 Chibi Figure $64.00 with its own
// struck-out $79.00, FIG1 a $229.00 pre-order, BDG1 a sold-out badge set, OLD1 a closed pre-order plush.
const iso = (ms: number) => new Date(ms).toISOString();
const sleepUntil = async (ms: number) => {
  const wait = ms - Date.now();
  if (wait > 0) await new Promise((r) => setTimeout(r, wait));
};
const sale = (over: Record<string, unknown> = {}) => ({
  name: 'Boxing Week',
  percentOff: 20,
  scope: 'section',
  section: 'figures',
  startsAt: iso(Date.now() - 60_000),
  endsAt: iso(Date.now() + 3_600_000),
  ...over,
});
const create = (body: Record<string, unknown>, who = staff) =>
  http.post('/admin/sales').set('Authorization', who.auth).send(body);
const listSales = async () =>
  (await http.get('/admin/sales').set('Authorization', staff.auth).expect(200)).body;
const cart = (items: [string, number][], discountCode?: string) => ({
  items: items.map(([variationId, quantity]) => ({ variationId, quantity })),
  shippingMethod: 'standard',
  country: 'CA',
  province: 'AB',
  ...(discountCode ? { discountCode } : {}),
});
const quote = async (items: [string, number][], code?: string) =>
  (await http.post('/cart/quote').send(cart(items, code)).expect(200)).body;
const product = async (id: string) =>
  (await http.get(`/square/catalog/${id}`).expect(200)).body.item;
const listed = async (id: string) =>
  (await http.get('/products?limit=60').expect(200)).body.items.find((p: any) => p.id === id);
const saleSection = async () =>
  (await http.get('/products?group=sale&limit=60').expect(200)).body.items.map((p: any) => p.id);
const maxOff = async () => (await http.get('/homepage').expect(200)).body.promos.maxDiscountPct;

/** Every product the catalog lists, priced by the catalog and by the quote: they must agree to the cent. */
async function catalogAgreesWithQuote() {
  const items = (await http.get('/products?limit=60').expect(200)).body.items;
  const buyable = items.filter(
    (p: any) => (p.status === 'in' || p.status === 'low' || p.status === 'pre') && p.variationId,
  );
  expect(buyable.length).toBeGreaterThan(1);
  for (const p of buyable) {
    const q = await quote([[p.variationId, 1]]);
    expect(q.lines[0]?.unitPriceCents, p.id).toBe(p.priceCents);
    expect((await product(p.id)).priceCents, p.id).toBe(p.priceCents);
  }
}

afterEach(async () => {
  process.env.SALE_EVENTS = 'on';
  for (const s of (await listSales()).sales)
    await http.delete(`/admin/sales/${s.id}`).set('Authorization', staff.auth).expect(200);
});

describe('sale events: admin', () => {
  it('are for staff and the owner, and refuse sales that make no sense', async () => {
    await http.get('/admin/sales').expect(401);
    await http.get('/admin/sales').set('Authorization', shopper.auth).expect(403);
    await create(sale(), shopper).expect(403);
    expect((await create(sale({ percentOff: 0 })).expect(400)).body.error).toMatch(/1 to 90/);
    await create(sale({ percentOff: 100 })).expect(400);
    await create(sale({ percentOff: 12.5 })).expect(400);
    await create(sale({ section: 'nope' })).expect(400);
    await create(sale({ scope: 'products', productIds: [] })).expect(400);
    await create(sale({ scope: 'category', section: null })).expect(400);
    await create(sale({ endsAt: iso(Date.now() - 120_000) })).expect(400);
    await create(sale({ startsAt: iso(Date.now() + 7_200_000) })).expect(400); // ends before it starts
    expect((await listSales()).sales).toEqual([]);
  });

  it('show which products a sale covers and what else the Sale section shows, before saving', async () => {
    const res = await http
      .post('/admin/sales/preview')
      .set('Authorization', staff.auth)
      .send(sale())
      .expect(200);
    // FIG1 is a pre-order and CHB1 has its own sale price: both are left out by default
    expect(res.body).toMatchObject({ total: 1, buyable: 1, ownSale: 1 });
    expect(res.body.items).toEqual([
      expect.objectContaining({
        id: 'PRZ1',
        priceCents: 3900,
        salePriceCents: 3120,
        compareAtCents: 3900,
      }),
    ]);
    const all = await http
      .post('/admin/sales/preview')
      .set('Authorization', staff.auth)
      .send(sale({ scope: 'all', excludePreorders: false, excludeOwnSale: false }))
      .expect(200);
    expect(all.body.total).toBe(5);
    expect(all.body.ownSale).toBe(0);
  });

  it('can be created, edited, ended early and deleted; nothing is written to Square', async () => {
    const square = mockFetch({}); // any call to Square (or anywhere) fails the test
    try {
      const created = (await create(sale({ name: ' Holiday ', percentOff: 10 }), owner).expect(200))
        .body.sale;
      expect(created).toMatchObject({ name: 'Holiday', state: 'live', products: 1 });
      expect((await product('PRZ1')).priceCents).toBe(3510);

      const edited = (
        await http
          .patch(`/admin/sales/${created.id}`)
          .set('Authorization', staff.auth)
          .send({ percentOff: 25 })
          .expect(200)
      ).body.sale;
      expect(edited).toMatchObject({ percentOff: 25, scope: 'section', section: 'figures' });
      expect((await product('PRZ1')).priceCents).toBe(2925);

      const ended = (
        await http
          .post(`/admin/sales/${created.id}/end`)
          .set('Authorization', staff.auth)
          .expect(200)
      ).body.sale;
      expect(ended.state).toBe('ended');
      expect(await product('PRZ1')).toMatchObject({ priceCents: 3900, compareAtCents: null });
      // an ended sale stays ended: it can't be edited back to life
      const reopen = await http
        .patch(`/admin/sales/${created.id}`)
        .set('Authorization', staff.auth)
        .send({ endsAt: iso(Date.now() + 3_600_000) })
        .expect(409);
      expect(reopen.body.code).toBe('SALE_ENDED');
      expect((await product('PRZ1')).priceCents).toBe(3900);

      const later = (
        await create(
          sale({ startsAt: iso(Date.now() + 3_600_000), endsAt: iso(Date.now() + 7_200_000) }),
        )
      ).body.sale;
      expect(later.state).toBe('scheduled');
      // an edit can't move the end into the past either
      await http
        .patch(`/admin/sales/${later.id}`)
        .set('Authorization', staff.auth)
        .send({ startsAt: iso(Date.now() - 7_200_000), endsAt: iso(Date.now() - 3_600_000) })
        .expect(400);
      await http.post(`/admin/sales/${later.id}/end`).set('Authorization', staff.auth).expect(409);
      await http.delete(`/admin/sales/${later.id}`).set('Authorization', staff.auth).expect(200);
      expect((await listSales()).sales.map((s: any) => s.id)).toEqual([created.id]);
      expect(square.calls).toEqual([]);

      const logged = await pglite.query<{ action: string }>(
        "select action from public.admin_logs where action like 'sale.%' order by id",
      );
      expect(logged.rows.map((r) => r.action)).toEqual([
        'sale.created',
        'sale.updated',
        'sale.ended',
        'sale.created',
        'sale.deleted',
      ]);
      // the products themselves never changed
      const rows = await pglite.query<any>(
        "select v.price_cents, m.compare_at_cents from public.catalog_variations v join public.product_metadata m using (square_item_id) where square_item_id = 'PRZ1'",
      );
      expect(rows.rows).toEqual([{ price_cents: 3900, compare_at_cents: null }]);
    } finally {
      square.restore();
    }
  });
});

describe('sale events: prices', () => {
  it('start and end by time alone; during the sale catalog, quote and paid order agree, and an order made during it keeps its price', async () => {
    const square = mockFetch({
      '/v2/orders': () => ({ order: { id: 'SQ-ORDER-S' } }),
      '/v2/payments': () => ({
        payment: { id: 'SQ-PAY-S', status: 'COMPLETED', receipt_url: null },
      }),
      'api.resend.com': () => ({ id: 'e' }),
    });
    await http
      .put('/admin/settings')
      .set('Authorization', owner.auth)
      .send({ payment_provider: 'square' })
      .expect(200);
    try {
      const startsAt = Date.now() + 3_000;
      const endsAt = startsAt + 15_000; // room for a slow machine to make the order inside it
      await create(sale({ startsAt: iso(startsAt), endsAt: iso(endsAt) })).expect(200);

      // before: base prices everywhere
      expect(await listed('PRZ1')).toMatchObject({ priceCents: 3900, compareAtCents: null });
      expect((await quote([['PRZ1_V', 2]])).subtotalCents).toBe(7800);
      expect(await saleSection()).toEqual(['CHB1']);
      expect(await maxOff()).toBe(19); // CHB1's own $79 -> $64

      // during: the sale price, the struck-out base price, the Sale section and the home tile
      await sleepUntil(startsAt + 50);
      expect(await listed('PRZ1')).toMatchObject({ priceCents: 3120, compareAtCents: 3900 });
      expect(await product('PRZ1')).toMatchObject({ priceCents: 3120, compareAtCents: 3900 });
      const feed = (await http.get('/products/feed').expect(200)).body.items;
      expect(feed.find((p: any) => p.id === 'PRZ1')).toMatchObject({ priceCents: 3120 });
      expect((await saleSection()).sort()).toEqual(['CHB1', 'PRZ1']);
      expect(await maxOff()).toBe(20);
      // left out: the pre-order and the product with its own sale price
      expect(await listed('FIG1')).toMatchObject({ priceCents: 22900, compareAtCents: null });
      expect(await listed('CHB1')).toMatchObject({ priceCents: 6400, compareAtCents: 7900 });
      await catalogAgreesWithQuote();

      const during = await quote([['PRZ1_V', 2]]);
      expect(during.lines[0].unitPriceCents).toBe(3120);
      expect(during.subtotalCents).toBe(6240);
      const intent = await http
        .post('/checkout/intent')
        .send({
          quote: cart([['PRZ1_V', 2]]),
          email: 'boxing@example.com',
          billing: address,
          shipping: address,
        })
        .expect(200);
      expect(Date.now()).toBeLessThan(endsAt); // the order was made while the sale was live

      // after: back to the base prices, by the clock alone
      await sleepUntil(endsAt + 50);
      expect(await listed('PRZ1')).toMatchObject({ priceCents: 3900, compareAtCents: null });
      expect((await quote([['PRZ1_V', 2]])).subtotalCents).toBe(7800);
      expect(await saleSection()).toEqual(['CHB1']);
      expect(await maxOff()).toBe(19);

      // the order made during the sale is paid after it ended, at the price the buyer saw
      await http
        .post('/square/payments')
        .send({ orderId: intent.body.orderId, email: 'boxing@example.com', sourceId: 'cnon:ok' })
        .expect(200);
      const order = (
        await pglite.query<any>('select * from public.orders where id = $1', [intent.body.orderId])
      ).rows[0];
      expect(order).toMatchObject({
        status: 'paid',
        subtotal_cents: 6240,
        total_cents: during.totalCents,
      });
      const items = await pglite.query<any>(
        'select unit_price_cents, quantity from public.order_items where order_id = $1',
        [order.id],
      );
      expect(items.rows).toEqual([{ unit_price_cents: 3120, quantity: 2 }]);
      const payment = square.calls.find((c) => c.url.endsWith('/v2/payments'))!.body;
      expect(payment.amount_money.amount).toBe(during.totalCents);
      // nothing but the order and its payment went to Square: no catalog or price change
      expect(
        square.calls.filter((c) => c.url.includes('squareup')).map((c) => new URL(c.url).pathname),
      ).toEqual(['/v2/orders', '/v2/payments']);
    } finally {
      square.restore();
      await http
        .put('/admin/settings')
        .set('Authorization', owner.auth)
        .send({ payment_provider: 'paypal' })
        .expect(200);
    }
  }, 60_000);

  it('give the buyer the best of overlapping sales, in the catalog and the quote alike', async () => {
    await create(sale({ name: 'Everything', scope: 'all', percentOff: 10 })).expect(200);
    await create(
      sale({ name: 'Vocaloid', scope: 'series', series: 'vocaloid', percentOff: 30 }),
    ).expect(200);
    await create(
      sale({
        name: 'Picked',
        scope: 'products',
        productIds: ['CHB1'],
        percentOff: 15,
        excludeOwnSale: false,
      }),
    ).expect(200);
    expect(await listed('PRZ1')).toMatchObject({ priceCents: 2730, compareAtCents: 3900 }); // 30% wins over 10%
    expect(await listed('CHB1')).toMatchObject({ priceCents: 5440, compareAtCents: 7900 }); // 15% off its own $64
    expect(await listed('FIG1')).toMatchObject({ priceCents: 22900 }); // pre-orders left out
    await catalogAgreesWithQuote();
    const q = await quote([
      ['PRZ1_V', 1],
      ['CHB1_V', 1],
    ]);
    expect(q.subtotalCents).toBe(2730 + 5440);
  });

  it('count a sold-out product in the home tile as a hand-set sale price is counted: the Sale section lists it too', async () => {
    await create(
      sale({ name: 'Badges', scope: 'products', productIds: ['BDG1'], percentOff: 50 }),
    ).expect(200);
    expect(await saleSection()).toContain('BDG1');
    expect(await maxOff()).toBe(50);
  });

  it('take a discount code off the sale price, as codes do with a product’s own sale price', async () => {
    await http
      .post('/admin/discounts')
      .set('Authorization', owner.auth)
      .send({ code: 'EXTRA10', kind: 'percent', value: 10 })
      .expect(200);
    await create(sale()).expect(200);
    const q = await quote([['PRZ1_V', 2]], 'EXTRA10');
    expect(q.subtotalCents).toBe(6240);
    expect(q.discountCents).toBe(624);
  });

  it('tell the feed when a sale price ends, and rebuild the website as soon as a sale starts or ends', async () => {
    const HOOK = 'https://api.netlify.com/build_hooks/sale-test';
    const rebuild = shop.app.get(SiteRebuildService);
    const hour = 3_600_000;
    const check = async (at: number) => {
      const hook = mockFetch({ build_hooks: () => new Response('', { status: 200 }) });
      try {
        return await rebuild.check(new Date(at));
      } finally {
        hook.restore();
      }
    };
    process.env.SITE_BUILD_HOOK_URL = HOOK;
    try {
      const t0 = Date.now();
      expect(await check(t0)).toBe('requested');

      const live = (await create(sale()).expect(200)).body.sale;
      const feed = (await http.get('/products/feed').expect(200)).body.items;
      expect(feed.find((p: any) => p.id === 'PRZ1')).toMatchObject({
        priceCents: 3120,
        compareAtCents: 3900,
        saleEndsAt: live.endsAt,
      });
      // a hand-set sale price has no end the server knows of
      expect(feed.find((p: any) => p.id === 'CHB1').saleEndsAt).toBeUndefined();
      // the sale started: no waiting for SITE_REBUILD_MIN_HOURS
      expect(await check(t0 + hour)).toBe('requested');

      await http.post(`/admin/sales/${live.id}/end`).set('Authorization', staff.auth).expect(200);
      expect(await check(t0 + 2 * hour)).toBe('requested'); // and it ended

      // an ordinary product change still waits
      await pglite.query(
        "update public.catalog_variations set price_cents = 3800 where square_item_id = 'PRZ1'",
      );
      expect(await check(t0 + 3 * hour)).toBe('waiting');
    } finally {
      delete process.env.SITE_BUILD_HOOK_URL;
      await pglite.query(
        "update public.catalog_variations set price_cents = 3900 where square_item_id = 'PRZ1'",
      );
    }
  });

  it('change nothing anywhere while the server switch is off', async () => {
    await create(sale({ scope: 'all', excludeOwnSale: false, excludePreorders: false })).expect(
      200,
    );
    expect((await listed('PRZ1')).priceCents).toBe(3120);

    process.env.SALE_EVENTS = 'off';
    for (const id of ['PRZ1', 'CHB1', 'FIG1']) {
      const p = await listed(id);
      const base = (
        await pglite.query<any>(
          'select v.price_cents, m.compare_at_cents from public.catalog_variations v join public.product_metadata m using (square_item_id) where square_item_id = $1',
          [id],
        )
      ).rows[0];
      expect(p).toMatchObject({
        priceCents: base.price_cents,
        compareAtCents: base.compare_at_cents,
      });
    }
    expect((await quote([['PRZ1_V', 2]])).subtotalCents).toBe(7800);
    expect(await saleSection()).toEqual(['CHB1']);
    expect(await maxOff()).toBe(19);
    await catalogAgreesWithQuote();
    const list = await listSales();
    expect(list.enabled).toBe(false);
    const refused = await create(sale()).expect(403);
    expect(refused.body.code).toBe('SALE_EVENTS_OFF');
  });
});
