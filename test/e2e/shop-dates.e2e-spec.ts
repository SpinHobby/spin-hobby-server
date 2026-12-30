import { afterAll, afterEach, describe, expect, it, vi } from 'vitest';
import { shopDay } from '../../src/common/shop-day.js';
import { shopWallToInstant } from '../../src/common/shop-time.js';
import { mockFetch } from '../support/harness.js';
import { address, future, startShop } from '../support/shop.js';

// Times sent without a zone, and the last day of a pre-order, on the shop's clock (Calgary, UTC-6 since 2026-03-08).
process.env.SALE_EVENTS = 'on';
const shop = await startShop();
afterAll(async () => {
  delete process.env.SALE_EVENTS;
  await shop.close();
});
const { http, pglite, staff, owner } = shop;

describe('a time sent without a zone is shop time', () => {
  const sale = (startsAt: string, endsAt: string) =>
    http.post('/admin/sales').set('Authorization', staff.auth).send({
      name: 'Boxing Day',
      percentOff: 10,
      scope: 'section',
      section: 'figures',
      startsAt,
      endsAt,
    });
  afterEach(async () => {
    const { sales } = (await http.get('/admin/sales').set('Authorization', staff.auth).expect(200))
      .body;
    for (const s of sales)
      await http.delete(`/admin/sales/${s.id}`).set('Authorization', staff.auth).expect(200);
  });

  it('a sale typed as midnight Dec 26 starts at midnight in Calgary (06:00 UTC), whatever the server clock says', async () => {
    const res = await sale('2027-12-26T00:00', '2027-12-27T00:00:00').expect(200);
    expect(res.body.sale).toMatchObject({
      startsAt: '2027-12-26T06:00:00.000Z',
      endsAt: '2027-12-27T06:00:00.000Z',
    });
  });

  it('a date alone is midnight at the start of that day in Calgary; an exact ISO time is kept as sent', async () => {
    const res = await sale('2027-12-26', '2027-12-27T00:00:00-05:00').expect(200);
    expect(res.body.sale).toMatchObject({
      startsAt: '2027-12-26T06:00:00.000Z',
      endsAt: '2027-12-27T05:00:00.000Z',
    });
  });

  it('a date alone as an end keeps that whole day: the sale stops at the midnight that ends it in Calgary', async () => {
    const res = await sale('2027-12-26', '2027-12-31').expect(200);
    expect(res.body.sale).toMatchObject({
      startsAt: '2027-12-26T06:00:00.000Z',
      endsAt: '2028-01-01T06:00:00.000Z',
    });
  });

  it('an announcement ending on a date alone shows through that day', async () => {
    const res = await http
      .put('/admin/settings')
      .set('Authorization', owner.auth)
      .send({
        storefront_layout: {
          announcement: { text: 'Hi', startsAt: '2027-12-20T09:00', endsAt: '2027-12-24' },
        },
      })
      .expect(200);
    expect(res.body.settings.storefront_layout.announcement).toMatchObject({
      startsAt: '2027-12-20T15:00:00.000Z',
      endsAt: '2027-12-25T06:00:00.000Z',
    });
  });

  it('refuses a time it would have to guess the zone of, saying how to write one', async () => {
    const res = await sale('Dec 26, 2027', '2027-12-27T00:00').expect(400);
    expect(res.body.error).toMatch(
      /startsAt must be a date and time.*2026-12-26T09:00 \(Calgary time\)/,
    );
    await sale('2027-02-30T00:00', '2027-03-02T00:00').expect(400);
  });

  it('a discount code typed without a zone runs on Calgary days too', async () => {
    const res = await http
      .post('/admin/discounts')
      .set('Authorization', owner.auth)
      .send({
        code: 'ZONELESS',
        kind: 'percent',
        value: 10,
        startsAt: '2027-12-26',
        endsAt: '2027-12-31T23:59:59',
      })
      .expect((r) => expect(r.status).toBeLessThan(300));
    const code = res.body.code ?? res.body.discount ?? res.body;
    expect(code.starts_at ?? code.startsAt).toBe('2027-12-26T06:00:00.000Z');
    expect(code.ends_at ?? code.endsAt).toBe('2028-01-01T05:59:59.000Z');
  });
});

describe('the last day of a pre-order', () => {
  // the order-by day D is tomorrow in the shop; the admin saves it as a plain day, which the database keeps as 00:00 UTC on D
  const [y, m, d] = shopDay(new Date(Date.now() + 86_400_000))
    .split('-')
    .map(Number);
  const D = new Date(Date.UTC(y, m - 1, d)).toISOString().slice(0, 10);
  const at = (day: number, hour: number, minute: number) =>
    shopWallToInstant(y, m, d + day, hour, minute);
  const cart = {
    items: [{ variationId: 'FIG1_V', quantity: 1 }],
    shippingMethod: 'standard',
    country: 'CA',
    province: 'AB',
  };
  afterEach(async () => {
    vi.useRealTimers();
    await pglite.query(
      "update public.product_metadata set order_by_date = $1 where square_item_id = 'FIG1'",
      [future(20)],
    );
  });

  it('takes orders until 11:59 p.m. on D in Calgary and stops at midnight', async () => {
    await pglite.query(
      "update public.product_metadata set order_by_date = $1 where square_item_id = 'FIG1'",
      [D],
    );
    const stored = await pglite.query<{ order_by_date: Date }>(
      "select order_by_date from public.product_metadata where square_item_id = 'FIG1'",
    );
    expect(new Date(stored.rows[0].order_by_date).toISOString()).toBe(`${D}T00:00:00.000Z`);

    await http
      .put('/admin/settings')
      .set('Authorization', owner.auth)
      .send({ payment_provider: 'square' })
      .expect(200);
    const square = mockFetch({ '/v2/orders': () => ({ order: { id: 'SQ-ORDER' } }) });
    try {
      // 6:30 p.m. the evening before D (00:30 UTC on D, already past the stored moment), and 11:30 p.m. on D: open
      for (const when of [at(-1, 18, 30), at(0, 23, 30)]) {
        vi.useFakeTimers({ toFake: ['Date'], now: when });
        const q = (await http.post('/cart/quote').send(cart).expect(200)).body;
        expect(q.warnings, when.toISOString()).toEqual([]);
        expect(q.lines).toHaveLength(1);
      }
      // ...and a real checkout at 11:30 p.m. on D holds the item
      const intent = await http
        .post('/checkout/intent')
        .send({ quote: cart, email: 'late@example.com', billing: address, shipping: address });
      expect(intent.status, JSON.stringify(intent.body)).toBe(200);
      expect(intent.body.orderId).toBeTruthy();

      // 12:30 a.m. on the day after D: closed
      vi.useFakeTimers({ toFake: ['Date'], now: at(1, 0, 30) });
      const q = (await http.post('/cart/quote').send(cart).expect(200)).body;
      expect(q.lines).toEqual([]);
      expect(q.warnings).toEqual([
        expect.objectContaining({ variationId: 'FIG1_V', code: 'PREORDER_CLOSED' }),
      ]);
      // checkout itself refuses, naming the closed pre-order (a fresh email, so nothing else about the first order counts)
      const late = await http
        .post('/checkout/intent')
        .send({ quote: cart, email: 'too-late@example.com', billing: address, shipping: address });
      expect(late.status, JSON.stringify(late.body)).toBe(409);
      expect(late.body).toMatchObject({
        success: false,
        code: 'CART_CHANGED',
        quote: {
          lines: [],
          warnings: [
            {
              variationId: 'FIG1_V',
              code: 'PREORDER_CLOSED',
              message: expect.stringMatching(/no longer accepting pre-orders/),
            },
          ],
        },
      });
      const made = await pglite.query<{ n: number }>(
        "select count(*)::int as n from public.orders where billing_email = 'too-late@example.com'",
      );
      expect(made.rows[0].n).toBe(0);
    } finally {
      square.restore();
      vi.useRealTimers();
      await http
        .put('/admin/settings')
        .set('Authorization', owner.auth)
        .send({ payment_provider: 'paypal' })
        .expect(200);
    }
  });

  it('the admin sends the order-by day as a calendar day; a time of day, which would be dropped, is refused', async () => {
    const patch = (order_by_date: string) =>
      http.patch('/admin/products/FIG1').set('Authorization', staff.auth).send({ order_by_date });
    const refused = await patch(`${D}T18:00:00-06:00`).expect(400);
    expect(refused.body.error).toMatch(/calendar day, such as 2026-12-20/);
    await patch(D).expect(200);
    const stored = await pglite.query<{ order_by_date: Date }>(
      "select order_by_date from public.product_metadata where square_item_id = 'FIG1'",
    );
    expect(new Date(stored.rows[0].order_by_date).toISOString()).toBe(`${D}T00:00:00.000Z`);
    // the value the API gives back is taken back unchanged
    await patch(`${D}T00:00:00.000Z`).expect(200);
  });
});
