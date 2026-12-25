import { afterAll, describe, expect, it } from 'vitest';
import { shopDayOf } from '../../src/common/shop-time.js';
import { KNOWN_HOLD_TOKEN } from '../../src/modules/orders/orders.service.js';
import { mockFetch, seedProduct, signUp } from '../support/harness.js';
import { address, startShop } from '../support/shop.js';

/*
 * The checkout proof's hash (orders/own-hold.ts, provider_metadata.hold_token_hash) never leaves the API, whoever asks; and the
 * lookup that recognises a tab's token reads only the newest orders, never the whole table. Square and Resend are faked.
 */
process.env.PAYMENT_RECOVERY_INTERVAL_MINUTES = '0';
const shop = await startShop();
afterAll(() => shop.close());
const { http, pglite, owner, staff } = shop;

await http
  .put('/admin/settings')
  .set('Authorization', owner.auth)
  .send({ payment_provider: 'square' })
  .expect(200);

const unique = () => Math.random().toString(36).slice(2);
let n = 0;
const oneOff = async () => {
  const id = `HTP${++n}`;
  await seedProduct(pglite, {
    id,
    name: `One-off ${id}`,
    category: 'Figures',
    priceCents: 5000,
    stock: 1,
  });
  return `${id}_V`;
};
const intent = (variationId: string, who: { email: string; auth?: string; holdToken?: string }) => {
  const req = http.post('/checkout/intent');
  if (who.auth) req.set('Authorization', who.auth);
  return req.send({
    quote: {
      items: [{ variationId, quantity: 1 }],
      shippingMethod: 'standard',
      country: 'CA',
      province: 'AB',
    },
    email: who.email,
    billing: address,
    shipping: address,
    ...(who.holdToken ? { holdToken: who.holdToken } : {}),
  });
};
const hashOf = async (orderId: number) =>
  (
    await pglite.query<{ h: string }>(
      "select provider_metadata ->> 'hold_token_hash' as h from public.orders where id = $1",
      [orderId],
    )
  ).rows[0].h;

describe('the checkout proof never leaves the API', () => {
  it('no order answer of any role contains hold_token_hash or the hash', async () => {
    const email = `private-${unique()}@example.com`;
    const buyer = await signUp(pglite, email);
    const started = (await intent(await oneOff(), { email, auth: buyer.auth }).expect(200)).body;
    const mock = mockFetch({
      '/v2/orders': () => ({ order: { id: `SQ-ORDER-${unique()}` } }),
      '/v2/payments': () => ({
        payment: { id: `SQ-PAY-${unique()}`, status: 'COMPLETED', receipt_url: 'https://sq/r' },
      }),
      'api.resend.com': () => ({ id: `e-${unique()}` }),
    });
    const id = started.orderId as number;
    const hash = await hashOf(id);
    expect(hash).toMatch(/^[0-9a-f]{64}$/);
    try {
      await http
        .post('/square/payments')
        .send({ orderId: id, email, sourceId: 'cnon:card' })
        .expect(200);
      const today = shopDayOf(new Date());
      const answers: [string, () => Promise<{ status: number; text: string }>][] = [
        ['the intent', async () => ({ status: 200, text: JSON.stringify(started) })],
        ['buyer lookup', () => http.get('/orders/lookup').query({ order: id, email })],
        ['confirmation', () => http.get('/orders/confirmation').query({ order: id, email })],
        ['account history', () => http.get('/orders').set('Authorization', buyer.auth)],
        ['buyer GET /orders/:id', () => http.get(`/orders/${id}`).set('Authorization', buyer.auth)],
        ['staff GET /orders/:id', () => http.get(`/orders/${id}`).set('Authorization', staff.auth)],
        ['owner GET /orders/:id', () => http.get(`/orders/${id}`).set('Authorization', owner.auth)],
        ['admin list', () => http.get('/admin/orders').set('Authorization', staff.auth)],
        ['admin detail', () => http.get(`/admin/orders/${id}`).set('Authorization', staff.auth)],
        [
          'packing slip',
          () => http.get(`/admin/orders/${id}/packing-slip`).set('Authorization', staff.auth),
        ],
        [
          'packing slips',
          () =>
            http
              .get('/admin/orders/packing-slips')
              .query({ ids: String(id) })
              .set('Authorization', staff.auth),
        ],
        [
          'restock',
          () => http.post(`/admin/orders/${id}/restock`).set('Authorization', owner.auth).send({}),
        ],
        [
          'CSV export',
          () =>
            http
              .get('/admin/orders/export.csv')
              .query({ from: today, to: today })
              .set('Authorization', owner.auth)
              .buffer(true)
              .parse((res, done) => {
                let text = '';
                res.on('data', (c: Buffer) => (text += c.toString()));
                res.on('end', () => done(null, text));
              }),
        ],
      ];
      for (const [what, ask] of answers) {
        const res = await ask();
        const text =
          (res as { text?: string; body?: unknown }).text ||
          JSON.stringify((res as { body?: unknown }).body);
        expect(res.status, what).toBeLessThan(500);
        expect(text.length, what).toBeGreaterThan(0);
        expect(text, what).not.toContain('hold_token_hash');
        expect(text, what).not.toContain(hash);
      }
      // the answers that hold the order did carry it (so the checks above looked at real orders)
      expect((await http.get(`/orders/${id}`).set('Authorization', staff.auth)).body.order.id).toBe(
        id,
      );
      expect(
        (
          await http
            .get('/admin/orders/export.csv')
            .query({ from: today, to: today })
            .set('Authorization', owner.auth)
        ).text,
      ).toContain(`${id}`);
    } finally {
      mock.restore();
    }
  });
});

describe("recognising a tab's token", () => {
  const backdate = (id: number, days: number) =>
    pglite.query(
      "update public.orders set created_at = now() - make_interval(days => $2::int), status = 'cancelled' where id = $1",
      [id, days],
    );

  it('keeps the token of a checkout inside the bound (the last week), and mints a new one past it', async () => {
    const email = 'tab@example.com';
    const first = (await intent(await oneOff(), { email }).expect(200)).body;
    await backdate(first.orderId, 6);
    const kept = (await intent(await oneOff(), { email, holdToken: first.holdToken }).expect(200))
      .body;
    expect(kept.holdToken).toBe(first.holdToken);
    expect(await hashOf(kept.orderId)).toBe(await hashOf(first.orderId));

    const old = (await intent(await oneOff(), { email }).expect(200)).body;
    await backdate(old.orderId, 8);
    const fresh = (await intent(await oneOff(), { email, holdToken: old.holdToken }).expect(200))
      .body;
    expect(fresh.holdToken).not.toBe(old.holdToken);
  });

  it('never reads the whole orders table: the newest by their primary key, any age by the hash (the planner, with sequential scans priced out)', async () => {
    const literal = KNOWN_HOLD_TOKEN.replace('$1', `'${'0'.repeat(64)}'`)
      .replace('$2::bigint', '5000')
      .replace('$3::int', '7');
    const plan = async (sql: string) => {
      await pglite.query('set enable_seqscan = off');
      try {
        return (await pglite.query<Record<string, string>>(`explain ${sql}`)).rows
          .map((r) => Object.values(r)[0])
          .join('\n');
      } finally {
        await pglite.query('reset enable_seqscan');
      }
    };
    const bounded = await plan(literal);
    expect(bounded).toMatch(/Index (Only )?Scan.* using orders_pkey on orders/);
    expect(bounded).not.toMatch(/Seq Scan on orders/);
    // a quote looks however old the order is (OWN_SETTLED, quote.service.ts)
    const unbounded = await plan(
      "select id from public.orders where provider_metadata ->> 'hold_token_hash' = 'x' limit 1",
    );
    expect(unbounded).toMatch(/using orders_hold_token_idx on orders/);
  });
});
