import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { orderByClosesAt } from '../../src/common/order-by.js';
import { shopDay } from '../../src/common/shop-day.js';
import { createDatabase } from '../support/harness.js';
import { future, startShop } from '../support/shop.js';

const SOURCE = join(import.meta.dirname, '..', '..', 'supabase', 'migrations');
const FILE = '20261219002300_preorder_last_day.sql';
const FILES = readdirSync(SOURCE)
  .filter((f) => f.endsWith('.sql'))
  .sort();
const today = shopDay();
const yesterday = shopDay(new Date(Date.now() - 86_400_000));

describe(FILE, () => {
  it('is safe to run twice, and makes the database close a pre-order when the API does', async () => {
    const { pglite } = await createDatabase({ migrations: FILES.filter((f) => f < FILE) });
    const status = async (day: string) =>
      (
        await pglite.query<{ s: string }>(
          "select public.product_status('preorder', $1::timestamptz, null, 2) as s",
          [day], // the admin saves a plain day: 00:00 UTC on it
        )
      ).rows[0].s;
    // before: a pre-order showed closed on its own order-by day (from 6 p.m. Calgary time the evening before)
    expect(await status(today)).toBe('closed');

    const sql = readFileSync(join(SOURCE, FILE), 'utf8');
    await pglite.exec(sql);
    await pglite.exec(sql);

    expect(await status(today)).toBe('pre');
    expect(await status(yesterday)).toBe('closed');
    expect(
      (
        await pglite.query<{ s: string }>(
          "select public.product_status('preorder', null, null, 2) as s",
        )
      ).rows[0].s,
    ).toBe('pre');
    expect(
      (
        await pglite.query<{ s: string }>(
          "select public.product_status('auto', $1::timestamptz, 0, 2) as s",
          [yesterday],
        )
      ).rows[0].s,
    ).toBe('out');
    // the closing moment, the same as the API's for days before and after Alberta stopped changing its clocks
    for (const day of [
      '2026-01-15',
      '2026-03-07',
      '2026-03-08',
      '2026-11-01',
      '2026-12-20',
      '2026-12-31',
      '2027-07-01',
    ]) {
      const { rows } = await pglite.query<{ at: Date }>(
        'select public.order_by_closes_at($1::timestamptz) as at',
        [day],
      );
      expect(new Date(rows[0].at).toISOString(), day).toBe(
        orderByClosesAt(`${day}T00:00:00Z`).toISOString(),
      );
    }
    expect(orderByClosesAt('2026-12-20T00:00:00Z').toISOString()).toBe('2026-12-21T06:00:00.000Z');
    await pglite.close();
  });
});

describe('a pre-order on its last day, in the shop', async () => {
  const shop = await startShop();
  afterAll(() => shop.close());

  it('is still a pre-order in the catalog and the cart until midnight in Calgary', async () => {
    const { http, pglite } = shop;
    await pglite.query(
      "update public.product_metadata set order_by_date = $1 where square_item_id = 'FIG1'",
      [today],
    );
    await pglite.query(
      "update public.product_metadata set order_by_date = $1 where square_item_id = 'OLD1'",
      [yesterday],
    );
    const items = (await http.get('/products?limit=60').expect(200)).body.items;
    expect(items.find((p: { id: string }) => p.id === 'FIG1')).toMatchObject({
      status: 'pre',
      orderByDate: `${today}T00:00:00.000Z`,
    });
    expect(items.find((p: { id: string }) => p.id === 'OLD1')).toMatchObject({ status: 'closed' });
    const q = (
      await http
        .post('/cart/quote')
        .send({
          items: [{ variationId: 'FIG1_V', quantity: 1 }],
          shippingMethod: 'standard',
          country: 'CA',
          province: 'AB',
        })
        .expect(200)
    ).body;
    expect(q.warnings).toEqual([]);
    expect(q.lines).toHaveLength(1);
    await pglite.query(
      "update public.product_metadata set order_by_date = $1 where square_item_id = 'FIG1'",
      [future(20)],
    );
  });
});
