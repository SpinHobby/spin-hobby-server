import { afterAll, describe, expect, it } from 'vitest';
import { mockFetch } from '../support/harness.js';
import { address, placeSampleOrders, startShop } from '../support/shop.js';

const shop = await startShop();
afterAll(shop.close);
const { http, pglite, owner, staff, shopper } = shop;
await placeSampleOrders(shop); // two paid orders today, from a website that sent no source

const instagram = {
  source: 'instagram',
  medium: 'social',
  campaign: 'otakuthon-2026',
  landing: 'product',
};
const send = (events: unknown, source?: unknown) =>
  http.post('/analytics/events').send(source === undefined ? { events } : { events, source });
const report = async (days = 7) =>
  (
    await http
      .get(`/admin/analytics/sources?days=${days}`)
      .set('Authorization', owner.auth)
      .expect(200)
  ).body;
const sourceRows = async () =>
  (
    await pglite.query<Record<string, unknown>>(
      'select source, medium, campaign, landing, event, count from public.analytics_sources_daily order by source, event',
    )
  ).rows;

/** A PayPal checkout for one Miku prize figure, sent with `source`, paid; returns the order id. */
async function paidOrder(source: unknown) {
  const paypal = mockFetch({
    '/v1/oauth2/token': () => ({ access_token: 'tok' }),
    '/v2/checkout/orders/PP-SRC/capture': () => ({
      status: 'COMPLETED',
      purchase_units: [{ payments: { captures: [{ id: 'CAP-SRC' }] } }],
      links: [],
    }),
    '/v2/checkout/orders': () => ({ id: 'PP-SRC' }),
  });
  try {
    const intent = await http
      .post('/checkout/intent')
      .send({
        quote: {
          items: [{ variationId: 'PRZ1_V', quantity: 1 }],
          shippingMethod: 'standard',
          country: 'CA',
          province: 'AB',
        },
        email: 'fan@example.com',
        billing: address,
        shipping: address,
        source,
      })
      .expect(200);
    await http.post('/paypal/capture').send({ paypalOrderId: 'PP-SRC' }).expect(200);
    return intent.body.orderId as number;
  } finally {
    paypal.restore();
  }
}

describe('where sales come from', () => {
  it('counts funnel steps sent with a source under it, and steps from an older website under "unknown"', async () => {
    await send([{ name: 'visit' }, { name: 'product_view', productId: 'FIG1' }], instagram).expect(
      204,
    );
    await send([{ name: 'add_to_cart', productId: 'FIG1' }], instagram).expect(204);
    await send([{ name: 'visit' }]).expect(204); // no source at all
    await send([{ name: 'sold_open' }], instagram).expect(204); // not a funnel step: not split by source
    expect(await sourceRows()).toEqual([
      {
        source: 'instagram',
        medium: 'social',
        campaign: 'otakuthon-2026',
        landing: 'product',
        event: 'add_to_cart',
        count: 1,
      },
      {
        source: 'instagram',
        medium: 'social',
        campaign: 'otakuthon-2026',
        landing: 'product',
        event: 'product_view',
        count: 1,
      },
      {
        source: 'instagram',
        medium: 'social',
        campaign: 'otakuthon-2026',
        landing: 'product',
        event: 'visit',
        count: 1,
      },
      { source: 'unknown', medium: '', campaign: '', landing: '', event: 'visit', count: 1 },
    ]);
    // the old per-day counts are unchanged in shape and still count every step
    const { rows } = await pglite.query<{ count: number }>(
      "select sum(count)::int as count from public.analytics_daily where event = 'visit'",
    );
    expect(rows).toEqual([{ count: 2 }]);
  });

  it('cuts an over-long campaign, refuses an unsafe one, and files an unknown source under "other"', async () => {
    await send([{ name: 'visit' }], {
      source: 'google',
      campaign: 'x'.repeat(200),
      landing: 'home',
    }).expect(204);
    await send([{ name: 'visit' }], {
      source: 'google',
      campaign: 'hana@example.com',
      medium: '<b>',
    }).expect(204);
    await send([{ name: 'visit' }], { source: 'myspace', landing: 'home' }).expect(204);
    const { rows } = await pglite.query<{
      source: string;
      campaign: string;
      medium: string;
      landing: string;
    }>(
      "select source, campaign, medium, landing from public.analytics_sources_daily where source in ('google', 'other') order by source, campaign",
    );
    expect(rows).toEqual([
      { source: 'google', campaign: '', medium: '', landing: 'other' },
      { source: 'google', campaign: 'x'.repeat(60), medium: '', landing: 'home' },
      { source: 'other', campaign: '', medium: '', landing: 'home' },
    ]);
  });

  it('keeps nothing about who sent it', async () => {
    const { rows } = await pglite.query<Record<string, unknown>>(
      'select * from public.analytics_sources_daily limit 1',
    );
    expect(Object.keys(rows[0]).sort()).toEqual([
      'campaign',
      'count',
      'day',
      'event',
      'landing',
      'medium',
      'source',
    ]);
  });

  it('saves the visit source on an order created with one, and nothing on an order without', async () => {
    const id = await paidOrder({ ...instagram, campaign: 'Otakuthon 2026' });
    const { rows } = await pglite.query(
      'select source, medium, campaign, landing from public.order_sources where order_id = $1',
      [id],
    );
    expect(rows).toEqual([
      { source: 'instagram', medium: 'social', campaign: 'otakuthon-2026', landing: 'product' },
    ]);
    const all = await pglite.query('select count(*)::int as n from public.order_sources');
    expect(all.rows).toEqual([{ n: 1 }]); // the two sample orders sent none
  });

  it('reports visits, steps, paid orders and revenue by source, campaign and landing page', async () => {
    const r = await report();
    expect(r).toMatchObject({
      success: true,
      days: 7,
      from: expect.any(String),
      to: expect.any(String),
    });
    const { rows } = await pglite.query<{ total_cents: number }>(
      'select o.total_cents from public.orders o join public.order_sources s on s.order_id = o.id',
    );
    const ig = r.bySource.find((x: { source: string }) => x.source === 'instagram');
    expect(ig).toEqual({
      source: 'instagram',
      visits: 1,
      productViews: 1,
      addToCarts: 1,
      checkouts: 0,
      orders: 1,
      revenueCents: rows[0].total_cents,
    });
    expect(r.bySource.find((x: { source: string }) => x.source === 'unknown')).toMatchObject({
      visits: 1,
      orders: 2,
    });
    expect(r.byCampaign).toContainEqual(
      expect.objectContaining({
        source: 'instagram',
        medium: 'social',
        campaign: 'otakuthon-2026',
        orders: 1,
        visits: 1,
      }),
    );
    expect(r.byLanding.find((x: { landing: string }) => x.landing === 'product')).toMatchObject({
      visits: 1,
      orders: 1,
    });
    expect(r.totals).toMatchObject({ visits: 5, orders: 3 });
  });

  it('leaves out orders paid before the first day sources were counted', async () => {
    // one of the sample orders (no source) was paid three days ago, before any source was counted (today)
    const { rows } = await pglite.query<{ id: number }>(
      "update public.orders set paid_at = paid_at - interval '3 days' where id = (select min(o.id) from public.orders o where o.paid_at is not null and not exists (select 1 from public.order_sources s where s.order_id = o.id)) returning id",
    );
    expect(rows).toHaveLength(1);
    const r = await report(7);
    expect(r.countingFrom).toBe(r.to);
    expect(r.bySource.find((x: { source: string }) => x.source === 'unknown')).toMatchObject({
      orders: 1,
    });
    expect(r.totals).toMatchObject({ orders: 2 });
    await pglite.query(
      "update public.orders set paid_at = paid_at + interval '3 days' where id = $1",
      [rows[0].id],
    );
    expect((await report(7)).totals).toMatchObject({ orders: 3 });
  });

  it('is for the owner only, and checks the window', async () => {
    await http.get('/admin/analytics/sources').expect(401);
    await http.get('/admin/analytics/sources').set('Authorization', shopper.auth).expect(403);
    await http.get('/admin/analytics/sources').set('Authorization', staff.auth).expect(403);
    await http.get('/admin/analytics/sources?days=0').set('Authorization', owner.auth).expect(400);
    await http
      .get('/admin/analytics/sources?days=400')
      .set('Authorization', owner.auth)
      .expect(400);
    expect(
      (await http.get('/admin/analytics/sources').set('Authorization', owner.auth).expect(200)).body
        .days,
    ).toBe(30);
  });

  it('answers an empty window with zeros and empty lists', async () => {
    await pglite.query('update public.analytics_sources_daily set day = day - 400');
    await pglite.query("update public.orders set paid_at = paid_at - interval '400 days'");
    const r = await report(1);
    expect(r).toMatchObject({
      bySource: [],
      byCampaign: [],
      byLanding: [],
      totals: { visits: 0, orders: 0, revenueCents: 0 },
    });
    expect(r.countingFrom < r.from).toBe(true); // counting began long before this window
  });

  it('says counting has not begun when no source was ever counted', async () => {
    await pglite.query('delete from public.analytics_sources_daily');
    const r = await report(7);
    expect(r.countingFrom).toBeNull();
    expect(r.totals).toMatchObject({ visits: 0, orders: 0 });
  });
});
