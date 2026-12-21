import { afterAll, describe, expect, it } from 'vitest';
import { shopMidnight } from '../../src/common/shop-day.js';
import { shopDayOf, shopInstantSql, shopWallSql } from '../../src/common/shop-time.js';
import { startShop } from '../support/shop.js';

/*
 * The database counts shop days with the same rule as the code (src/common/shop-time.ts), whatever time-zone data it carries: the
 * SQL never asks the database what Calgary's offset is after Alberta's last clock change.
 */

const shop = await startShop();
afterAll(() => shop.close());
const { http, pglite, owner } = shop;

/** Late on Dec 18 and early on Dec 19, 2026, in Calgary (UTC-6). */
const MOMENTS: [string, string][] = [
  ['2026-12-19T06:30:00Z', '2026-12-19'], // 00:30 on Dec 19
  ['2026-12-19T05:30:00Z', '2026-12-18'], // 23:30 on Dec 18
  ['2026-01-15T06:30:00Z', '2026-01-14'], // 23:30 on Jan 14, before the change (UTC-7)
];

async function insertPaidOrder(paidAt: string) {
  const row = await pglite.query<{ id: number }>(
    `insert into public.orders (status, provider, subtotal_cents, discount_cents, shipping_cents, tax_cents, total_cents, shipping_method,
       billing_email, billing_address, shipping_address, paid_at, created_at)
     values ('paid', 'paypal', 2000, 0, 1500, 105, 3605, 'standard', 'late-night@example.com', '{}',
       '{"firstName":"Late","lastName":"Night","city":"Calgary","province":"AB","country":"CA"}', $1, $1) returning id`,
    [paidAt],
  );
  return row.rows[0].id;
}

describe('shop days in SQL', () => {
  it("gives the rule's day for a moment, and the rule's midnight for a day", async () => {
    for (const [at, day] of MOMENTS) {
      const row = await pglite.query<{ day: string; midnight: string }>(
        `select (${shopWallSql('$1::timestamptz')})::date::text as day,
                to_char((${shopInstantSql('$2::date::timestamp')}) at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"') as midnight`,
        [at, day],
      );
      expect(row.rows[0].day).toBe(day);
      expect(row.rows[0].day).toBe(shopDayOf(at));
      expect(row.rows[0].midnight).toBe(shopMidnight(day).toISOString().replace('.000', ''));
    }
  });

  it("puts an order paid at 23:30 in Calgary on that day in the orders export and the audit, with the shop's date and time", async () => {
    const id = await insertPaidOrder('2026-12-19T05:30:00Z');
    const csv = await http
      .get('/admin/orders/export.csv?from=2026-12-18&to=2026-12-18')
      .set('Authorization', owner.auth)
      .buffer(true)
      .parse((r, done) => {
        const chunks: Buffer[] = [];
        r.on('data', (c: Buffer) => chunks.push(c));
        r.on('end', () => done(null, Buffer.concat(chunks).toString('utf8')));
      })
      .expect(200);
    expect(csv.headers['content-disposition']).toContain(
      'filename="spin-hobby-orders-2026-12-18-to-2026-12-18.csv"',
    );
    expect(csv.body as string).toContain('2026-12-18 23:30');
    const next = await http
      .get('/admin/orders/export.csv?from=2026-12-19&to=2026-12-19')
      .set('Authorization', owner.auth)
      .buffer(true)
      .parse((r, done) => {
        const chunks: Buffer[] = [];
        r.on('data', (c: Buffer) => chunks.push(c));
        r.on('end', () => done(null, Buffer.concat(chunks).toString('utf8')));
      })
      .expect(200);
    expect(next.body as string).not.toContain('late-night@example.com');

    const audit = await http
      .get('/admin/audit/sales?from=2026-12-18&to=2026-12-18')
      .set('Authorization', owner.auth)
      .expect(200);
    expect(audit.body.orders.map((o: { id: number }) => o.id)).toContain(id);

    const slip = await http
      .get(`/admin/orders/packing-slips?ids=${id}`)
      .set('Authorization', owner.auth)
      .expect(200);
    expect(slip.body.html).toContain('Ordered Dec 18, 2026');
  });

  it("reports Node's and the database's zone data on /health without failing it", async () => {
    const res = await http.get('/health');
    expect(res.body.shopTime.rule).toBe('UTC-6');
    expect(res.body.shopTime.summary).toMatch(/^Calgary time is UTC-6 all year since 2026-03-08/);
    expect(typeof res.body.shopTime.node.agrees).toBe('boolean');
    expect(typeof res.body.shopTime.database.agrees).toBe('boolean');
    expect(res.body.checks).not.toHaveProperty('shopTime');
  });
});
