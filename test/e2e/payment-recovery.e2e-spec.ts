import { createHmac } from 'node:crypto';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { OrderAlertsService } from '../../src/modules/orders/order-alerts.service.js';
import { OrdersService } from '../../src/modules/orders/orders.service.js';
import { PaymentRecoveryService } from '../../src/modules/payments/payment-recovery.service.js';
import { mockFetch, seedProduct } from '../support/harness.js';
import { address, startShop } from '../support/shop.js';
import { squarePayments } from '../support/square-payments.js';

/*
 * No lost payments: every call to Square and PayPal has a time limit, and a charge whose answer was lost (a timeout, a restart, the
 * browser closing) is finished by asking the provider: paid through the normal paid path once, or let go when nothing was taken.
 * Square, PayPal and Resend are faked.
 */
process.env.PAYMENT_PROVIDER_TIMEOUT_SECONDS = '0.2';
process.env.PAYMENT_RECOVERY_INTERVAL_MINUTES = '0'; // the job is run by hand here
const shop = await startShop();
afterAll(shop.close);
const { http, pglite, owner } = shop;
const recovery = shop.app.get(PaymentRecoveryService);
const alertsDone = () => shop.app.get(OrderAlertsService).idle();

const BUYER = 'fan@example.com';
const unique = () => Math.random().toString(36).slice(2);
let n = 0;
/** A one-of-a-kind product entered by hand, so a recorded sale lowers its stock snapshot here. */
const oneOff = async () => {
  const id = `RCV${++n}`;
  await seedProduct(pglite, {
    id,
    name: `One-off ${id}`,
    category: 'Figures',
    priceCents: 5000,
    stock: 1,
  });
  await pglite.query(
    "update public.catalog_products set source = 'manual' where square_item_id = $1",
    [id],
  );
  return `${id}_V`;
};
const provider = (name: 'square' | 'paypal') =>
  http
    .put('/admin/settings')
    .set('Authorization', owner.auth)
    .send({ payment_provider: name })
    .expect(200);

/** A provider that never answers: the request ends only when its time limit aborts it. */
const hang = (init: RequestInit | undefined) =>
  new Promise((_, reject) =>
    init!.signal!.addEventListener('abort', () => reject(init!.signal!.reason as Error)),
  );
const later = <T>(value: T, ms = 30) => new Promise<T>((r) => setTimeout(() => r(value), ms));

const atSquare = squarePayments();
/** Square and Resend: `charge` answers the payment call, `list` the payments listed for the recovery check. */
const square = (options: {
  charge?: (init: RequestInit | undefined) => unknown;
  list?: (init: RequestInit | undefined, url: string) => unknown;
}) =>
  mockFetch({
    '/v2/orders': () => ({ order: { id: `SQ-${unique()}` } }),
    '/v2/payments/': atSquare.lookup,
    '/v2/payments': (init, url) =>
      init?.method === 'GET'
        ? (options.list?.(init, url) ?? { payments: [] })
        : (options.charge ?? hang)(init),
    'api.resend.com': () => ({ id: `e-${unique()}` }),
  });
const emails = (m: ReturnType<typeof mockFetch>) =>
  m.calls.filter((c) => c.url.includes('api.resend.com')).map((c) => c.body.to[0] as string);
const listed = (m: ReturnType<typeof mockFetch>) =>
  m.calls.filter((c) => c.url.includes('/v2/payments?'));

const cart = (variationId: string) => ({
  items: [{ variationId, quantity: 1 }],
  shippingMethod: 'standard',
  country: 'CA',
  province: 'AB',
});
const intent = (variationId: string) =>
  http
    .post('/checkout/intent')
    .send({ quote: cart(variationId), email: BUYER, billing: address, shipping: address })
    .expect(200);
const pay = (orderId: number) =>
  http.post('/square/payments').send({ orderId, email: BUYER, sourceId: 'cnon:card' });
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
const stockOf = async (variationId: string) =>
  (
    await pglite.query<{ quantity: number }>(
      'select quantity from public.inventory_snapshots where square_variation_id = $1',
      [variationId],
    )
  ).rows[0].quantity;
/** The charge was asked for `minutes` ago (the recovery check waits PAYMENT_RECOVERY_AFTER_MINUTES, 5 by default). */
const chargedAgo = (id: number, minutes: number) =>
  pglite.query(
    `update public.orders set provider_metadata = jsonb_set(provider_metadata, '{capture_started_at}',
       to_jsonb(now() - make_interval(mins => $2::int))) where id = $1`,
    [id, minutes],
  );
/** A Square payment for an order, as Square lists it or sends it in a webhook. */
const squarePayment = async (orderId: number, status = 'COMPLETED', id = `PAY-${unique()}`) => {
  const row = await order(orderId);
  return atSquare.hold({
    id,
    status,
    order_id: row.square_order_id,
    amount_money: { amount: Number(row.total_cents), currency: 'CAD' },
    receipt_url: 'https://sq/receipt',
  });
};

/** A Square checkout whose charge got no answer: the buyer was told the outcome is unknown, and the order waits. */
const lostSquareCharge = async (variationId: string) => {
  const mock = square({});
  try {
    const { orderId } = (await intent(variationId)).body;
    const res = await pay(orderId).expect(504);
    expect(res.body.code).toBe('PAYMENT_UNCONFIRMED');
    // the wait can last until a person cancels the order, so no time is promised (orders/unsure-charge.ts)
    expect(res.body.error).toContain('it can take longer');
    expect(res.body.error).not.toContain('within a few minutes');
    return orderId as number;
  } finally {
    mock.restore();
  }
};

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

beforeAll(() => provider('square'));
beforeEach(async () => {
  // each test starts with no other charge waiting, so the job's summary is this test's alone
  await pglite.query(
    `update public.orders set provider_metadata = provider_metadata || '{"payment_checked_at": "2026-01-01T00:00:00Z"}'
      where status = 'cancelled' and provider_payment_id is null`,
  );
  await pglite.query(
    "update public.orders set status = 'cancelled', provider_metadata = provider_metadata || '{\"payment_checked_at\": \"2026-01-01T00:00:00Z\"}' where status = 'pending'",
  );
});

/**
 * An order the hold cancelled while its charge was unsure, as the hold did before the unsure-charge rule (orders/unsure-charge.ts):
 * such orders can still be in the payment check's week when this change ships. The hold itself now leaves the order alone.
 */
const cancelledByOldHold = async (orderId: number) => {
  expect(await shop.app.get(OrdersService).expireStale()).toBe(0);
  expect((await order(orderId)).status).toBe('pending');
  await pglite.query("update public.orders set status = 'cancelled' where id = $1", [orderId]);
  await pglite.query(
    "insert into public.order_events (order_id, event_type, data) values ($1, 'expired', '{}')",
    [orderId],
  );
};

describe('a time limit on every payment call', () => {
  it('keeps the order and its hold when Square does not answer the charge in time, and says so plainly', async () => {
    const item = await oneOff();
    const orderId = await lostSquareCharge(item);
    const row = await order(orderId);
    expect(row.status).toBe('pending');
    expect(row.provider_metadata.capture_started_at).toBeTruthy();
    expect(await warnings(item)).toEqual([expect.objectContaining({ code: 'OUT_OF_STOCK' })]);
    expect((await events(orderId)).map((e) => e.event_type)).toEqual(['created']);
  });

  it('answers in plain words, without a declined message', async () => {
    const mock = square({});
    try {
      const { orderId } = (await intent(await oneOff())).body;
      const res = await pay(orderId).expect(504);
      expect(res.body.error).toContain("We couldn't confirm your payment in time");
      expect(res.body.error).not.toContain('declined');
    } finally {
      mock.restore();
    }
  });

  it('keeps a PayPal order and its hold when the capture is not answered in time', async () => {
    await provider('paypal');
    const item = await oneOff();
    const mock = mockFetch({
      '/v1/oauth2/token': () => ({ access_token: 'tok' }),
      '/capture': (init) => hang(init),
      '/v2/checkout/orders': () => ({ id: `PP-${unique()}` }),
    });
    try {
      const { orderId, paypalOrderId } = (await intent(item)).body;
      const res = await http.post('/paypal/capture').send({ paypalOrderId }).expect(504);
      expect(res.body.code).toBe('PAYMENT_UNCONFIRMED');
      expect((await order(orderId)).status).toBe('pending');
      expect(await warnings(item)).toEqual([expect.objectContaining({ code: 'OUT_OF_STOCK' })]);
    } finally {
      mock.restore();
      await provider('square');
    }
  });
});

describe('the payment check', () => {
  it('records a payment Square took whose answer was lost: paid once, stock taken, one receipt, and a second run changes nothing', async () => {
    const item = await oneOff();
    const orderId = await lostSquareCharge(item);
    // too soon: the charge's own request may still be finishing, so nothing is asked
    const early = square({});
    try {
      expect(await recovery.run()).toEqual({ checked: 0, recovered: 0, released: 0, unknown: 0 });
      expect(listed(early)).toHaveLength(0);
    } finally {
      early.restore();
    }

    await chargedAgo(orderId, 6);
    const payment = await squarePayment(orderId);
    const other = { ...(await squarePayment(orderId)), order_id: 'SQ-SOMEONE-ELSE' };
    const mock = square({ list: () => ({ payments: [other, payment] }) });
    try {
      expect(await recovery.run()).toEqual({ checked: 1, recovered: 1, released: 0, unknown: 0 });
      await alertsDone();
      const row = await order(orderId);
      expect(row.status).toBe('paid');
      expect(row.provider_payment_id).toBe(payment.id);
      expect(await stockOf(item)).toBe(0);
      // asked by the Square order the charge was made for, in a window around the charge, at our location
      const url = new URL(listed(mock)[0].url);
      expect(url.searchParams.get('location_id')).toBe('LOC1');
      expect(Date.parse(url.searchParams.get('begin_time')!)).toBeLessThan(Date.now() - 6 * 60_000);
      // the buyer's receipt and the shop's new-order email, once each
      expect(emails(mock).filter((to) => to === BUYER)).toHaveLength(1);
      expect(emails(mock).filter((to) => to !== BUYER)).toHaveLength(1);
      const history = await events(orderId);
      expect(history.map((e) => e.event_type)).toEqual([
        'created',
        'paid',
        'confirmation_emailed',
        'payment_recovered',
      ]);
      expect(history[1].data).toMatchObject({
        payment_id: payment.id,
        recovered_by: 'payment_check',
      });
      expect(history[3].data).toEqual({ via: 'payment_check', payment_id: payment.id });

      // a second run (another process, or after a restart) changes nothing and asks nothing
      const asked = mock.calls.length;
      expect(await recovery.run()).toEqual({ checked: 0, recovered: 0, released: 0, unknown: 0 });
      await alertsDone();
      expect(mock.calls.length).toBe(asked);
      expect(await stockOf(item)).toBe(0);
      expect((await events(orderId)).filter((e) => e.event_type === 'paid')).toHaveLength(1);
    } finally {
      mock.restore();
    }
  });

  it('lets the order go when Square holds no payment for it: its item returns to sale', async () => {
    const item = await oneOff();
    const orderId = await lostSquareCharge(item);
    await chargedAgo(orderId, 6);
    // only a failed attempt for this order, and someone else's payment
    const failed = await squarePayment(orderId, 'FAILED');
    const other = { ...(await squarePayment(orderId)), order_id: 'SQ-SOMEONE-ELSE' };
    const mock = square({ list: () => ({ payments: [failed, other] }) });
    try {
      expect(await recovery.run()).toEqual({ checked: 1, recovered: 0, released: 1, unknown: 0 });
      const row = await order(orderId);
      expect(row.status).toBe('cancelled');
      expect(row.provider_payment_id).toBeNull();
      expect(await warnings(item)).toEqual([]);
      expect(await stockOf(item)).toBe(1);
      expect(emails(mock)).toEqual([]);
      const history = await events(orderId);
      expect(history.map((e) => e.event_type)).toEqual(['created', 'payment_failed']);
      expect(history[1].data).toEqual({ reason: 'no_payment_at_provider', by: 'payment_check' });
      // and it is not asked about again
      const asked = listed(mock).length;
      expect((await recovery.run()).checked).toBe(0);
      expect(listed(mock)).toHaveLength(asked);
    } finally {
      mock.restore();
    }
  });

  it('follows Square’s pages to find the payment', async () => {
    const orderId = await lostSquareCharge(await oneOff());
    await chargedAgo(orderId, 6);
    const payment = await squarePayment(orderId);
    let page = 0;
    const mock = square({
      list: () =>
        ++page === 1
          ? { payments: [{ id: 'X', order_id: 'SQ-OTHER', status: 'COMPLETED' }], cursor: 'next' }
          : { payments: [payment] },
    });
    try {
      expect((await recovery.run()).recovered).toBe(1);
      expect(new URL(listed(mock)[1].url).searchParams.get('cursor')).toBe('next');
      expect((await order(orderId)).status).toBe('paid');
    } finally {
      mock.restore();
    }
  });

  it('leaves the order and its hold while Square still has the payment in progress, or cannot be asked', async () => {
    const item = await oneOff();
    const orderId = await lostSquareCharge(item);
    await chargedAgo(orderId, 6);
    const pending = await squarePayment(orderId, 'APPROVED');
    const mock = square({ list: () => ({ payments: [pending] }) });
    try {
      expect(await recovery.run()).toEqual({ checked: 1, recovered: 0, released: 0, unknown: 1 });
    } finally {
      mock.restore();
    }
    const down = square({ list: () => new Response('{}', { status: 503 }) });
    try {
      expect(await recovery.run()).toEqual({ checked: 1, recovered: 0, released: 0, unknown: 1 });
    } finally {
      down.restore();
    }
    const slow = square({ list: (init) => hang(init) });
    try {
      expect(await recovery.run()).toEqual({ checked: 1, recovered: 0, released: 0, unknown: 1 });
    } finally {
      slow.restore();
    }
    expect((await order(orderId)).status).toBe('pending');
    expect(await warnings(item)).toEqual([expect.objectContaining({ code: 'OUT_OF_STOCK' })]);
  });

  it('finds a payment Square took on an earlier attempt, after a retry moved the charge time', async () => {
    const item = await oneOff();
    const orderId = await lostSquareCharge(item);
    await pglite.query(
      "update public.orders set created_at = now() - interval '15 minutes' where id = $1",
      [orderId],
    );
    // the first attempt reached Square 14 minutes ago; a retry for the same order started 6 minutes ago and was not answered either
    await chargedAgo(orderId, 6);
    const payment = {
      ...(await squarePayment(orderId)),
      created_at: new Date(Date.now() - 14 * 60_000).toISOString(),
    };
    // Square lists only the payments made inside the window asked for
    const mock = square({
      list: (_init, url) => {
        const q = new URL(url).searchParams;
        const at = Date.parse(payment.created_at);
        return at >= Date.parse(q.get('begin_time')!) && at <= Date.parse(q.get('end_time')!)
          ? { payments: [payment] }
          : { payments: [] };
      },
    });
    try {
      expect(await recovery.run()).toEqual({ checked: 1, recovered: 1, released: 0, unknown: 0 });
      await alertsDone();
      expect((await order(orderId)).status).toBe('paid');
      expect(await stockOf(item)).toBe(0);
      expect((await events(orderId)).map((e) => e.event_type)).not.toContain('payment_failed');
    } finally {
      mock.restore();
    }
  });

  it('leaves the order alone when another attempt to charge it starts while Square is being asked', async () => {
    const item = await oneOff();
    const orderId = await lostSquareCharge(item);
    await chargedAgo(orderId, 6);
    const mock = square({
      // Square holds nothing yet, but a retry for the same order begins while the check waits for that answer
      list: async () => {
        await chargedAgo(orderId, 0);
        return { payments: [] };
      },
    });
    try {
      expect(await recovery.run()).toEqual({ checked: 1, recovered: 0, released: 0, unknown: 1 });
      expect((await order(orderId)).status).toBe('pending');
      expect(await warnings(item)).toEqual([expect.objectContaining({ code: 'OUT_OF_STOCK' })]);
      expect((await events(orderId)).map((e) => e.event_type)).toEqual(['created']);
    } finally {
      mock.restore();
    }
  });

  it('lets every waiting order take its turn: one that keeps needing a person is asked about after a newer one', async () => {
    const stuckId = await lostSquareCharge(await oneOff());
    const newerId = await lostSquareCharge(await oneOff());
    await pglite.query(
      "update public.orders set created_at = now() - interval '20 minutes' where id = $1",
      [stuckId],
    );
    await chargedAgo(stuckId, 6);
    // Square took a different amount for the older order: it needs a person, and stays due
    const odd = await squarePayment(stuckId);
    odd.amount_money.amount += 100;
    const begins: number[] = [];
    const mock = square({
      list: (_init, url) => {
        begins.push(Date.parse(new URL(url).searchParams.get('begin_time')!));
        return { payments: [odd] };
      },
    });
    try {
      expect(await recovery.run()).toEqual({ checked: 1, recovered: 0, released: 0, unknown: 1 });
      expect((await order(stuckId)).provider_metadata.payment_asked_at).toBeTruthy();
      // the newer order falls due: it is asked about first, though the older one has the lower id
      await chargedAgo(newerId, 6);
      expect(await recovery.run()).toEqual({ checked: 2, recovered: 0, released: 1, unknown: 1 });
      expect(begins[1]).toBeGreaterThan(Date.now() - 15 * 60_000); // the newer order's window
      expect(begins[2]).toBeLessThan(Date.now() - 20 * 60_000); // then the older one's
      expect((await order(stuckId)).status).toBe('pending');
      expect((await order(newerId)).status).toBe('cancelled');
    } finally {
      mock.restore();
    }
  });

  it('never records a payment for a different amount: the order waits for a person', async () => {
    const orderId = await lostSquareCharge(await oneOff());
    await chargedAgo(orderId, 6);
    const payment = await squarePayment(orderId);
    payment.amount_money.amount += 100;
    const mock = square({ list: () => ({ payments: [payment] }) });
    try {
      expect((await recovery.run()).unknown).toBe(1);
      expect((await order(orderId)).status).toBe('pending');
    } finally {
      mock.restore();
    }
  });

  // an unsure charge keeps its hold past the 30 minutes with no time limit (orders/unsure-charge.ts); an order the hold cancelled
  // before that rule (as here) is still watched, and a payment that lands is recorded on it
  it('records a payment late for an order the hold already cancelled', async () => {
    const item = await oneOff();
    const orderId = await lostSquareCharge(item);
    await pglite.query(
      "update public.orders set created_at = now() - interval '25 hours' where id = $1",
      [orderId],
    );
    await chargedAgo(orderId, 24 * 60 + 1);
    await cancelledByOldHold(orderId);
    expect((await order(orderId)).status).toBe('cancelled');
    const payment = await squarePayment(orderId);
    const mock = square({ list: () => ({ payments: [payment] }) });
    try {
      expect((await recovery.run()).recovered).toBe(1);
      await alertsDone();
      expect((await order(orderId)).status).toBe('paid');
      const paid = (await events(orderId)).find((e) => e.event_type === 'paid');
      expect(paid?.data).toMatchObject({ late: true, recovered_by: 'payment_check' });
      expect(emails(mock).filter((to) => to === BUYER)).toHaveLength(1);
    } finally {
      mock.restore();
    }
  });

  it('notes an expired order Square took nothing for as checked, so it is not asked about again', async () => {
    const orderId = await lostSquareCharge(await oneOff());
    await pglite.query(
      "update public.orders set created_at = now() - interval '25 hours' where id = $1",
      [orderId],
    );
    await chargedAgo(orderId, 24 * 60 + 1);
    await cancelledByOldHold(orderId);
    const mock = square({ list: () => ({ payments: [] }) });
    try {
      expect((await recovery.run()).released).toBe(1);
      expect((await order(orderId)).provider_metadata.payment_checked_at).toBeTruthy();
      expect((await recovery.run()).checked).toBe(0);
      // noted in its history too, once: the buyer's open checkout is told they were not charged
      expect((await events(orderId)).map((e) => e.event_type)).toEqual([
        'created',
        'expired',
        'payment_failed',
      ]);
    } finally {
      mock.restore();
    }
  });

  it('gives one paid order and one receipt when the check, a late answer and a webhook arrive at the same moment', async () => {
    const item = await oneOff();
    const orderId = await lostSquareCharge(item);
    await chargedAgo(orderId, 6);
    const payment = await squarePayment(orderId, 'COMPLETED', `PAY-RACE-${unique()}`);
    const mock = square({
      // the buyer presses Pay again: Square answers the same key with the first payment, a moment later
      charge: () => later({ payment }),
      list: () => later({ payments: [payment] }),
    });
    try {
      const [summary, retried] = await Promise.all([
        recovery.run(),
        pay(orderId),
        squareWebhook(payment),
        recovery.run(), // the job twice at once in this process is one pass
      ]);
      await alertsDone();
      expect(summary.checked).toBeLessThanOrEqual(1);
      expect(retried.status).toBe(200);
      expect(retried.body.status).toBe('paid');
      const row = await order(orderId);
      expect(row.status).toBe('paid');
      expect(row.provider_payment_id).toBe(payment.id);
      const history = (await events(orderId)).map((e) => e.event_type);
      expect(history.filter((e) => e === 'paid')).toHaveLength(1);
      expect(history.filter((e) => e === 'payment_recovered').length).toBeLessThanOrEqual(1);
      expect(history.filter((e) => e === 'confirmation_emailed')).toHaveLength(1);
      expect(emails(mock).filter((to) => to === BUYER)).toHaveLength(1);
      expect(emails(mock).filter((to) => to !== BUYER)).toHaveLength(1);
      expect(await stockOf(item)).toBe(0);
    } finally {
      mock.restore();
    }
  });

  it('lets the late answer win when it lands first: the check then finds nothing to do', async () => {
    const orderId = await lostSquareCharge(await oneOff());
    await chargedAgo(orderId, 6);
    const payment = await squarePayment(orderId);
    const mock = square({ charge: () => ({ payment }), list: () => ({ payments: [payment] }) });
    try {
      expect((await pay(orderId).expect(200)).body.status).toBe('paid');
      expect((await recovery.run()).checked).toBe(0);
      await alertsDone();
      expect((await events(orderId)).map((e) => e.event_type)).not.toContain('payment_recovered');
      expect(emails(mock).filter((to) => to === BUYER)).toHaveLength(1);
    } finally {
      mock.restore();
    }
  });
});

describe("the provider's payment webhook", () => {
  it('records a Square payment whose answer was lost', async () => {
    const orderId = await lostSquareCharge(await oneOff());
    await chargedAgo(orderId, 2);
    const payment = await squarePayment(orderId);
    const mock = square({});
    try {
      await squareWebhook(payment);
      await alertsDone();
      expect((await order(orderId)).status).toBe('paid');
      const recovered = (await events(orderId)).find((e) => e.event_type === 'payment_recovered');
      expect(recovered?.data).toEqual({ via: 'square_webhook', payment_id: payment.id });
      // a repeat of the news (another payment.updated) changes nothing
      await squareWebhook(payment);
      await alertsDone();
      expect(emails(mock).filter((to) => to === BUYER)).toHaveLength(1);
    } finally {
      mock.restore();
    }
  });

  it('records the payment at once while the charge’s own answer is still on its way: one paid order, one receipt', async () => {
    const item = await oneOff();
    const { orderId } = (await intent(item)).body;
    const mock = square({
      // Square takes the money and sends its webhook before the charge's own answer reaches the shop
      charge: async () => {
        const payment = await squarePayment(orderId, 'COMPLETED', `PAY-EARLY-${unique()}`);
        await squareWebhook(payment);
        expect((await order(orderId)).status).toBe('paid');
        return { payment };
      },
    });
    try {
      const res = await pay(orderId).expect(200);
      expect(res.body.status).toBe('paid');
      await alertsDone();
      const history = await events(orderId);
      expect(history.filter((e) => e.event_type === 'paid')).toHaveLength(1);
      expect(history.find((e) => e.event_type === 'payment_recovered')?.data).toMatchObject({
        via: 'square_webhook',
      });
      expect(emails(mock).filter((to) => to === BUYER)).toHaveLength(1);
      expect(emails(mock).filter((to) => to !== BUYER)).toHaveLength(1);
      expect(await stockOf(item)).toBe(0);
    } finally {
      mock.restore();
    }
  });

  it('ignores payments that are not complete', async () => {
    const mock = square({});
    try {
      const { orderId } = (await intent(await oneOff())).body;
      await pglite.query(
        `update public.orders set square_order_id = 'SQ-FRESH-${orderId}',
           provider_metadata = provider_metadata || jsonb_build_object('capture_started_at', now()) where id = $1`,
        [orderId],
      );
      await squareWebhook(await squarePayment(orderId, 'APPROVED'));
      await squareWebhook(await squarePayment(orderId, 'FAILED'));
      expect((await order(orderId)).status).toBe('pending');
    } finally {
      mock.restore();
    }
  });

  it('never pays an order again that staff cancelled after it was paid', async () => {
    const orderId = await lostSquareCharge(await oneOff());
    await chargedAgo(orderId, 6);
    const payment = await squarePayment(orderId);
    const mock = square({ list: () => ({ payments: [payment] }) });
    try {
      await recovery.run();
      await alertsDone();
      await pglite.query("update public.orders set status = 'cancelled' where id = $1", [orderId]);
      expect(await shop.app.get(OrdersService).markPaid(orderId, payment.id, null, {})).toEqual({
        status: 'cancelled',
        first: false,
      });
      await squareWebhook(payment);
      expect((await order(orderId)).status).toBe('cancelled');
    } finally {
      mock.restore();
    }
  });
});

describe('PayPal', () => {
  const paypal = (lookup: (id: string) => unknown) =>
    mockFetch({
      '/v1/oauth2/token': () => ({ access_token: 'tok' }),
      '/v1/notifications/verify-webhook-signature': () => ({ verification_status: 'SUCCESS' }),
      '/capture': (init) => hang(init),
      '/v2/checkout/orders': (init, url) =>
        init?.method === 'GET' ? lookup(url.split('/').at(-1)!) : { id: `PP-${unique()}` },
      'api.resend.com': () => ({ id: `e-${unique()}` }),
    });
  /** A PayPal checkout whose capture got no answer (made while `paypal` fakes PayPal). */
  const lostCapture = async (item: string) => {
    const { orderId, paypalOrderId } = (await intent(item)).body;
    await http.post('/paypal/capture').send({ paypalOrderId }).expect(504);
    await chargedAgo(orderId, 6);
    return { orderId: orderId as number, paypalOrderId: paypalOrderId as string };
  };
  const capture = (id: string, cents: number, status = 'COMPLETED') => ({
    id,
    status,
    amount: { value: (cents / 100).toFixed(2), currency_code: 'CAD' },
  });

  beforeAll(() => provider('paypal'));
  afterAll(() => provider('square'));

  it('records a capture PayPal completed whose answer was lost, once', async () => {
    const item = await oneOff();
    let total = 0;
    const mock = paypal((id) => ({
      id,
      status: 'COMPLETED',
      purchase_units: [{ payments: { captures: [capture(`CAP-${id}`, total)] } }],
    }));
    try {
      const { orderId, paypalOrderId } = await lostCapture(item);
      total = Number((await order(orderId)).total_cents);
      expect((await recovery.run()).recovered).toBe(1);
      expect((await recovery.run()).checked).toBe(0);
      await alertsDone();
      const row = await order(orderId);
      expect(row.status).toBe('paid');
      expect(row.provider_payment_id).toBe(`CAP-${paypalOrderId}`);
      expect(await stockOf(item)).toBe(0);
      expect(emails(mock).filter((to) => to === BUYER)).toHaveLength(1);
    } finally {
      mock.restore();
    }
  });

  it('lets the order go when the buyer approved but nothing was captured', async () => {
    const item = await oneOff();
    const mock = paypal((id) => ({ id, status: 'APPROVED', purchase_units: [{}] }));
    try {
      const { orderId } = await lostCapture(item);
      expect((await recovery.run()).released).toBe(1);
      expect((await order(orderId)).status).toBe('cancelled');
      expect(await warnings(item)).toEqual([]);
    } finally {
      mock.restore();
    }
  });

  it('leaves an order PayPal took and then refunded, in full or in part, for a person: never back on sale', async () => {
    for (const status of ['PARTIALLY_REFUNDED', 'REFUNDED']) {
      const item = await oneOff();
      const mock = paypal((id) => ({
        id,
        status: 'COMPLETED',
        purchase_units: [{ payments: { captures: [capture(`CAP-${id}`, 2500, status)] } }],
      }));
      try {
        const { orderId } = await lostCapture(item);
        expect(await recovery.run()).toEqual({ checked: 1, recovered: 0, released: 0, unknown: 1 });
        expect((await order(orderId)).status).toBe('pending');
        expect(await warnings(item)).toEqual([expect.objectContaining({ code: 'OUT_OF_STOCK' })]);
      } finally {
        mock.restore();
      }
      // the next case starts with no other charge waiting
      await pglite.query(
        "update public.orders set status = 'cancelled', provider_metadata = provider_metadata || '{\"payment_checked_at\": \"2026-01-01T00:00:00Z\"}' where status = 'pending'",
      );
    }
  });

  it("records a capture from PayPal's PAYMENT.CAPTURE.COMPLETED webhook", async () => {
    process.env.PAYPAL_WEBHOOK_ID = 'WH-1';
    let total = 0;
    const mock = paypal(() => ({
      status: 'COMPLETED',
      purchase_units: [{ payments: { captures: [capture('CAP-WH', total)] } }],
    }));
    try {
      const { orderId, paypalOrderId } = await lostCapture(await oneOff());
      total = Number((await order(orderId)).total_cents);
      const event = {
        id: `WH-EVT-${unique()}`,
        event_type: 'PAYMENT.CAPTURE.COMPLETED',
        resource: {
          ...capture('CAP-WH', total),
          supplementary_data: { related_ids: { order_id: paypalOrderId } },
        },
      };
      await http
        .post('/webhooks/paypal')
        .set('Content-Type', 'application/json')
        .send(JSON.stringify(event))
        .expect(200);
      await alertsDone();
      expect((await order(orderId)).status).toBe('paid');
      const recovered = (await events(orderId)).find((e) => e.event_type === 'payment_recovered');
      expect(recovered?.data).toEqual({ via: 'paypal_webhook', payment_id: 'CAP-WH' });
    } finally {
      mock.restore();
      delete process.env.PAYPAL_WEBHOOK_ID;
    }
  });
});

describe('stuck payments are visible to staff', () => {
  it('counts a charge with no answer for more than 15 minutes on /health, without failing readiness', async () => {
    const before = (await health()).checks.payments;
    expect(before).toMatchObject({ ok: true, stuck: 0, thresholdMinutes: 15 });
    const orderId = await lostSquareCharge(await oneOff());
    await chargedAgo(orderId, 20);
    const after = await health();
    expect(after.checks.payments).toMatchObject({ ok: false, stuck: 1, oldestMinutes: 20 });
    expect(after.checks.payments.warning).toContain('1 order had a charge started');
    // the check settles it: the count goes back to zero
    const payment = await squarePayment(orderId);
    const mock = square({ list: () => ({ payments: [payment] }) });
    try {
      await recovery.run();
      await alertsDone();
    } finally {
      mock.restore();
    }
    expect((await health()).checks.payments).toMatchObject({ ok: true, stuck: 0 });
  });
});
