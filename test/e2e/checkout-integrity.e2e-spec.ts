import type { PGlite } from '@electric-sql/pglite';
import type { INestApplication } from '@nestjs/common';
import { createHmac } from 'node:crypto';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { OrdersService } from '../../src/modules/orders/orders.service.js';
import {
  createApp,
  createDatabase,
  JWT_SECRET,
  mockFetch,
  seedProduct,
  signUp,
} from '../support/harness.js';
import { squarePayments } from '../support/square-payments.js';

/**
 * Checkout integrity: a failed payment frees its item, stock is re-checked before every charge, and a code is never used more often
 * than its limit. Square is faked; each product here is used by one test only.
 */
let pglite: PGlite;
let app: INestApplication;
let http: ReturnType<typeof request>;
let aki: Awaited<ReturnType<typeof signUp>>;
let ben: Awaited<ReturnType<typeof signUp>>;
let owner: Awaited<ReturnType<typeof signUp>>;

const address = {
  firstName: 'Aki',
  lastName: 'Tanaka',
  address1: '10 Jasper Ave',
  city: 'Edmonton',
  province: 'AB',
  postalCode: 'T5J 0N3',
  country: 'CA',
};
const cart = (variationId: string, discountCode?: string) => ({
  items: [{ variationId, quantity: 1 }],
  shippingMethod: 'standard',
  country: 'CA',
  province: 'AB',
  ...(discountCode ? { discountCode } : {}),
});
const intent = (
  variationId: string,
  options: { email?: string; auth?: string; code?: string } = {},
) => {
  const req = http.post('/checkout/intent');
  if (options.auth) req.set('Authorization', options.auth);
  return req.send({
    quote: cart(variationId, options.code),
    email: options.email ?? 'fan@example.com',
    billing: address,
    shipping: address,
  });
};
const quote = (variationId: string) => http.post('/cart/quote').send(cart(variationId));
const pay = (orderId: number, email = 'fan@example.com') =>
  http.post('/square/payments').send({ orderId, email, sourceId: 'cnon:card' });
const order = async (id: number) =>
  (
    await pglite.query<any>('select status, provider_metadata from public.orders where id = $1', [
      id,
    ])
  ).rows[0];
const events = async (id: number) =>
  (
    await pglite.query<any>(
      'select event_type from public.order_events where order_id = $1 order by id',
      [id],
    )
  ).rows.map((e) => e.event_type);
// a checkout that was never paid is not an order to its buyer: the guest lookup doesn't find it
const notFoundByBuyer = (id: number) =>
  http.get('/orders/lookup').query({ order: id, email: 'fan@example.com' }).expect(404);
const usesOf = async (code: string) =>
  (await pglite.query<any>('select uses from public.discount_codes where code = $1', [code]))
    .rows[0].uses;
const discountOf = async (id: number) =>
  (await pglite.query<any>('select discount_cents from public.orders where id = $1', [id])).rows[0]
    .discount_cents;
const backdate = (orderId: number, minutes: number) =>
  pglite.query(
    'update public.orders set created_at = now() - make_interval(mins => $2::int) where id = $1',
    [orderId, minutes],
  );
const addCode = (code: string, maxUses: number) =>
  pglite.query(
    "insert into public.discount_codes (code, kind, value, max_uses) values ($1, 'amount', 500, $2)",
    [code, maxUses],
  );

const declined = () =>
  new Response(
    JSON.stringify({
      errors: [
        {
          category: 'PAYMENT_METHOD_ERROR',
          code: 'GENERIC_DECLINE',
          detail: "Authorization error: 'GENERIC_DECLINE'",
        },
      ],
    }),
    { status: 402, headers: { 'content-type': 'application/json' } },
  );
const completed = () => ({
  payment: {
    id: `SQ-PAY-${Math.random().toString(36).slice(2)}`,
    status: 'COMPLETED',
    receipt_url: 'https://sq/receipt',
  },
});
/** Square answers the order call, and each payment call with the next answer in `payments` (the last one repeats). */
const square = (...payments: (() => unknown)[]) => {
  let n = 0;
  return mockFetch({
    '/v2/orders': () => ({ order: { id: `SQ-ORDER-${Math.random().toString(36).slice(2)}` } }),
    '/v2/payments': () => payments[Math.min(n++, payments.length - 1)](),
  });
};
const paymentCalls = (mock: ReturnType<typeof mockFetch>) =>
  mock.calls.filter((c) => c.url.endsWith('/v2/payments'));
const oneOff = (id: string, stock = 1) =>
  seedProduct(pglite, { id, name: `One-off ${id}`, category: 'Figures', priceCents: 5000, stock });
/** Square's inventory webhook, as when the shop sells units at the counter. */
const soldInPerson = async (variationId: string, left: number) => {
  const raw = JSON.stringify({
    event_id: `evt-${variationId}-${left}`,
    type: 'inventory.count.updated',
    created_at: new Date().toISOString(),
    data: {
      object: {
        inventory_counts: [
          { catalog_object_id: variationId, state: 'IN_STOCK', quantity: String(left) },
        ],
      },
    },
  });
  const sig = createHmac('sha256', 'whsec')
    .update('https://api.spinhobby.com/webhooks/square' + raw)
    .digest('base64');
  await http
    .post('/webhooks/square')
    .set('Content-Type', 'application/json')
    .set('x-square-hmacsha256-signature', sig)
    .send(raw)
    .expect(200);
};

beforeAll(async () => {
  Object.assign(process.env, {
    SUPABASE_JWT_SECRET: JWT_SECRET,
    OWNER_EMAILS: 'boss@spinhobby.com',
    ALLOWED_ORIGINS: 'http://localhost:5173',
    SQUARE_ACCESS_TOKEN: 'sq-token',
    SQUARE_LOCATION_ID: 'LOC1',
    SQUARE_ENV: 'sandbox',
    SQUARE_APPLICATION_ID: 'sandbox-sq0idb-app',
    SQUARE_WEBHOOK_SIGNATURE_KEY: 'whsec',
    SQUARE_WEBHOOK_URL: 'https://api.spinhobby.com/webhooks/square',
    SUPABASE_URL: 'https://proj.supabase.co',
    SUPABASE_SERVICE_ROLE_KEY: 'service-key',
  });
  delete process.env.RESEND_API_KEY;
  const db = await createDatabase();
  pglite = db.pglite;
  app = await createApp(db.driver);
  http = request(app.getHttpServer());
  owner = await signUp(pglite, 'boss@spinhobby.com');
  aki = await signUp(pglite, 'aki@example.com');
  ben = await signUp(pglite, 'ben@example.com');
  await http
    .put('/admin/settings')
    .set('Authorization', owner.auth)
    .send({ payment_provider: 'square' })
    .expect(200);
  for (const id of [
    'DECL',
    'FAIL',
    'UNKN',
    'MINE',
    'ABND',
    'FLIGHT',
    'RACE',
    'SOLD',
    'CODE1',
    'CODE2',
    'CODE3',
    'CODE4',
  ])
    await seedProduct(pglite, {
      id,
      name: `One-off ${id}`,
      category: 'Figures',
      priceCents: 5000,
      stock: 1,
    });
  await seedProduct(pglite, {
    id: 'PAIR',
    name: 'Two left',
    category: 'Figures',
    priceCents: 5000,
    stock: 2,
  });
});

afterAll(async () => {
  await app?.close();
  await pglite?.close();
});

describe('a failed payment frees the item', () => {
  it('lets the same buyer pay again after a declined card, without ever seeing the item sold out', async () => {
    const mock = square(declined, completed);
    try {
      const first = await intent('DECL_V').expect(200);
      const refused = await pay(first.body.orderId).expect(402);
      expect(refused.body).toMatchObject({ success: false, code: 'PAYMENT_DECLINED' });
      expect(refused.body.error).toContain('You have not been charged');
      expect((await order(first.body.orderId)).status).toBe('cancelled');
      expect(await events(first.body.orderId)).toEqual(['created', 'payment_failed']);
      await notFoundByBuyer(first.body.orderId);

      // in between, the item is still there for them
      expect((await quote('DECL_V').expect(200)).body.warnings).toEqual([]);

      // pressing Pay again makes a new checkout, which gets a payable intent and completes
      const again = await intent('DECL_V').expect(200);
      expect(again.body.orderId).not.toBe(first.body.orderId);
      expect((await pay(again.body.orderId).expect(200)).body.status).toBe('paid');

      // one key per order: the declined attempt and the paid one never share an idempotency key
      const keys = paymentCalls(mock).map((c) => c.body.idempotency_key);
      expect(keys).toEqual([
        `spin-hobby-payment-${first.body.orderId}`,
        `spin-hobby-payment-${again.body.orderId}`,
      ]);
      // and the declined order can't be charged any more
      const before = mock.calls.length;
      expect((await pay(first.body.orderId).expect(409)).body.code).toBe('ORDER_EXPIRED');
      expect(mock.calls.length).toBe(before);
    } finally {
      mock.restore();
    }
  });

  it('frees the item when Square answers with a FAILED payment', async () => {
    const mock = square(() => ({ payment: { id: 'SQ-F', status: 'FAILED' } }));
    try {
      const first = await intent('FAIL_V').expect(200);
      await pay(first.body.orderId).expect(402);
      expect((await order(first.body.orderId)).status).toBe('cancelled');
      expect((await quote('FAIL_V').expect(200)).body.warnings).toEqual([]);
    } finally {
      mock.restore();
    }
  });

  it('keeps the order and its hold when the outcome is unknown (Square errored or timed out)', async () => {
    const mock = square(
      () => new Response('{}', { status: 500 }),
      () => {
        throw new TypeError('fetch failed');
      },
    );
    try {
      const first = await intent('UNKN_V').expect(200);
      await pay(first.body.orderId).expect(502);
      await pay(first.body.orderId).expect(500);
      const row = await order(first.body.orderId);
      expect(row.status).toBe('pending');
      expect(row.provider_metadata.capture_started_at).toBeTruthy();
      // the money may still move, so nobody else can take the item meanwhile
      expect((await quote('UNKN_V').expect(200)).body.warnings).toEqual([
        expect.objectContaining({ code: 'OUT_OF_STOCK' }),
      ]);
    } finally {
      mock.restore();
    }
  });
});

describe("one buyer's hold", () => {
  it("still refuses everyone else, and nobody can cancel another person's hold", async () => {
    const mine = await intent('MINE_V', { auth: aki.auth, email: 'aki@example.com' }).expect(200);

    // another signed-in buyer, a guest, and a guest using Aki's own email address are all refused
    const other = await intent('MINE_V', { auth: ben.auth, email: 'ben@example.com' }).expect(409);
    expect(other.body).toMatchObject({
      code: 'CART_CHANGED',
      quote: { warnings: [{ code: 'OUT_OF_STOCK' }] },
    });
    await intent('MINE_V', { email: 'guest@example.com' }).expect(409);
    await intent('MINE_V', { email: 'aki@example.com' }).expect(409);
    // paying it needs the order's own billing email
    const mock = square(declined);
    try {
      await pay(mine.body.orderId, 'ben@example.com').expect(404);
      expect(mock.calls).toHaveLength(0);
    } finally {
      mock.restore();
    }
    expect((await order(mine.body.orderId)).status).toBe('pending');
    expect(await events(mine.body.orderId)).toEqual(['created']);
  });
});

describe("the same buyer's abandoned checkout", () => {
  it('does not block their new checkout: the earlier unpaid one is replaced', async () => {
    const abandoned = await intent('ABND_V', { auth: aki.auth }).expect(200);
    const fresh = await intent('ABND_V', { auth: aki.auth }).expect(200);
    expect((await order(abandoned.body.orderId)).status).toBe('cancelled');
    expect(await events(abandoned.body.orderId)).toEqual(['created', 'superseded']);
    const mock = square(completed);
    try {
      expect((await pay(fresh.body.orderId).expect(200)).body.status).toBe('paid');
      // the replaced one can never be charged
      expect((await pay(abandoned.body.orderId).expect(409)).body.code).toBe('ORDER_EXPIRED');
      expect(paymentCalls(mock)).toHaveLength(1);
    } finally {
      mock.restore();
    }
  });

  it('never cancels an order whose payment is in flight or captured', async () => {
    // in flight: the charge was asked for and Square's answer was lost
    const lost = square(() => new Response('{}', { status: 503 }));
    let inFlight: number;
    try {
      inFlight = (await intent('FLIGHT_V', { auth: aki.auth }).expect(200)).body.orderId;
      await pay(inFlight).expect(502);
    } finally {
      lost.restore();
    }
    // blocked, and told the earlier payment is still being checked (not that the item sold): a second order could be a second charge
    const blocked = await intent('FLIGHT_V', { auth: aki.auth }).expect(504);
    expect(blocked.body.code).toBe('PAYMENT_UNCONFIRMED');
    expect(blocked.body.error).toContain("Please don't pay again yet");
    expect((await order(inFlight)).status).toBe('pending');
    expect(await events(inFlight)).toEqual(['created']);

    // captured: a paid order of theirs stays paid when they check out the same item again
    const ok = square(completed);
    try {
      const paid = (await intent('PAIR_V', { auth: aki.auth }).expect(200)).body.orderId;
      await pay(paid).expect(200);
      await intent('PAIR_V', { auth: aki.auth }).expect(200);
      expect((await order(paid)).status).toBe('paid');
    } finally {
      ok.restore();
    }

    // and a checkout whose charge starts after the newer one replaced it is refused before Square is asked
    const orders = app.get(OrdersService);
    const old = (await intent('RACE_V', { auth: ben.auth }).expect(200)).body.orderId;
    await intent('RACE_V', { auth: ben.auth }).expect(200);
    await expect(orders.beginCapture(old)).rejects.toMatchObject({ code: 'ORDER_EXPIRED' });
  });
});

describe('stock is re-checked before every charge', () => {
  it('refuses a checkout inside its hold when the unit sold in person, before charging', async () => {
    const mine = await intent('SOLD_V').expect(200);
    // the shop sells it at the counter: Square's inventory webhook lowers the snapshot to 0
    const raw = JSON.stringify({
      event_id: 'evt-sold',
      type: 'inventory.count.updated',
      created_at: new Date().toISOString(),
      data: {
        object: {
          inventory_counts: [{ catalog_object_id: 'SOLD_V', state: 'IN_STOCK', quantity: '0' }],
        },
      },
    });
    const sig = createHmac('sha256', 'whsec')
      .update('https://api.spinhobby.com/webhooks/square' + raw)
      .digest('base64');
    await http
      .post('/webhooks/square')
      .set('Content-Type', 'application/json')
      .set('x-square-hmacsha256-signature', sig)
      .send(raw)
      .expect(200);

    const mock = square(completed);
    try {
      const res = await pay(mine.body.orderId).expect(409);
      expect(res.body).toMatchObject({ success: false, code: 'ORDER_EXPIRED' });
      expect(res.body.error).toContain('just sold');
      expect(res.body.error).toContain('not been charged');
      expect(mock.calls).toHaveLength(0);
    } finally {
      mock.restore();
    }
    expect((await order(mine.body.orderId)).status).toBe('cancelled');
    expect(await events(mine.body.orderId)).toEqual(['created', 'sold_out']);
    await notFoundByBuyer(mine.body.orderId);
  });

  it('starts only one of two charges for the last unit when both checkouts had outlived their hold', async () => {
    await oneOff('LASTONE');
    const orders = app.get(OrdersService);
    const outlived = async (email: string) => {
      const id = (await intent('LASTONE_V', { email }).expect(200)).body.orderId as number;
      await pglite.query(
        "update public.orders set created_at = now() - interval '45 minutes' where id = $1",
        [id],
      );
      return id;
    };
    const ids = [await outlived('one@example.com'), await outlived('two@example.com')];
    // both pass the check before either charge starts
    for (const id of ids)
      await orders.assertCapturable({ id, status: 'pending', provider_metadata: {} });
    const [first, second] = await Promise.allSettled(ids.map((id) => orders.beginCapture(id)));
    expect(first.status).toBe('fulfilled');
    expect(second).toMatchObject({ status: 'rejected', reason: { code: 'ORDER_EXPIRED' } });
    expect((await order(ids[1])).status).toBe('cancelled');
    expect(await events(ids[1])).toEqual(['created', 'sold_out']);
    // a retry of the charge that started is not judged by the stock again
    await expect(orders.beginCapture(ids[0])).resolves.toMatchObject({ again: true });
  });
});

describe('a code with one use', () => {
  it('is held by the first open checkout, so a second buyer is told before paying', async () => {
    await addCode('ONCE-A', 1);
    const first = await intent('CODE1_V', { code: 'once-a' }).expect(200);
    expect(await discountOf(first.body.orderId)).toBe(500);

    const second = await intent('CODE2_V', { email: 'other@example.com', code: 'ONCE-A' }).expect(
      409,
    );
    expect(second.body).toMatchObject({
      code: 'CART_CHANGED',
      quote: { discount: null, discountMessage: 'That code has been used up.' },
    });
    const mock = square(completed);
    try {
      await pay(first.body.orderId).expect(200);
    } finally {
      mock.restore();
    }
    expect(await usesOf('ONCE-A')).toBe(1);
  });

  it('is redeemed once only when two open checkouts carry it, and the second buyer is refused before the charge', async () => {
    await addCode('ONCE-B', 1);
    const slow = await intent('CODE3_V', { code: 'ONCE-B' }).expect(200);
    await backdate(slow.body.orderId, 31); // its hold lapsed (or it predates this check): it no longer reserves the code
    const quick = await intent('CODE4_V', { email: 'quick@example.com', code: 'ONCE-B' }).expect(
      200,
    );

    const mock = square(completed);
    try {
      await pay(quick.body.orderId, 'quick@example.com').expect(200);
      const before = paymentCalls(mock).length;
      const refused = await pay(slow.body.orderId).expect(409);
      expect(refused.body).toMatchObject({ success: false, code: 'DISCOUNT_USED_UP' });
      expect(refused.body.error).toContain('not been charged');
      expect(paymentCalls(mock).length).toBe(before);
    } finally {
      mock.restore();
    }
    expect(await usesOf('ONCE-B')).toBe(1);
    expect((await order(slow.body.orderId)).status).toBe('cancelled');
    expect(await events(slow.body.orderId)).toEqual(['created', 'code_used_up']);
    await notFoundByBuyer(slow.body.orderId);
  });

  it('gives the use back when the card is declined', async () => {
    await addCode('ONCE-C', 1);
    await seedProduct(pglite, {
      id: 'CODE5',
      name: 'C5',
      category: 'Figures',
      priceCents: 5000,
      stock: 1,
    });
    const mock = square(declined, completed);
    try {
      const first = await intent('CODE5_V', { code: 'ONCE-C' }).expect(200);
      await pay(first.body.orderId).expect(402);
      expect(await usesOf('ONCE-C')).toBe(0);
      const again = await intent('CODE5_V', { code: 'ONCE-C' }).expect(200);
      expect(await discountOf(again.body.orderId)).toBe(500);
      await pay(again.body.orderId).expect(200);
    } finally {
      mock.restore();
    }
    expect(await usesOf('ONCE-C')).toBe(1);
  });

  it('records a late payment past the limit without counting it twice, and tells the owner', async () => {
    await addCode('ONCE-D', 1);
    await seedProduct(pglite, {
      id: 'CODE6',
      name: 'C6',
      category: 'Figures',
      priceCents: 5000,
      stock: 2,
    });
    const orders = app.get(OrdersService);
    const lost = square(() => new Response('{}', { status: 504 }));
    let late: number;
    try {
      late = (await intent('CODE6_V', { code: 'ONCE-D' }).expect(200)).body.orderId;
      await pay(late).expect(502);
    } finally {
      lost.restore();
    }
    expect(await usesOf('ONCE-D')).toBe(1); // claimed before the charge
    // an unsure charge keeps its hold (orders/unsure-charge.ts) however long: only the provider or a person ends it
    await backdate(late, 25 * 60);
    await pglite.query(
      `update public.orders set provider_metadata = provider_metadata || jsonb_build_object('capture_started_at', now() - interval '25 hours')
        where id = $1`,
      [late],
    );
    await orders.expireStale();
    expect(await usesOf('ONCE-D')).toBe(1);
    // staff cancel it by hand once it is on the stuck-payment alert
    expect(await orders.cancelUnpaid(late, 'staff')).toEqual({ cancelled: true });
    expect(await usesOf('ONCE-D')).toBe(0); // given back with the cancelled checkout

    const ok = square(completed);
    try {
      const next = await intent('CODE6_V', { email: 'next@example.com', code: 'ONCE-D' }).expect(
        200,
      );
      await pay(next.body.orderId, 'next@example.com').expect(200);
    } finally {
      ok.restore();
    }
    expect(await usesOf('ONCE-D')).toBe(1);

    // the lost payment did go through after all: the buyer paid what they saw, so the order stands
    expect(await orders.markPaid(late, 'SQ-LATE', null, {})).toEqual({
      status: 'paid',
      first: true,
    });
    expect(await usesOf('ONCE-D')).toBe(1);
    // paid after staff cancelled it: marked for a decision (OrdersService.notePaidAfterCancel)
    expect(await events(late)).toEqual([
      'created',
      'cancelled',
      'code_over_limit',
      'paid',
      'paid_after_cancel',
    ]);
  });
});

describe('more edges of checkout integrity', () => {
  it("replaces the same buyer's open checkout that holds their code, even for a different item, but never another buyer's", async () => {
    await addCode('PTS-R1', 1);
    await oneOff('R1A');
    await oneOff('R1B');
    await oneOff('R1C');
    // Aki starts a checkout with their single-use points code, closes the window, and checks out another item with it
    const first = await intent('R1A_V', { auth: aki.auth, code: 'PTS-R1' }).expect(200);
    const second = await intent('R1B_V', { auth: aki.auth, code: 'PTS-R1' }).expect(200);
    expect(await discountOf(second.body.orderId)).toBe(500);
    expect((await order(first.body.orderId)).status).toBe('cancelled');
    expect(await events(first.body.orderId)).toEqual(['created', 'superseded']);
    // Ben typing the same code does not replace Aki's checkout: he is told it is used up
    const other = await intent('R1C_V', { auth: ben.auth, code: 'PTS-R1' }).expect(409);
    expect(other.body.quote.discountMessage).toBe('That code has been used up.');
    expect((await order(second.body.orderId)).status).toBe('pending');
  });

  it('sends a retry of a charge that already started to Square, even when the count dropped meanwhile', async () => {
    await oneOff('RETRY');
    const lost = square(() => new Response('{}', { status: 503 }));
    let id: number;
    try {
      id = (await intent('RETRY_V').expect(200)).body.orderId;
      await pay(id).expect(502);
    } finally {
      lost.restore();
    }
    // the lost charge went through, and Square's count for the unit it sold reaches us first
    await soldInPerson('RETRY_V', 0);
    const row = (
      await pglite.query<any>(
        'select square_order_id, total_cents from public.orders where id = $1',
        [id],
      )
    ).rows[0];
    // the stock no longer fits, so Square is asked first: it holds this order's payment
    const atSquare = squarePayments();
    const payment = atSquare.hold({
      id: 'SQ-PAY-FIRST',
      status: 'COMPLETED',
      order_id: row.square_order_id,
      amount_money: { amount: Number(row.total_cents), currency: 'CAD' },
    });
    const ok = mockFetch({
      '/v2/payments/': atSquare.lookup,
      '/v2/payments': (init) => (init?.method === 'GET' ? { payments: [payment] } : { payment }),
    });
    try {
      const res = await pay(id).expect(200);
      expect(res.body.status).toBe('paid');
      // one key for the order, so Square answers with the first payment instead of charging again
      expect(paymentCalls(ok).map((c) => c.body.idempotency_key)).toEqual([
        `spin-hobby-payment-${id}`,
      ]);
    } finally {
      ok.restore();
    }
  });

  it("frees the order when Square's order call fails before any charge, unless a charge for it has started", async () => {
    await oneOff('SQORD1');
    await oneOff('SQORD2');
    const broken = mockFetch({
      '/v2/orders': () => new Response('{}', { status: 500 }),
      '/v2/payments': () => completed(),
    });
    try {
      const free = (await intent('SQORD1_V').expect(200)).body.orderId;
      await pay(free).expect(502);
      expect(paymentCalls(broken)).toHaveLength(0);
      expect((await order(free)).status).toBe('cancelled');
      expect((await quote('SQORD1_V').expect(200)).body.warnings).toEqual([]);

      // another request for the same order (a double press) has started its charge: this one's failure leaves the order alone
      const busy = (await intent('SQORD2_V').expect(200)).body.orderId;
      await app.get(OrdersService).beginCapture(busy);
      await pay(busy).expect(502);
      expect(paymentCalls(broken)).toHaveLength(0);
      expect((await order(busy)).status).toBe('pending');
      expect(await events(busy)).toEqual(['created']);
    } finally {
      broken.restore();
    }
  });

  it('cancels a several-item order whole when one unit sold in person, and frees the rest', async () => {
    await oneOff('MULTA');
    await oneOff('MULTB');
    const res = await http
      .post('/checkout/intent')
      .send({
        quote: {
          items: [
            { variationId: 'MULTA_V', quantity: 1 },
            { variationId: 'MULTB_V', quantity: 1 },
          ],
          shippingMethod: 'standard',
          country: 'CA',
          province: 'AB',
        },
        email: 'fan@example.com',
        billing: address,
        shipping: address,
      })
      .expect(200);
    await soldInPerson('MULTB_V', 0);
    const mock = square(completed);
    try {
      expect((await pay(res.body.orderId).expect(409)).body.error).toContain('not been charged');
      expect(mock.calls).toHaveLength(0);
    } finally {
      mock.restore();
    }
    expect((await order(res.body.orderId)).status).toBe('cancelled');
    expect((await quote('MULTA_V').expect(200)).body.warnings).toEqual([]);
  });

  it('lets exactly one of two checkouts sent at the same moment take a single-use code', async () => {
    await addCode('ONCE-RACE', 1);
    await oneOff('RACE1');
    await oneOff('RACE2');
    const [a, b] = await Promise.all([
      intent('RACE1_V', { email: 'a@example.com', code: 'ONCE-RACE' }),
      intent('RACE2_V', { email: 'b@example.com', code: 'ONCE-RACE' }),
    ]);
    expect([a.status, b.status].sort()).toEqual([200, 409]);
    const lost = a.status === 409 ? a : b;
    expect(lost.body.quote.discountMessage).toBe('That code has been used up.');
  });

  it('refuses a used-up code before a test payment', async () => {
    const saved = { ...process.env };
    process.env.SQUARE_ACCESS_TOKEN = '';
    process.env.DEV_TEST_PAYMENTS = 'true';
    try {
      await addCode('ONCE-TEST', 1);
      await oneOff('TPAY1');
      await oneOff('TPAY2');
      const slow = await intent('TPAY1_V', { code: 'ONCE-TEST' }).expect(200);
      expect(slow.body.provider).toBe('test');
      await backdate(slow.body.orderId, 31);
      const quick = await intent('TPAY2_V', { email: 'quick@example.com', code: 'ONCE-TEST' });
      await http
        .post('/checkout/test-payment')
        .send({ orderId: quick.body.orderId, email: 'quick@example.com' })
        .expect(200);
      const refused = await http
        .post('/checkout/test-payment')
        .send({ orderId: slow.body.orderId, email: 'fan@example.com' })
        .expect(409);
      expect(refused.body.code).toBe('DISCOUNT_USED_UP');
      expect((await order(slow.body.orderId)).status).toBe('cancelled');
      expect(await usesOf('ONCE-TEST')).toBe(1);
    } finally {
      Object.assign(process.env, saved);
      if (!('DEV_TEST_PAYMENTS' in saved)) delete process.env.DEV_TEST_PAYMENTS;
    }
  });

  it('refuses a used-up code before a PayPal capture', async () => {
    Object.assign(process.env, {
      PAYPAL_CLIENT_ID: 'pp-client',
      PAYPAL_CLIENT_SECRET: 'pp-secret',
    });
    await http
      .put('/admin/settings')
      .set('Authorization', owner.auth)
      .send({ payment_provider: 'paypal' })
      .expect(200);
    let n = 0;
    const paypal = mockFetch({
      '/v1/oauth2/token': () => ({ access_token: 'tok' }),
      '/capture': (_init, url) => ({
        status: 'COMPLETED',
        purchase_units: [{ payments: { captures: [{ id: `CAP-${url.split('/').at(-2)}` }] } }],
        links: [],
      }),
      '/v2/checkout/orders': () => ({ id: `PP-R6-${++n}` }),
    });
    try {
      await addCode('ONCE-PP', 1);
      await oneOff('PP1');
      await oneOff('PP2');
      const slow = await intent('PP1_V', { code: 'ONCE-PP' }).expect(200);
      await backdate(slow.body.orderId, 31);
      const quick = await intent('PP2_V', { email: 'quick@example.com', code: 'ONCE-PP' }).expect(
        200,
      );
      await http
        .post('/paypal/capture')
        .send({ paypalOrderId: quick.body.paypalOrderId })
        .expect(200);
      const refused = await http
        .post('/paypal/capture')
        .send({ paypalOrderId: slow.body.paypalOrderId })
        .expect(409);
      expect(refused.body.code).toBe('DISCOUNT_USED_UP');
      expect(
        paypal.calls.filter((c) => c.url.endsWith(`${slow.body.paypalOrderId}/capture`)),
      ).toEqual([]);
      expect(await usesOf('ONCE-PP')).toBe(1);
    } finally {
      paypal.restore();
      delete process.env.PAYPAL_CLIENT_ID;
      delete process.env.PAYPAL_CLIENT_SECRET;
      await http
        .put('/admin/settings')
        .set('Authorization', owner.auth)
        .send({ payment_provider: 'square' })
        .expect(200);
    }
  });

  it("does not let a declined card on someone else's order cancel their hold", async () => {
    await oneOff('HOLD');
    const mine = await intent('HOLD_V', { auth: aki.auth, email: 'aki@example.com' }).expect(200);
    const mock = square(declined);
    try {
      // Ben pays Aki's order with his own email and a card that is declined: the order is not his, so nothing is asked of Square
      await pay(mine.body.orderId, 'ben@example.com').expect(404);
      expect(mock.calls).toHaveLength(0);
    } finally {
      mock.restore();
    }
    expect((await order(mine.body.orderId)).status).toBe('pending');
    await intent('HOLD_V', { auth: ben.auth, email: 'ben@example.com' }).expect(409);
  });
});
