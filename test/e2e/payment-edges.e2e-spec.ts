import { createHmac } from 'node:crypto';
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { OrderAlertsService } from '../../src/modules/orders/order-alerts.service.js';
import { OrdersService } from '../../src/modules/orders/orders.service.js';
import { PaymentRecoveryService } from '../../src/modules/payments/payment-recovery.service.js';
import { SquareOrderCloser } from '../../src/modules/payments/square-order-closer.service.js';
import {
  CodeUsesCheckService,
  driftLine,
} from '../../src/modules/discounts/code-uses-check.service.js';
import { mockFetch, seedProduct } from '../support/harness.js';
import { address, startShop } from '../support/shop.js';

/*
 * Stock and payment edges: a retry re-checks stock unless the provider already holds the money, a definite PayPal refusal frees the
 * item at once, a declined order is closed at Square (behind SQUARE_CANCEL_DECLINED), the late oversell warning covers PayPal orders,
 * and a read-only check names discount codes whose count of uses drifted. Square, PayPal and Resend are faked; each product is used
 * by one test only.
 */
process.env.PAYMENT_PROVIDER_TIMEOUT_SECONDS = '0.2';
process.env.PAYMENT_RECOVERY_INTERVAL_MINUTES = '0'; // the payment check is run by hand here
delete process.env.SQUARE_CANCEL_DECLINED;
const shop = await startShop();
afterAll(async () => {
  delete process.env.SQUARE_CANCEL_DECLINED;
  await shop.close();
});
const { http, pglite, owner } = shop;
const recovery = shop.app.get(PaymentRecoveryService);
const closer = shop.app.get(SquareOrderCloser);
const alertsDone = () => shop.app.get(OrderAlertsService).idle();

const BUYER = 'fan@example.com';
const unique = () => Math.random().toString(36).slice(2);
let n = 0;
/** A one-of-a-kind product stocked through Square (its count comes from Square's webhook). */
const oneOff = async () => {
  const id = `EDGE${++n}`;
  await seedProduct(pglite, {
    id,
    name: `One-off ${id}`,
    category: 'Figures',
    priceCents: 5000,
    stock: 1,
  });
  return `${id}_V`;
};
const provider = (name: 'square' | 'paypal') =>
  http
    .put('/admin/settings')
    .set('Authorization', owner.auth)
    .send({ payment_provider: name })
    .expect(200);
const cart = (variationId: string, discountCode?: string) => ({
  items: [{ variationId, quantity: 1 }],
  shippingMethod: 'standard',
  country: 'CA',
  province: 'AB',
  ...(discountCode ? { discountCode } : {}),
});
const intent = (variationId: string, options: { email?: string; code?: string } = {}) =>
  http
    .post('/checkout/intent')
    .send({
      quote: cart(variationId, options.code),
      email: options.email ?? BUYER,
      billing: address,
      shipping: address,
    })
    .expect(200);
const pay = (orderId: number, email = BUYER) =>
  http.post('/square/payments').send({ orderId, email, sourceId: 'cnon:card' });
const capture = (paypalOrderId: string) => http.post('/paypal/capture').send({ paypalOrderId });
const warnings = async (variationId: string) =>
  (await http.post('/cart/quote').send(cart(variationId)).expect(200)).body.warnings as {
    code: string;
  }[];
const order = async (id: number) =>
  (
    await pglite.query<any>(
      'select status, provider_payment_id, total_cents, square_order_id, provider_metadata from public.orders where id = $1',
      [id],
    )
  ).rows[0];
const events = async (id: number) =>
  (
    await pglite.query<{ event_type: string; data: any }>(
      'select event_type, data from public.order_events where order_id = $1 order by id',
      [id],
    )
  ).rows;
const types = async (id: number) => (await events(id)).map((e) => e.event_type);
const usesOf = async (code: string) =>
  Number(
    (await pglite.query<any>('select uses from public.discount_codes where code = $1', [code]))
      .rows[0].uses,
  );
const addCode = (code: string, maxUses: number | null) =>
  pglite.query(
    "insert into public.discount_codes (code, kind, value, max_uses) values ($1, 'amount', 500, $2)",
    [code, maxUses],
  );
/** The charge was asked for `minutes` ago (the payment check waits 5 minutes by default). */
const chargedAgo = (id: number, minutes: number) =>
  pglite.query(
    `update public.orders set provider_metadata = jsonb_set(provider_metadata, '{capture_started_at}',
       to_jsonb(now() - make_interval(mins => $2::int))) where id = $1`,
    [id, minutes],
  );
/** A signed Square inventory.count.updated delivery: what Square counts for a variation now. */
const squareCount = (variationId: string, quantity: string) => {
  const raw = JSON.stringify({
    event_id: `evt-${unique()}`,
    type: 'inventory.count.updated',
    created_at: new Date().toISOString(),
    data: {
      object: {
        inventory_counts: [{ catalog_object_id: variationId, state: 'IN_STOCK', quantity }],
      },
    },
  });
  const signature = createHmac('sha256', 'whsec')
    .update('https://api.spinhobby.com/webhooks/square' + raw)
    .digest('base64');
  return http
    .post('/webhooks/square')
    .set('Content-Type', 'application/json')
    .set('x-square-hmacsha256-signature', signature)
    .send(raw)
    .expect(200);
};
/** A signed Square payment.updated delivery: what became of a payment. */
const squareWebhook = (payment: unknown) => {
  const raw = JSON.stringify({
    event_id: `evt-${unique()}`,
    type: 'payment.updated',
    created_at: new Date().toISOString(),
    data: { type: 'payment', object: { payment } },
  });
  const signature = createHmac('sha256', 'whsec')
    .update('https://api.spinhobby.com/webhooks/square' + raw)
    .digest('base64');
  return http
    .post('/webhooks/square')
    .set('Content-Type', 'application/json')
    .set('x-square-hmacsha256-signature', signature)
    .send(raw)
    .expect(200);
};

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
  payment: { id: `SQ-PAY-${unique()}`, status: 'COMPLETED', receipt_url: 'https://sq/r' },
});
const unavailable = () => new Response('{}', { status: 503 });
/** Square refused the request itself (a final 4xx that is not a decline): no payment was made by it. */
const invalidRequest = () =>
  new Response(
    JSON.stringify({
      errors: [
        { category: 'INVALID_REQUEST_ERROR', code: 'INVALID_VALUE', detail: 'Invalid value.' },
      ],
    }),
    { status: 400, headers: { 'content-type': 'application/json' } },
  );

/**
 * Square, faked. `charge` answers each payment (POST /v2/payments), `list` the payments the payment check lists, `orderState` the
 * Square order as RetrieveOrder returns it, and `cancel` the UpdateOrder call. Every call is recorded with its method.
 */
const square = (
  options: {
    charge?: (init: RequestInit | undefined) => unknown;
    list?: () => unknown;
    orderState?: () => unknown;
    cancel?: () => unknown;
  } = {},
) => {
  const log: { method: string; url: string; body: any }[] = [];
  const mock = mockFetch({
    '/v2/orders': (init, url) => {
      const method = init?.method ?? 'GET';
      const body = typeof init?.body === 'string' ? JSON.parse(init.body) : undefined;
      log.push({ method, url, body });
      if (method === 'POST') return { order: { id: `SQ-ORDER-${unique()}`, version: 1 } };
      if (method === 'GET')
        return (
          options.orderState?.() ?? {
            order: { id: url.split('/').at(-1), version: 3, state: 'OPEN' },
          }
        );
      return options.cancel?.() ?? { order: { state: 'CANCELED', version: 4 } };
    },
    '/v2/payments': (init) =>
      init?.method === 'GET'
        ? (options.list?.() ?? { payments: [] })
        : (options.charge ?? completed)(init),
    'api.resend.com': () => ({ id: `e-${unique()}` }),
  });
  return {
    ...mock,
    charges: () => mock.calls.filter((c) => c.url.endsWith('/v2/payments')),
    lists: () => mock.calls.filter((c) => c.url.includes('/v2/payments?')),
    /** RetrieveOrder and UpdateOrder calls for one Square order. */
    orderCalls: (squareOrderId: string) =>
      log.filter((c) => c.url.endsWith(`/v2/orders/${squareOrderId}`)),
  };
};

/** PayPal, faked: `capture` answers the capture call, `lookup` the order lookup the payment check makes. */
const paypal = (options: { capture: () => unknown; lookup?: (id: string) => unknown }) =>
  mockFetch({
    '/v1/oauth2/token': () => ({ access_token: 'tok' }),
    '/capture': () => options.capture(),
    '/v2/checkout/orders': (init, url) =>
      init?.method === 'GET'
        ? (options.lookup?.(url.split('/').at(-1)!) ?? { status: 'APPROVED' })
        : { id: `PP-${unique()}` },
    'api.resend.com': () => ({ id: `e-${unique()}` }),
  });
const paypalCompleted = () => ({
  status: 'COMPLETED',
  purchase_units: [{ payments: { captures: [{ id: `CAP-${unique()}`, status: 'COMPLETED' }] } }],
  links: [],
});
const paypalRefusal = (issue: string) =>
  new Response(
    JSON.stringify({ name: 'UNPROCESSABLE_ENTITY', details: [{ issue, description: 'Refused.' }] }),
    { status: 422, headers: { 'content-type': 'application/json' } },
  );

beforeEach(async () => {
  delete process.env.SQUARE_CANCEL_DECLINED;
  await provider('square');
  // orders left waiting by an earlier test are settled, so the payment check only sees this test's
  await pglite.query(
    `update public.orders set status = 'cancelled', provider_metadata = provider_metadata || '{"payment_checked_at": "2026-01-01T00:00:00Z"}'
      where status = 'pending' or (status = 'cancelled' and provider_payment_id is null)`,
  );
});

describe('a retry after a charge that never reached Square', () => {
  /**
   * A checkout whose first charge Square refused as a request (a 400, not a decline), and which was not let go then: it is still
   * pending with the refusal noted, as an order from before such a refusal cancelled it.
   */
  const failedFirstCharge = async (item: string) => {
    const mock = square({ charge: invalidRequest });
    const release = vi
      .spyOn(shop.app.get(OrdersService), 'releaseFailedCapture')
      .mockResolvedValueOnce(false);
    try {
      const { orderId } = (await intent(item)).body;
      await pay(orderId).expect(502);
      const row = await order(orderId);
      expect(row.status).toBe('pending');
      expect(row.provider_metadata.capture_started_at).toBeTruthy();
      return orderId as number;
    } finally {
      release.mockRestore();
      mock.restore();
    }
  };

  it('refuses the retry as sold out, charging nothing, when the item sold in person and Square holds no payment', async () => {
    const item = await oneOff();
    const id = await failedFirstCharge(item);
    await squareCount(item, '0'); // sold at the booth meanwhile
    const mock = square();
    try {
      const res = await pay(id).expect(409);
      expect(res.body.code).toBe('ORDER_EXPIRED');
      expect(res.body.error).toContain('You have not been charged');
      expect(mock.lists()).toHaveLength(1); // Square was asked what it holds for the order
      expect(mock.charges()).toHaveLength(0); // and nothing was charged
    } finally {
      mock.restore();
    }
    expect((await order(id)).status).toBe('cancelled');
    const soldOut = (await events(id)).find((e) => e.event_type === 'sold_out');
    expect(soldOut?.data).toEqual({ variation_id: item, after_attempt: true });
  });

  it('charges the retry while the item is still there, without asking Square anything first', async () => {
    const item = await oneOff();
    const id = await failedFirstCharge(item);
    const mock = square();
    try {
      expect((await pay(id).expect(200)).body.status).toBe('paid');
      expect(mock.lists()).toHaveLength(0);
      expect(mock.charges().map((c) => c.body.idempotency_key)).toEqual([
        `spin-hobby-payment-${id}`,
      ]);
    } finally {
      mock.restore();
    }
  });

  it('keeps the hold and charges nothing when Square cannot say what it holds', async () => {
    const item = await oneOff();
    const id = await failedFirstCharge(item);
    await squareCount(item, '0');
    const mock = square({ list: () => new Response('{}', { status: 500 }) });
    try {
      const res = await pay(id).expect(504); // the same status as "couldn't confirm your payment in time"
      expect(res.body.code).toBe('PAYMENT_UNCONFIRMED');
      expect(res.body.error).toContain("Please don't pay again yet");
      // the wait can last until a person cancels the order, so no time is promised (orders/unsure-charge.ts)
      expect(res.body.error).toContain('it can take longer');
      expect(res.body.error).not.toContain('within a few minutes');
      expect(mock.charges()).toHaveLength(0);
    } finally {
      mock.restore();
    }
    expect((await order(id)).status).toBe('pending');
  });

  it('records that Square refused the failed attempt for certain, so its "no payment" can be trusted at once', async () => {
    const item = await oneOff();
    const id = await failedFirstCharge(item);
    const meta = (await order(id)).provider_metadata;
    expect(meta.capture_answered_for).toBe(meta.capture_started_at);
  });

  it('keeps the hold while a timed-out attempt is under a minute old (Square may not list it yet), then lets it go', async () => {
    const item = await oneOff();
    // Square never answers within the time limit
    const hang = square({
      charge: (init) =>
        new Promise((_, reject) =>
          init!.signal!.addEventListener('abort', () => reject(init!.signal!.reason as Error)),
        ),
    });
    let id: number;
    try {
      id = (await intent(item)).body.orderId;
      expect((await pay(id).expect(504)).body.code).toBe('PAYMENT_UNCONFIRMED');
    } finally {
      hang.restore();
    }
    expect((await order(id)).provider_metadata.capture_answered_for).toBeUndefined();
    await squareCount(item, '0');
    const mock = square();
    try {
      // Square lists nothing yet, but the attempt timed out moments ago: it may still be landing
      const early = await pay(id).expect(504);
      expect(early.body.code).toBe('PAYMENT_UNCONFIRMED');
      expect((await order(id)).status).toBe('pending');
      // a minute on, an empty list is certain: the order goes as sold out, still with nothing charged
      await chargedAgo(id, 2);
      const late = await pay(id).expect(409);
      expect(late.body.code).toBe('ORDER_EXPIRED');
      expect(mock.lists()).toHaveLength(2);
      expect(mock.charges()).toHaveLength(0);
    } finally {
      mock.restore();
    }
    expect((await order(id)).status).toBe('cancelled');
  });

  it('answers a retry that lost a race from where the order is now', async () => {
    const orders = shop.app.get(OrdersService);
    const item = await oneOff();
    const id = await failedFirstCharge(item);
    await squareCount(item, '0');
    const row = async () =>
      (await pglite.query<any>('select * from public.orders where id = $1', [id])).rows[0];
    // a newer attempt to charge it started while Square was being asked: still checking, the order is not touched
    await expect(
      orders.assertCapturable(await row(), async () => {
        await chargedAgo(id, 1);
        return 'none';
      }),
    ).rejects.toMatchObject({ status: 504, code: 'PAYMENT_UNCONFIRMED' });
    expect((await order(id)).status).toBe('pending');
    // the other request cancelled it meanwhile: sold out, with nothing charged
    await expect(
      orders.assertCapturable(await row(), async () => {
        await pglite.query("update public.orders set status = 'cancelled' where id = $1", [id]);
        return 'none';
      }),
    ).rejects.toMatchObject({ status: 409, code: 'ORDER_EXPIRED' });
  });

  it('cancels a test-payment retry whose item sold in person: no money ever moved', async () => {
    const saved = { ...process.env };
    process.env.SQUARE_ACCESS_TOKEN = '';
    process.env.DEV_TEST_PAYMENTS = 'true';
    try {
      const item = await oneOff();
      const { orderId, provider: kind } = (await intent(item)).body;
      expect(kind).toBe('test');
      // as if a first test payment had started and the server stopped before recording it
      await pglite.query(
        `update public.orders set provider_metadata = provider_metadata || jsonb_build_object('capture_started_at', now()) where id = $1`,
        [orderId],
      );
      await squareCount(item, '0');
      const res = await http
        .post('/checkout/test-payment')
        .send({ orderId, email: BUYER })
        .expect(409);
      expect(res.body.code).toBe('ORDER_EXPIRED');
      expect((await order(orderId)).status).toBe('cancelled');
    } finally {
      Object.assign(process.env, saved);
      if (!('DEV_TEST_PAYMENTS' in saved)) delete process.env.DEV_TEST_PAYMENTS;
    }
  });
});

describe("which of Square's error answers prove that no payment was made", () => {
  /** Square answers the charge with an error of this HTTP status (its category as Square gives it for that status). */
  const answer =
    (status: number, code = 'BAD_REQUEST', category = 'INVALID_REQUEST_ERROR') =>
    () =>
      new Response(JSON.stringify({ errors: [{ category, code, detail: 'Refused.' }] }), {
        status,
        headers: { 'content-type': 'application/json' },
      });
  /** A checkout whose first charge Square answered with `charge`, then the item sold at the booth: the buyer presses Pay again. */
  const retryAfter = async (charge: () => Response, answered = 502) => {
    const item = await oneOff();
    const first = square({ charge });
    let id: number;
    try {
      id = (await intent(item)).body.orderId;
      await pay(id).expect(answered);
    } finally {
      first.restore();
    }
    await squareCount(item, '0');
    const mock = square(); // Square lists no payment for the order (yet)
    try {
      return { id, res: await pay(id), charges: mock.charges().length };
    } finally {
      mock.restore();
    }
  };

  const unsure: [string, () => Response][] = [
    ['a 408 (a request that ran out of time)', answer(408, 'REQUEST_TIMEOUT')],
    ['a 425 (try again later)', answer(425)],
    ['a 409 (a request with the same key still running)', answer(409, 'CONFLICT')],
    ['a 429 (too many requests)', answer(429, 'RATE_LIMITED', 'RATE_LIMIT_ERROR')],
    ['a 502 from a gateway', answer(502, 'BAD_GATEWAY', 'API_ERROR')],
    ['a 504 from a gateway', answer(504, 'GATEWAY_TIMEOUT', 'API_ERROR')],
    ['a 503 with an empty body (Square unavailable)', unavailable],
    ['a 400 saying the key was used for another request', answer(400, 'IDEMPOTENCY_KEY_REUSED')],
  ];
  for (const [what, charge] of unsure)
    it(`after ${what}, a retry inside the wait keeps the hold and says the payment is still being checked`, async () => {
      const { id, res, charges } = await retryAfter(charge);
      expect(res.status).toBe(504);
      expect(res.body.code).toBe('PAYMENT_UNCONFIRMED');
      expect(res.body.error).toContain("Please don't pay again yet"); // the buyer is told it is still being checked
      expect(charges).toBe(0);
      const row = await order(id);
      expect(row.status).toBe('pending');
      expect(row.provider_metadata.capture_answered_for).toBeUndefined();
    });

  it('after a final 400 (Square refused the request itself), the order is let go and can never be charged again', async () => {
    const { id, res, charges } = await retryAfter(answer(400, 'INVALID_VALUE'), 402);
    expect(res.status).toBe(409);
    expect(res.body.code).toBe('ORDER_EXPIRED');
    expect(charges).toBe(0);
    expect((await order(id)).status).toBe('cancelled');
  });
});

describe('a charge Square refused for certain, though not as a declined card', () => {
  it('frees the item and gives the code use back at once, says nothing was charged, and the buyer can pay again', async () => {
    await addCode('ONCE-SQ-REFUSED', 1);
    const item = await oneOff();
    let answer: () => unknown = invalidRequest;
    const mock = square({ charge: () => answer() });
    try {
      const first = (await intent(item, { code: 'ONCE-SQ-REFUSED' })).body;
      const refused = await pay(first.orderId).expect(402);
      expect(refused.body).toMatchObject({ success: false, code: 'PAYMENT_DECLINED' });
      expect(refused.body.error).toContain('The payment could not be taken');
      expect(refused.body.error).toContain('You have not been charged');
      expect(refused.body.error).not.toContain('Invalid value'); // Square's own words are not for the shopper
      expect((await order(first.orderId)).status).toBe('cancelled');
      expect((await events(first.orderId)).at(-1)).toMatchObject({
        event_type: 'payment_failed',
        data: { square_code: 'INVALID_VALUE' },
      });
      expect(await usesOf('ONCE-SQ-REFUSED')).toBe(0);
      expect(await warnings(item)).toEqual([]);

      // pressing Pay again is a new checkout with a key of its own, and it goes through
      answer = completed;
      const again = (await intent(item, { code: 'ONCE-SQ-REFUSED' })).body;
      expect(again.orderId).not.toBe(first.orderId);
      expect((await pay(again.orderId).expect(200)).body.status).toBe('paid');
      expect(await usesOf('ONCE-SQ-REFUSED')).toBe(1);
      expect(mock.charges().map((c) => c.body.idempotency_key)).toEqual([
        `spin-hobby-payment-${first.orderId}`,
        `spin-hobby-payment-${again.orderId}`,
      ]);
    } finally {
      mock.restore();
    }
  });

  it('leaves the order to the payment check when one of the errors is not known to be final, after a retry too', async () => {
    let answer: () => unknown = () =>
      new Response(
        JSON.stringify({
          errors: [
            { category: 'INVALID_REQUEST_ERROR', code: 'INVALID_VALUE', detail: 'Refused.' },
            { category: 'API_ERROR', code: 'INTERNAL_SERVER_ERROR', detail: 'Refused.' },
          ],
        }),
        { status: 400, headers: { 'content-type': 'application/json' } },
      );
    const mock = square({ charge: () => answer() });
    try {
      const id = (await intent(await oneOff())).body.orderId;
      expect((await pay(id).expect(502)).body.code).toBeUndefined();
      expect((await order(id)).status).toBe('pending');
      expect(await types(id)).toEqual(['created']);

      // a final refusal of the next attempt says nothing of the first one
      answer = invalidRequest;
      expect((await pay(id).expect(502)).body.code).toBeUndefined();
      expect((await order(id)).status).toBe('pending');
      expect(await types(id)).toEqual(['created']);
    } finally {
      mock.restore();
    }
  });

  it('keeps the hold when another attempt for the same order started meanwhile (a double press)', async () => {
    const item = await oneOff();
    let id = 0;
    const mock = square({
      charge: async () => {
        await shop.app.get(OrdersService).beginCapture(id);
        return invalidRequest();
      },
    });
    try {
      id = (await intent(item)).body.orderId;
      expect((await pay(id).expect(502)).body.code).toBeUndefined();
      const row = await order(id);
      expect(row.status).toBe('pending');
      expect(row.provider_metadata.capture_answered_for).toBeUndefined();
      expect(await types(id)).toEqual(['created']);
      expect(await warnings(item)).toEqual([expect.objectContaining({ code: 'OUT_OF_STOCK' })]);
    } finally {
      mock.restore();
    }
  });

  it('still records a completed payment Square tells of after the order was let go, as paid after a cancel', async () => {
    let payment: Record<string, unknown> = {};
    // the shop asks Square for the payment itself before it records what a webhook says
    const mock = square({ charge: invalidRequest, list: () => ({ payment }) });
    try {
      const id = (await intent(await oneOff())).body.orderId;
      await pay(id).expect(402);
      const released = await order(id);
      expect(released.status).toBe('cancelled');

      payment = {
        id: `SQ-PAY-${unique()}`,
        status: 'COMPLETED',
        order_id: released.square_order_id,
        amount_money: { amount: Number(released.total_cents), currency: 'CAD' },
        receipt_url: 'https://sq/r',
      };
      await squareWebhook(payment);
      await alertsDone();
      expect(await order(id)).toMatchObject({ status: 'paid', provider_payment_id: payment.id });
      const late = (await events(id)).filter((e) => e.event_type === 'paid_after_cancel');
      expect(late).toHaveLength(1);
      expect(late[0].data).toMatchObject({
        payment_id: payment.id,
        via: 'square_webhook',
        cancel_event: 'payment_failed',
      });
    } finally {
      mock.restore();
    }
  });
});

describe('a refused PayPal payment', () => {
  it('frees the item and gives the code use back at once, and the buyer can pay again', async () => {
    await provider('paypal');
    await addCode('ONCE-PP-EDGE', 1);
    const item = await oneOff();
    let answer: () => unknown = () => paypalRefusal('INSTRUMENT_DECLINED');
    const mock = paypal({ capture: () => answer() });
    try {
      const first = (await intent(item, { code: 'ONCE-PP-EDGE' })).body;
      const refused = await capture(first.paypalOrderId).expect(402);
      expect(refused.body).toMatchObject({ code: 'PAYMENT_DECLINED' });
      expect(refused.body.error).toContain('You have not been charged');
      expect((await order(first.orderId)).status).toBe('cancelled');
      expect((await events(first.orderId)).at(-1)).toMatchObject({
        event_type: 'payment_failed',
        data: { paypal_issue: 'INSTRUMENT_DECLINED' },
      });
      expect(await usesOf('ONCE-PP-EDGE')).toBe(0);
      expect(await warnings(item)).toEqual([]);

      // pressing the PayPal button again is a new checkout, with the same single-use code, and it goes through
      answer = paypalCompleted;
      const again = (await intent(item, { code: 'ONCE-PP-EDGE' })).body;
      expect((await capture(again.paypalOrderId).expect(200)).body.status).toBe('paid');
      expect(await usesOf('ONCE-PP-EDGE')).toBe(1);
    } finally {
      mock.restore();
    }
  });

  it('lets a second buyer buy the item at once after a capture PayPal declined', async () => {
    await provider('paypal');
    const item = await oneOff();
    let answer: () => unknown = () => ({
      status: 'COMPLETED',
      purchase_units: [{ payments: { captures: [{ id: 'CAP-D', status: 'DECLINED' }] } }],
    });
    const mock = paypal({ capture: () => answer() });
    try {
      const first = (await intent(item)).body;
      await capture(first.paypalOrderId).expect(402);
      expect((await order(first.orderId)).status).toBe('cancelled');
      expect((await events(first.orderId)).at(-1)?.data).toEqual({
        paypal_status: 'capture_declined',
      });
      answer = paypalCompleted;
      const second = (await intent(item, { email: 'second@example.com' })).body;
      expect((await capture(second.paypalOrderId).expect(200)).body.status).toBe('paid');
    } finally {
      mock.restore();
    }
  });

  it('keeps the hold on an unknown outcome (a network error), and the payment check settles it', async () => {
    await provider('paypal');
    await addCode('ONCE-PP-UNKN', 1);
    const item = await oneOff();
    let total = 0;
    const mock = paypal({
      capture: () => {
        throw new TypeError('fetch failed');
      },
      lookup: (id) => ({
        id,
        status: 'COMPLETED',
        purchase_units: [
          {
            payments: {
              captures: [
                {
                  id: `CAP-${id}`,
                  status: 'COMPLETED',
                  amount: { value: (total / 100).toFixed(2), currency_code: 'CAD' },
                },
              ],
            },
          },
        ],
      }),
    });
    try {
      const first = (await intent(item, { code: 'ONCE-PP-UNKN' })).body;
      await capture(first.paypalOrderId).expect(500);
      const row = await order(first.orderId);
      expect(row.status).toBe('pending');
      expect(row.provider_metadata.capture_started_at).toBeTruthy();
      expect(await usesOf('ONCE-PP-UNKN')).toBe(1); // money may have moved: never released blindly
      expect(await warnings(item)).toEqual([expect.objectContaining({ code: 'OUT_OF_STOCK' })]);

      total = Number(row.total_cents);
      await chargedAgo(first.orderId, 6);
      expect((await recovery.run()).recovered).toBe(1);
      expect((await order(first.orderId)).status).toBe('paid');
      expect(await usesOf('ONCE-PP-UNKN')).toBe(1);
    } finally {
      mock.restore();
    }
  });

  it('never reads ORDER_ALREADY_CAPTURED as a refusal', async () => {
    await provider('paypal');
    const item = await oneOff();
    const mock = paypal({ capture: () => paypalRefusal('ORDER_ALREADY_CAPTURED') });
    try {
      const first = (await intent(item)).body;
      await capture(first.paypalOrderId).expect(502);
      expect((await order(first.orderId)).status).toBe('pending');
    } finally {
      mock.restore();
    }
  });
});

describe('closing a declined order at Square (SQUARE_CANCEL_DECLINED)', () => {
  it('sends exactly one cancel, with the Square order’s current version, after a declined card', async () => {
    process.env.SQUARE_CANCEL_DECLINED = 'true';
    const item = await oneOff();
    const mock = square({ charge: declined });
    try {
      const { orderId } = (await intent(item)).body;
      expect((await pay(orderId).expect(402)).body.code).toBe('PAYMENT_DECLINED');
      await closer.idle();
      const squareOrderId = (await order(orderId)).square_order_id as string;
      const calls = mock.orderCalls(squareOrderId);
      expect(calls.map((c) => c.method)).toEqual(['GET', 'PUT']);
      expect(calls[1].body).toEqual({
        order: { location_id: 'LOC1', version: 3, state: 'CANCELED' },
        idempotency_key: `spin-hobby-cancel-order-${orderId}`,
      });
      expect(await types(orderId)).toEqual(['created', 'payment_failed', 'square_order_cancelled']);

      // nothing later sends a second one: the payment check does not look at a declined order, and a second close is refused
      await chargedAgo(orderId, 6);
      expect((await recovery.run()).checked).toBe(0);
      expect(await closer.closeDeclined(orderId)).toBe(false);
      expect(mock.orderCalls(squareOrderId)).toHaveLength(2);
    } finally {
      mock.restore();
    }
  });

  it('cancels the Square order of a charge the payment check lets go because Square holds only a failed payment', async () => {
    process.env.SQUARE_CANCEL_DECLINED = 'true';
    const item = await oneOff();
    let squareOrderId = '';
    const mock = square({
      charge: unavailable,
      list: () => ({
        payments: [{ id: 'P-F', status: 'FAILED', order_id: squareOrderId }],
      }),
    });
    try {
      const { orderId } = (await intent(item)).body;
      await pay(orderId).expect(502);
      squareOrderId = (await order(orderId)).square_order_id;
      // the hold runs out first, which leaves the order alone while its charge is unsure (orders/unsure-charge.ts); then the payment
      // check asks Square
      await pglite.query(
        "update public.orders set created_at = now() - interval '31 minutes' where id = $1",
        [orderId],
      );
      await chargedAgo(orderId, 6);
      await shop.app.get(OrdersService).expireStale();
      expect((await order(orderId)).status).toBe('pending');
      expect((await recovery.run()).released).toBe(1);
      expect(mock.orderCalls(squareOrderId).map((c) => c.method)).toEqual(['GET', 'PUT']);
      expect((await recovery.run()).checked).toBe(0);
      expect(mock.orderCalls(squareOrderId)).toHaveLength(2);
    } finally {
      mock.restore();
    }
  });

  it('sends no cancel with the switch off', async () => {
    const item = await oneOff();
    const mock = square({ charge: declined });
    try {
      const { orderId } = (await intent(item)).body;
      await pay(orderId).expect(402);
      await closer.idle();
      expect(mock.orderCalls((await order(orderId)).square_order_id)).toEqual([]);
      expect(await types(orderId)).toEqual(['created', 'payment_failed']);
    } finally {
      mock.restore();
    }
  });

  it('changes nothing for the buyer or the stock when the cancel fails', async () => {
    process.env.SQUARE_CANCEL_DECLINED = 'true';
    const item = await oneOff();
    const mock = square({
      charge: declined,
      cancel: () =>
        new Response(
          JSON.stringify({
            errors: [{ category: 'INVALID_REQUEST_ERROR', code: 'VERSION_MISMATCH' }],
          }),
          {
            status: 400,
          },
        ),
    });
    try {
      const { orderId } = (await intent(item)).body;
      const res = await pay(orderId).expect(402);
      expect(res.body.code).toBe('PAYMENT_DECLINED');
      await closer.idle();
      expect(mock.orderCalls((await order(orderId)).square_order_id).map((c) => c.method)).toEqual([
        'GET',
        'PUT',
      ]);
      expect((await order(orderId)).status).toBe('cancelled');
      expect(await types(orderId)).toEqual(['created', 'payment_failed']);
      expect(await warnings(item)).toEqual([]);
      // and the buyer pays again with another card
      const again = (await intent(item)).body;
      mock.restore();
      const ok = square();
      try {
        expect((await pay(again.orderId).expect(200)).body.status).toBe('paid');
      } finally {
        ok.restore();
      }
    } finally {
      mock.restore();
    }
  });

  it('leaves a Square order that is no longer open alone', async () => {
    process.env.SQUARE_CANCEL_DECLINED = 'true';
    const item = await oneOff();
    const mock = square({
      charge: declined,
      orderState: () => ({ order: { version: 5, state: 'COMPLETED' } }),
    });
    try {
      const { orderId } = (await intent(item)).body;
      await pay(orderId).expect(402);
      await closer.idle();
      expect(mock.orderCalls((await order(orderId)).square_order_id).map((c) => c.method)).toEqual([
        'GET',
      ]);
    } finally {
      mock.restore();
    }
  });
});

describe('the late oversell warning for an order paid through PayPal', () => {
  it('flags the order and warns the shop when the unit sells in person after the buyer paid', async () => {
    await provider('paypal');
    const item = await oneOff();
    const mock = paypal({ capture: paypalCompleted });
    try {
      const { orderId, paypalOrderId } = (await intent(item)).body;
      expect((await capture(paypalOrderId).expect(200)).body.status).toBe('paid');
      await alertsDone();
      expect(await types(orderId)).not.toContain('check_stock');

      // Square never hears of a PayPal sale: a count of 1 is that very unit, nothing is wrong
      await squareCount(item, '1');
      await alertsDone();
      expect(await types(orderId)).not.toContain('check_stock');

      // then the unit sells at the booth: Square counts 0, though the website sold it too
      await squareCount(item, '0');
      await alertsDone();
      const check = (await events(orderId)).filter((e) => e.event_type === 'check_stock');
      expect(check).toHaveLength(1);
      expect(check[0].data).toEqual({
        items: [
          {
            variation_id: item,
            name: `One-off ${item.replace(/_V$/, '')}`,
            quantity: 1,
            square_count: 0,
            sold_outside_square: 1,
            source: 'square_webhook',
          },
        ],
      });
      const alerts = mock.calls
        .filter((c) => c.url.includes('api.resend.com') && c.body.to[0] !== BUYER)
        .map((c) => ({ subject: c.body.subject as string, html: c.body.html as string }));
      const late = alerts.find((a) => a.subject.startsWith(`Check stock: order #${orderId}`));
      expect(late?.html).toContain('Check stock before packing.');
      expect(late?.html).toContain(
        'bought 1, and Square now counts 0, not counting 1 sold on the website through PayPal',
      );
      // staff may already have lowered Square's count by hand for the PayPal sale: the email says what that would mean
      expect(late?.html).toContain('this is a false alarm');

      // the same count again flags nobody new
      await squareCount(item, '0');
      await alertsDone();
      expect((await events(orderId)).filter((e) => e.event_type === 'check_stock')).toHaveLength(1);
    } finally {
      mock.restore();
    }
  });
});

describe('the discount code count check', () => {
  /** GET /health, with Supabase's own checks answered. */
  const health = async () => {
    const saved = {
      DATABASE_URL: process.env.DATABASE_URL,
      SUPABASE_PUBLISHABLE_KEY: process.env.SUPABASE_PUBLISHABLE_KEY,
    };
    process.env.DATABASE_URL = 'postgresql://unused-in-tests';
    process.env.SUPABASE_PUBLISHABLE_KEY = 'sb_publishable_test';
    const supabase = mockFetch({
      '/auth/v1/settings': () => ({ external: { email: true } }),
      '/storage/v1/bucket/product-images': () => ({}),
    });
    try {
      return (await http.get('/health')).body;
    } finally {
      supabase.restore();
      for (const [key, value] of Object.entries(saved))
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
    }
  };

  it('names a code whose stored uses differ from the orders holding it, and changes nothing', async () => {
    const check = shop.app.get(CodeUsesCheckService);
    expect(await check.differing()).toEqual([]);
    expect((await health()).checks.discountCodes).toEqual({ ok: true, differing: 0 });

    await addCode('DRIFT-EDGE', 5);
    const item = await oneOff();
    const mock = square();
    try {
      const { orderId } = (await intent(item, { code: 'DRIFT-EDGE' })).body;
      await pay(orderId).expect(200);
    } finally {
      mock.restore();
    }
    expect(await usesOf('DRIFT-EDGE')).toBe(1);
    expect(await check.differing()).toEqual([]);

    // the old code counted the use again when it recorded the payment (a rollback across the change)
    await pglite.query("update public.discount_codes set uses = 2 where code = 'DRIFT-EDGE'");
    const drift = await check.logDrift();
    expect(drift).toEqual([{ id: expect.any(String), code: 'DRIFT-EDGE', stored: 2, held: 1 }]);
    expect(driftLine(drift)).toContain(
      `code ${drift[0].id} (DR…, 10 characters) counts 2, orders hold 1`,
    );
    expect(driftLine(drift)).not.toContain('DRIFT-EDGE');
    const report = (await health()).checks.discountCodes;
    expect(report).toMatchObject({ ok: false, differing: 1 });
    expect(report.warning).toContain(
      '1 discount code counts a different number of uses than the orders that hold it.',
    );
    expect(JSON.stringify(report)).not.toContain('DRIFT-EDGE'); // /health is public
    expect(await usesOf('DRIFT-EDGE')).toBe(2); // read only
  });
});
