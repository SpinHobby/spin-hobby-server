import { afterAll, describe, expect, it } from 'vitest';
import { HOME_CLICK_EVENTS } from '../../src/modules/analytics/analytics.service.js';
import { placeSampleOrders, startShop } from '../support/shop.js';

const shop = await startShop();
afterAll(shop.close);
const { http, pglite, staff, shopper } = shop;
await placeSampleOrders(shop); // two paid orders today

const send = (events: unknown) => http.post('/analytics/events').send({ events });
const summary = async (who = staff) =>
  (await http.get('/admin/analytics?days=7').set('Authorization', who.auth).expect(200)).body;

describe('site analytics', () => {
  it('counts each shopping step per day, products for views and carts', async () => {
    await send([{ name: 'visit' }, { name: 'product_view', productId: 'FIG1' }]).expect(204);
    await send([
      { name: 'product_view', productId: 'FIG1' },
      { name: 'add_to_cart', productId: 'FIG1' },
    ]).expect(204);
    await send([
      { name: 'product_view', productId: 'PRZ1' },
      { name: 'checkout_view', productId: 'ignored' },
    ]).expect(204);

    const s = await summary();
    expect(s.totals).toEqual({
      visit: 1,
      product_view: 3,
      add_to_cart: 1,
      checkout_view: 1,
      paid: 2,
    });
    expect(s.daily).toHaveLength(1);
    expect(s.topProducts[0]).toMatchObject({
      id: 'FIG1',
      views: 2,
      carts: 1,
      name: expect.any(String),
    });
    const { rows } = await pglite.query<{ product_id: string }>(
      "select product_id from public.analytics_daily where event = 'checkout_view'",
    );
    expect(rows).toEqual([{ product_id: '' }]); // only views and carts keep a product
  });

  it('counts paid orders only from the first day steps were counted', async () => {
    await pglite.query('update public.analytics_daily set day = day + 1'); // counting "began" tomorrow
    expect((await summary()).totals.paid).toBe(0);
    await pglite.query('update public.analytics_daily set day = day - 1');
  });

  it('keeps nothing about who sent it', async () => {
    const { rows } = await pglite.query<Record<string, unknown>>(
      'select * from public.analytics_daily limit 1',
    );
    expect(Object.keys(rows[0]).sort()).toEqual(['count', 'day', 'event', 'product_id']);
  });

  it('drops unknown steps and keeps the known ones; refuses empty and oversized batches', async () => {
    await send([{ name: 'purchase' }]).expect(204);
    await send([{ name: 'purchase' }, { name: 'sold_open' }]).expect(204);
    const { rows } = await pglite.query<{ count: number }>(
      "select count from public.analytics_daily where event = 'sold_open'",
    );
    expect(rows).toEqual([{ count: 1 }]);
    expect((await summary()).totals).not.toHaveProperty('sold_open'); // not part of the funnel
    await send([]).expect(400);
    await send(Array.from({ length: 21 }, () => ({ name: 'visit' }))).expect(400);
  });

  it('counts home page clicks per block and day, apart from the funnel', async () => {
    const before = await summary();
    const today = before.daily[0].day;
    expect(before.countingFrom).toBe(today);
    expect(before.homeClicks).toEqual([]);
    expect(before.homeClicksFrom).toBeNull();

    await send([{ name: 'home_click_fresh' }]).expect(204);
    const early = await summary();
    expect(early.homeClicks).toEqual([{ day: today, block: 'fresh', count: 1 }]);
    expect(early.homeClicksFrom).toBeNull(); // counted before the other blocks were, so it does not start them

    await send([
      { name: 'home_click_wall', productId: 'FIG1' },
      { name: 'home_click_attic' },
      { name: 'home_click_wall', productId: 'PRZ1' },
    ]).expect(204);
    const after = await summary();
    expect(after.homeClicks).toEqual([
      { day: today, block: 'fresh', count: 1 },
      { day: today, block: 'wall', count: 2 },
    ]);
    expect(after.homeClicksFrom).toBe(today);
    expect(after.totals).toEqual(before.totals);
    expect(after.daily).toEqual(before.daily);
  });

  it('can store every home page block it accepts', async () => {
    await send(HOME_CLICK_EVENTS.map((name) => ({ name }))).expect(204);
    const blocks = (await summary()).homeClicks.map(
      (c: { block: string }) => `home_click_${c.block}`,
    );
    expect(blocks).toEqual([...HOME_CLICK_EVENTS].sort());
  });

  describe('traffic tests', () => {
    const sendFrom = (tests: unknown, events: unknown) =>
      http.post('/analytics/events').send({ events, tests });
    const report = async (days = 7) =>
      (
        await http
          .get(`/admin/analytics/tests?days=${days}`)
          .set('Authorization', staff.auth)
          .expect(200)
      ).body;
    const none = { visits: 0, productViews: 0, addToCarts: 0, checkouts: 0 };

    it('shows both versions of every test at zero before anything is counted', async () => {
      const versions = [
        { version: 'a', ...none },
        { version: 'b', ...none },
      ];
      expect((await report()).tests).toEqual([
        { test: 'box_art', countingFrom: null, versions },
        { test: 'banner_rotation', countingFrom: null, versions },
      ]);
    });

    it('counts the funnel steps per test and version, beside the usual counts', async () => {
      const before = (await summary()).totals;
      await sendFrom({ box_art: 'a', banner_rotation: 'b' }, [
        { name: 'visit' },
        { name: 'product_view', productId: 'FIG1' },
        { name: 'sold_open' }, // not a funnel step: not split by version
      ]).expect(204);
      await sendFrom({ box_art: 'b' }, [
        { name: 'visit' },
        { name: 'add_to_cart', productId: 'FIG1' },
        { name: 'checkout_view' },
      ]).expect(204);
      await send([{ name: 'visit' }]).expect(204); // in no test

      const { tests, to } = await report();
      expect(tests).toEqual([
        {
          test: 'box_art',
          countingFrom: to,
          versions: [
            { version: 'a', ...none, visits: 1, productViews: 1 },
            { version: 'b', ...none, visits: 1, addToCarts: 1, checkouts: 1 },
          ],
        },
        {
          test: 'banner_rotation',
          countingFrom: to,
          versions: [
            { version: 'a', ...none },
            { version: 'b', ...none, visits: 1, productViews: 1 },
          ],
        },
      ]);
      expect((await summary()).totals).toEqual({
        ...before,
        visit: before.visit + 3,
        product_view: before.product_view + 1,
        add_to_cart: before.add_to_cart + 1,
        checkout_view: before.checkout_view + 1,
      });
    });

    it('drops an unknown test or version and still counts the batch', async () => {
      const before = await report();
      const { visit } = (await summary()).totals;
      for (const tests of [{ box_art: 'c' }, { font: 'a' }, 'box_art', null])
        await sendFrom(tests, [{ name: 'visit' }]).expect(204);
      expect((await report()).tests).toEqual(before.tests);
      expect((await summary()).totals.visit).toBe(visit + 4);
    });

    it('keeps nothing about who sent it', async () => {
      const { rows } = await pglite.query<Record<string, unknown>>(
        'select * from public.analytics_tests_daily limit 1',
      );
      expect(Object.keys(rows[0]).sort()).toEqual(['count', 'day', 'event', 'test', 'version']);
    });

    it('leaves out days before the window, but still says when counting began', async () => {
      await pglite.query('update public.analytics_tests_daily set day = day - 7');
      const { tests, from } = await report();
      for (const { countingFrom, versions } of tests) {
        expect(countingFrom < from).toBe(true);
        for (const v of versions) expect(v).toMatchObject(none);
      }
      expect((await report(8)).tests[0].versions[0].visits).toBe(1);
    });

    it('is for staff only', async () => {
      await http.get('/admin/analytics/tests').expect(401);
      await http.get('/admin/analytics/tests').set('Authorization', shopper.auth).expect(403);
      for (const days of ['0', '366', 'x'])
        await http
          .get(`/admin/analytics/tests?days=${days}`)
          .set('Authorization', staff.auth)
          .expect(400);
    });
  });

  it('shows the summary to staff only', async () => {
    await http.get('/admin/analytics').expect(401);
    await http.get('/admin/analytics').set('Authorization', shopper.auth).expect(403);
    await http.get('/admin/analytics?days=0').set('Authorization', staff.auth).expect(400);
  });

  it('takes browser error reports', async () => {
    await http
      .post('/client-errors')
      .send({
        message: 'TypeError: x is undefined',
        stack: 'at Checkout (Checkout.tsx:12)',
        page: '/checkout',
        release: 'abc1234',
      })
      .expect(204);
    await http.post('/client-errors').send({}).expect(400);
  });

  it('takes Content-Security-Policy reports in the content types browsers send them in', async () => {
    const report = {
      'csp-report': {
        'document-uri': 'https://spinhobby.com/checkout',
        'violated-directive': 'script-src-elem',
        'blocked-uri': 'https://evil.example/x.js',
        disposition: 'report',
      },
    };
    await http
      .post('/csp-reports')
      .set('Content-Type', 'application/csp-report')
      .send(JSON.stringify(report))
      .expect(204);
    await http
      .post('/csp-reports')
      .set('Content-Type', 'application/reports+json')
      .send(
        JSON.stringify([
          {
            type: 'csp-violation',
            body: {
              documentURL: 'https://spinhobby.com/',
              effectiveDirective: 'img-src',
              blockedURL: 'https://x.example/a.png',
            },
          },
        ]),
      )
      .expect(204);
    await http.post('/csp-reports').send({ message: 'not a report' }).expect(400);
  });
});
