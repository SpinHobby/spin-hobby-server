import { afterAll, describe, expect, it } from 'vitest';
import { OrderAlertsService } from '../../src/modules/orders/order-alerts.service.js';
import { OrdersService } from '../../src/modules/orders/orders.service.js';
import { PaymentRecoveryService } from '../../src/modules/payments/payment-recovery.service.js';
import { mockFetch, seedProduct, signUp } from '../support/harness.js';
import { address, startShop } from '../support/shop.js';

/*
 * An unsure charge (orders/unsure-charge.ts) stays guarded, and its unit and its claimed code use held for everyone, until the
 * provider answers: past the 30-minute hold too. Only the hold of a checkout whose charge was never asked for still ends with the hold.
 * With no answer, the order goes on the stuck-payment alert and the owner and staff are emailed; its unit stays held until the
 * provider answers or a person cancels it, however long that takes.
 * Square and Resend are faked; each product is used by one test only.
 */
process.env.PAYMENT_PROVIDER_TIMEOUT_SECONDS = '0.2';
process.env.PAYMENT_RECOVERY_INTERVAL_MINUTES = '0'; // the payment check is run by hand here
const shop = await startShop();
afterAll(() => shop.close());
const { http, pglite, owner, staff } = shop;
const orders = shop.app.get(OrdersService);
const recovery = shop.app.get(PaymentRecoveryService);
const alertsDone = () => shop.app.get(OrderAlertsService).idle();

await http
  .put('/admin/settings')
  .set('Authorization', owner.auth)
  .send({ payment_provider: 'square' })
  .expect(200);

const unique = () => Math.random().toString(36).slice(2);
let n = 0;
/** A one-of-a-kind product entered by hand (a recorded sale lowers its stock here), or `stock` units of one. */
const oneOff = async (stock = 1) => {
  const id = `UNS${++n}`;
  await seedProduct(pglite, {
    id,
    name: `One-off ${id}`,
    category: 'Figures',
    priceCents: 5000,
    stock,
  });
  await pglite.query(
    "update public.catalog_products set source = 'manual' where square_item_id = $1",
    [id],
  );
  return `${id}_V`;
};
const addCode = (code: string, maxUses: number | null) =>
  pglite.query(
    "insert into public.discount_codes (code, kind, value, max_uses) values ($1, 'amount', 500, $2)",
    [code, maxUses],
  );
const usesOf = async (code: string) =>
  Number(
    (await pglite.query<any>('select uses from public.discount_codes where code = $1', [code]))
      .rows[0].uses,
  );

const cart = (variationId: string, code?: string) => ({
  items: [{ variationId, quantity: 1 }],
  shippingMethod: 'standard',
  country: 'CA',
  province: 'AB',
  ...(code ? { discountCode: code } : {}),
});
type Who = { email?: string; auth?: string; code?: string; holdToken?: string };
const quote = (variationId: string, who: Who = {}) => {
  const req = http.post('/cart/quote');
  if (who.auth) req.set('Authorization', who.auth);
  return req.send({
    ...cart(variationId, who.code),
    ...(who.holdToken ? { holdToken: who.holdToken } : {}),
  });
};
const intent = (variationId: string, who: Who = {}) => {
  const req = http.post('/checkout/intent');
  if (who.auth) req.set('Authorization', who.auth);
  return req.send({
    quote: cart(variationId, who.code),
    email: who.email ?? 'buyer@example.com',
    billing: address,
    shipping: address,
    ...(who.holdToken ? { holdToken: who.holdToken } : {}),
  });
};
const pay = (orderId: number, email = 'buyer@example.com') =>
  http.post('/square/payments').send({ orderId, email, sourceId: 'cnon:card' });
const order = async (id: number) =>
  (
    await pglite.query<any>(
      'select status, total_cents, square_order_id, provider_metadata from public.orders where id = $1',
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
const paidFor = async (variationId: string) =>
  Number(
    (
      await pglite.query<any>(
        `select count(distinct o.id)::int as n from public.orders o join public.order_items oi on oi.order_id = o.id
          where oi.square_variation_id = $1 and o.paid_at is not null`,
        [variationId],
      )
    ).rows[0].n,
  );
const warningCodes = (body: any) =>
  (body.warnings ?? body.quote?.warnings ?? []).map((w: any) => w.code);
/** The checkout was started `minutes` ago. */
const startedAgo = (id: number, minutes: number) =>
  pglite.query(
    'update public.orders set created_at = now() - make_interval(mins => $2::int) where id = $1',
    [id, minutes],
  );
/** Every attempt to charge the order moves `minutes` further into the past (as the clock moving on). */
const chargedAgo = (id: number, minutes: number) =>
  pglite.query(
    `update public.orders set provider_metadata = provider_metadata
       || jsonb_build_object('capture_started_at', now() - make_interval(mins => $2::int))
       || case when provider_metadata ? 'capture_unsure_since'
               then jsonb_build_object('capture_unsure_since', now() - make_interval(mins => $2::int + 1)) else '{}'::jsonb end
       || case when provider_metadata ? 'capture_answered_for'
               then jsonb_build_object('capture_answered_for', now() - make_interval(mins => $2::int)) else '{}'::jsonb end
     where id = $1`,
    [id, minutes],
  );

/** A provider that never answers: the request ends only when its time limit aborts it. */
const hang = (init: RequestInit | undefined) =>
  new Promise((_, reject) =>
    init!.signal!.addEventListener('abort', () => reject(init!.signal!.reason as Error)),
  );
const refused = (status: number, body: unknown) => () =>
  new Response(typeof body === 'string' ? body : JSON.stringify(body), {
    status,
    headers: { 'content-type': typeof body === 'string' ? 'text/html' : 'application/json' },
  });
/** Square and Resend: `charge` answers the payment call, `list` the payments the payment check lists. */
const square = (
  options: {
    charge?: (init: RequestInit | undefined) => unknown;
    list?: () => unknown;
  } = {},
) => {
  const mock = mockFetch({
    '/v2/orders': () => ({ order: { id: `SQ-${unique()}` } }),
    '/v2/payments': (init) =>
      init?.method === 'GET'
        ? (options.list?.() ?? { payments: [] })
        : (options.charge ?? hang)(init),
    'api.resend.com': () => ({ id: `e-${unique()}` }),
  });
  return {
    ...mock,
    charges: () => mock.calls.filter((c) => c.url.endsWith('/v2/payments')).length,
  };
};
const completed = () => ({
  payment: { id: `SQ-PAY-${unique()}`, status: 'COMPLETED', receipt_url: 'https://sq/r' },
});
/** What Square lists for the order once its charge went through. */
const listedPayment = async (orderId: number, status = 'COMPLETED') => {
  const row = await order(orderId);
  return {
    payments: [
      {
        id: `PAY-${unique()}`,
        status,
        order_id: row.square_order_id,
        amount_money: { amount: Number(row.total_cents), currency: 'CAD' },
      },
    ],
  };
};
const health = async () => (await http.get('/health')).body;

/**
 * The scenario of the audit (N1): a checkout started at 10:00, Pay pressed at 10:28, Square times out; it is now 10:31 and the
 * hold's clean-up has run. Returns the order and the buyer's proof.
 */
const lateUnsureCharge = async (item: string, who: Who) => {
  const first = (await intent(item, who).expect(200)).body;
  await startedAgo(first.orderId, 28);
  const mock = square();
  try {
    expect((await pay(first.orderId, who.email).expect(504)).body.code).toBe('PAYMENT_UNCONFIRMED');
  } finally {
    mock.restore();
  }
  await startedAgo(first.orderId, 31);
  await chargedAgo(first.orderId, 3);
  await orders.expireStale();
  return { orderId: first.orderId as number, proof: { ...who, holdToken: first.holdToken } };
};

/** A different guest (with and without a proof of their own) and a different signed-in buyer. */
const rivals = async (): Promise<Who[]> => {
  const theirs = (await intent(await oneOff(), { email: 'rival@example.com' }).expect(200)).body;
  const signedIn = await signUp(pglite, `rival-${unique()}@example.com`);
  return [
    { email: 'rival@example.com' },
    { email: 'rival@example.com', holdToken: theirs.holdToken },
    { email: 'rival2@example.com', auth: signedIn.auth },
  ];
};
/** Everyone else is refused the unit and the code, in the quote and in the intent, and told nothing of another's payment. */
const othersRefused = async (item: string, code: string, others: Who[]) => {
  for (const other of others) {
    const q = (await quote(item, { ...other, code }).expect(200)).body;
    expect(q.paymentChecking).toBeNull();
    expect(warningCodes(q)).toEqual(['OUT_OF_STOCK']);
    expect(q.discountMessage).toBe('That code has been used up.');
    const i = await intent(item, { ...other, code }).expect(409);
    expect(i.body.code).toBe('CART_CHANGED');
    expect(warningCodes(i.body)).toEqual(['OUT_OF_STOCK']);
    expect(i.body.quote.discountMessage).toBe('That code has been used up.');
  }
};
/** The buyer's own guard: the quote says the payment is still being checked, and a new checkout answers 504. */
const ownGuarded = async (item: string, proof: Who) => {
  const mine = (await quote(item, proof).expect(200)).body;
  expect(mine.paymentChecking).toContain("Please don't pay again yet");
  const again = await intent(item, proof).expect(504);
  expect(again.body.code).toBe('PAYMENT_UNCONFIRMED');
};

describe('a charge asked for late in the hold, that Square left unsure', () => {
  it('keeps the order, its unit, its code and the buyer guard past the hold; recovery then records the payment once', async () => {
    const buyer = await signUp(pglite, `late-paid-${unique()}@example.com`);
    for (const [i, who] of ([{}, { auth: buyer.auth }] as Who[]).entries()) {
      const code = `ONCE-LATE-P${i}`;
      await addCode(code, 1);
      const item = await oneOff();
      const { orderId, proof } = await lateUnsureCharge(item, { ...who, code });
      // the hold's clean-up ran at 10:31 and left it: its charge has no answer yet
      expect((await order(orderId)).status).toBe('pending');
      expect((await events(orderId)).map((e) => e.event_type)).toEqual(['created']);
      expect(await usesOf(code)).toBe(1);
      await othersRefused(item, code, await rivals());
      await ownGuarded(item, proof);

      // the payment check asks Square and finds the payment: paid once, and the unit was never sold twice
      await chargedAgo(orderId, 6);
      const listed = await listedPayment(orderId);
      const mock = square({ list: () => listed });
      try {
        expect((await recovery.run()).recovered).toBeGreaterThanOrEqual(1);
        await alertsDone();
      } finally {
        mock.restore();
      }
      expect((await order(orderId)).status).toBe('paid');
      expect(await paidFor(item)).toBe(1);
      expect(await usesOf(code)).toBe(1);
      expect((await events(orderId)).map((e) => e.event_type)).not.toContain('expired');
      const after = (await quote(item, { email: 'rival@example.com' }).expect(200)).body;
      expect(warningCodes(after)).toEqual(['OUT_OF_STOCK']);
    }
  });

  it('keeps it all until Square holds no payment for certain; then the unit and the code come back and the buyer can pay', async () => {
    const buyer = await signUp(pglite, `late-none-${unique()}@example.com`);
    for (const [i, who] of ([{}, { auth: buyer.auth }] as Who[]).entries()) {
      const code = `ONCE-LATE-N${i}`;
      await addCode(code, 1);
      const item = await oneOff();
      const { orderId, proof } = await lateUnsureCharge(item, { ...who, code });
      expect((await order(orderId)).status).toBe('pending');
      await othersRefused(item, code, await rivals());
      await ownGuarded(item, proof);

      // the payment check: Square lists no payment for it
      await chargedAgo(orderId, 6);
      const mock = square({ list: () => ({ payments: [] }) });
      try {
        expect((await recovery.run()).released).toBeGreaterThanOrEqual(1);
      } finally {
        mock.restore();
      }
      expect((await order(orderId)).status).toBe('cancelled');
      expect((await events(orderId)).map((e) => e.event_type)).toEqual([
        'created',
        'payment_failed',
      ]);
      expect(await usesOf(code)).toBe(0);
      const mine = (await quote(item, proof).expect(200)).body;
      expect(mine.paymentChecking).toBeNull();
      expect(warningCodes(mine)).toEqual([]);
      expect(mine.discountMessage).toBeNull();
      const next = (await intent(item, proof).expect(200)).body;
      const ok = square({ charge: completed });
      try {
        await pay(next.orderId).expect(200);
        await alertsDone();
      } finally {
        ok.restore();
      }
      expect(await paidFor(item)).toBe(1);
      expect(await usesOf(code)).toBe(1);
    }
  });
});

describe('a checkout whose charge was never asked for', () => {
  it('is still cancelled when the hold runs out, and frees its unit and its code', async () => {
    await addCode('ONCE-NEVER', 1);
    const item = await oneOff();
    const coded = await oneOff(3);
    const a = (await intent(item).expect(200)).body;
    const b = (await intent(coded, { code: 'ONCE-NEVER' }).expect(200)).body;
    const rival = { email: 'rival@example.com', code: 'ONCE-NEVER' };
    expect(warningCodes((await quote(item, rival).expect(200)).body)).toEqual(['OUT_OF_STOCK']);
    // an open checkout holding the code counts toward its limit when a new one is made
    const held = await intent(coded, rival).expect(409);
    expect(held.body.quote.discountMessage).toBe('That code has been used up.');
    await startedAgo(a.orderId, 31);
    await startedAgo(b.orderId, 31);
    expect(await orders.expireStale()).toBeGreaterThanOrEqual(2);
    for (const id of [a.orderId, b.orderId]) {
      expect((await order(id)).status).toBe('cancelled');
      expect((await events(id)).map((e) => e.event_type)).toEqual(['created', 'expired']);
    }
    const free = (await quote(item, { email: 'rival@example.com', code: 'ONCE-NEVER' }).expect(200))
      .body;
    expect(warningCodes(free)).toEqual([]);
    expect(free.discount).toMatchObject({ code: 'ONCE-NEVER' });
    await intent(item, { email: 'rival@example.com', code: 'ONCE-NEVER' }).expect(200);
  });
});

describe('a second attempt refused for certain while the first is still unsure', () => {
  it('keeps the buyer guard and the unit held until the first attempt is settled', async () => {
    const item = await oneOff();
    const first = (await intent(item).expect(200)).body;
    const proof = { holdToken: first.holdToken };
    const slow = square();
    try {
      await pay(first.orderId).expect(504); // attempt 1 times out: Square may still charge it
    } finally {
      slow.restore();
    }
    const final = square({
      charge: refused(400, {
        errors: [{ category: 'INVALID_REQUEST_ERROR', code: 'INVALID_VALUE', detail: 'Bad.' }],
      }),
    });
    try {
      await pay(first.orderId).expect(502); // attempt 2: a final 400, so attempt 2 itself took nothing
    } finally {
      final.restore();
    }
    await ownGuarded(item, proof);
    // the clock moves past the hold: the unit stays held for everyone while attempt 1 is unsure
    await startedAgo(first.orderId, 31);
    await chargedAgo(first.orderId, 2);
    await orders.expireStale();
    expect((await order(first.orderId)).status).toBe('pending');
    for (const other of await rivals())
      expect(warningCodes((await quote(item, other).expect(200)).body)).toEqual(['OUT_OF_STOCK']);
    await ownGuarded(item, proof);

    // the payment check lists no payment for the order (both attempts): only now is it let go
    await chargedAgo(first.orderId, 6);
    const mock = square({ list: () => ({ payments: [] }) });
    try {
      expect((await recovery.run()).released).toBeGreaterThanOrEqual(1);
    } finally {
      mock.restore();
    }
    expect((await order(first.orderId)).status).toBe('cancelled');
    await intent(item, proof).expect(200);
  });
});

describe('a 4xx that is not Square speaking', () => {
  it("keeps the buyer guard after a 400 whose body is not Square's JSON (a proxy's page)", async () => {
    const item = await oneOff(2);
    const first = (await intent(item).expect(200)).body;
    const mock = square({ charge: refused(400, '<html>Bad Request</html>') });
    try {
      await pay(first.orderId).expect(502);
    } finally {
      mock.restore();
    }
    expect((await order(first.orderId)).provider_metadata.capture_answered_for).toBeUndefined();
    await ownGuarded(item, { holdToken: first.holdToken });
  });
});

describe('the buyer guard and discount codes', () => {
  it('lets a buyer whose unsure order used a reusable public code check out other items with it; a single-use code still answers 504', async () => {
    await addCode('PUBLIC-UNSURE', null);
    await addCode('ONCE-UNSURE', 1);
    const buyer = await signUp(pglite, `codes-${unique()}@example.com`);
    for (const [code, expected] of [
      ['PUBLIC-UNSURE', 200],
      ['ONCE-UNSURE', 504],
    ] as const) {
      const who = { auth: buyer.auth, code };
      const first = (await intent(await oneOff(), who).expect(200)).body;
      const mock = square({ charge: refused(503, { errors: [{ code: 'SERVICE_UNAVAILABLE' }] }) });
      try {
        await pay(first.orderId).expect(502);
      } finally {
        mock.restore();
      }
      const other = await oneOff();
      const proof = { ...who, holdToken: first.holdToken };
      const q = (await quote(other, proof).expect(200)).body;
      expect(q.paymentChecking === null).toBe(expected === 200);
      const res = await intent(other, proof).expect(expected);
      if (expected === 504) expect(res.body.code).toBe('PAYMENT_UNCONFIRMED');
      else expect(res.body.orderId).toBeGreaterThan(first.orderId);
      expect((await order(first.orderId)).status).toBe('pending'); // the unsure order is never touched
    }
  });
});

describe('no definite answer for a long time', () => {
  /** Square keeps saying the payment is still in progress. */
  const inProgress = async (orderId: number) => {
    const listed = await listedPayment(orderId, 'APPROVED');
    return square({ list: () => listed });
  };
  const subjects = (mock: { calls: { url: string; body: any }[] }) =>
    mock.calls.filter((c) => c.url.includes('api.resend.com')).map((c) => String(c.body?.subject));
  /** The first "Payment unanswered" email went `minutes` ago. */
  const firstAlertAgo = (orderId: number, minutes: number) =>
    pglite.query(
      `update public.order_events set created_at = now() - make_interval(mins => $2::int),
              data = data || jsonb_build_object('first_sent_at', now() - make_interval(mins => $2::int))
        where order_id = $1 and event_type = 'charge_unanswered_alert' and data ->> 'stage' = 'stuck'`,
      [orderId, minutes],
    );
  /** The shop's clean-up and its unanswered-payment emails, as the timer runs them; returns the subjects it emailed about the order. */
  const tick = async (orderId: number) => {
    const mock = square();
    try {
      await orders.expireStale();
      await orders.flagUnanswered();
      await alertsDone();
      return subjects(mock).filter((t) => t.includes(`order #${orderId},`));
    } finally {
      mock.restore();
    }
  };

  it('keeps the unit held however long Square says nothing, emails the shop once and a day later, and records the payment once when it lands', async () => {
    await addCode('ONCE-BOUND', 1);
    const item = await oneOff();
    const { orderId, proof } = await lateUnsureCharge(item, { code: 'ONCE-BOUND' });
    // 3 minutes on: not on the alert yet, nobody emailed
    expect(await tick(orderId)).toEqual([]);
    // 20 minutes on: the payment check got no definite answer, the alert shows it, the shop is emailed once, nothing was let go
    await chargedAgo(orderId, 20);
    let mock = await inProgress(orderId);
    try {
      expect((await recovery.run()).unknown).toBeGreaterThanOrEqual(1);
    } finally {
      mock.restore();
    }
    expect((await order(orderId)).provider_metadata).toMatchObject({
      payment_unknown_reason: 'the Square payment is still in progress',
      payment_in_progress: true,
    });
    // one email to each of the shop's alert addresses (the test shop's owner), and only once
    expect(await tick(orderId)).toEqual([`Payment unanswered: order #${orderId}, items held`]);
    expect(await tick(orderId)).toEqual([]);
    expect((await order(orderId)).status).toBe('pending');
    const stuck = (await health()).checks.payments;
    expect(stuck).toMatchObject({ ok: false });
    expect(stuck.stuck).toBeGreaterThanOrEqual(1);
    expect(stuck.warning).toContain('Look the order');

    // more than a day on, still no definite answer: nothing is let go, the shop gets one reminder a day after the first email,
    // the alert still shows it
    await startedAgo(orderId, 25 * 60);
    await chargedAgo(orderId, 24 * 60 + 1);
    expect(await tick(orderId)).toEqual([]); // the first email went only minutes ago on this test's clock
    await firstAlertAgo(orderId, 24 * 60 + 1);
    expect(await tick(orderId)).toEqual([`Still unanswered: order #${orderId}, items held`]);
    expect(await tick(orderId)).toEqual([]);
    // and more than a week on: still held, still on the alert, still asked about
    await startedAgo(orderId, 8 * 24 * 60);
    await chargedAgo(orderId, 8 * 24 * 60);
    expect(await tick(orderId)).toEqual([]);
    expect((await order(orderId)).status).toBe('pending');
    expect(await usesOf('ONCE-BOUND')).toBe(1);
    expect((await health()).checks.payments.stuck).toBeGreaterThanOrEqual(1);
    const rivalsNow = await rivals();
    await othersRefused(item, 'ONCE-BOUND', rivalsNow);
    // the buyer's own guard reads the tab's token itself, so a week-old tab keeps it
    await ownGuarded(item, { ...proof, code: 'ONCE-BOUND' });

    // the payment finally lands: recorded once, and nobody else ever paid for the unit
    const listed = await listedPayment(orderId);
    mock = square({ list: () => listed });
    try {
      expect((await recovery.run()).recovered).toBeGreaterThanOrEqual(1);
      await alertsDone();
    } finally {
      mock.restore();
    }
    expect((await order(orderId)).status).toBe('paid');
    expect(await paidFor(item)).toBe(1);
    expect((await events(orderId)).filter((e) => e.event_type === 'paid')).toHaveLength(1);
    expect((await events(orderId)).some((e) => e.event_type === 'expired')).toBe(false);
    expect(await tick(orderId)).toEqual([]);
  });

  it('lets staff settle it by hand once it is on the alert, never before', async () => {
    await addCode('ONCE-STAFF', 1);
    const item = await oneOff();
    const { orderId } = await lateUnsureCharge(item, { code: 'ONCE-STAFF' });
    const cancel = () =>
      http.post(`/admin/orders/${orderId}/cancel`).set('Authorization', staff.auth).send({});
    expect((await cancel().expect(409)).body.error).toContain(
      'A payment for this order is in progress',
    );
    expect((await order(orderId)).status).toBe('pending');
    await chargedAgo(orderId, 16);
    const stuckBefore = (await health()).checks.payments.stuck;
    expect((await cancel().expect(200)).body.status).toBe('cancelled');
    expect((await order(orderId)).status).toBe('cancelled');
    const byStaff = (await events(orderId)).find((e) => e.event_type === 'cancelled');
    expect(byStaff?.data).toMatchObject({ charge_unanswered: true });
    expect(await usesOf('ONCE-STAFF')).toBe(0);
    expect(
      warningCodes((await quote(item, { email: 'rival@example.com' }).expect(200)).body),
    ).toEqual([]);
    // off the stuck-payment alert, since a person has settled it (audit F4), but still asked about: a late payment is recorded,
    // never lost
    expect((await health()).checks.payments.stuck).toBe(stuckBefore - 1);
    const listed = await listedPayment(orderId);
    const mock = square({ list: () => listed });
    try {
      await recovery.run();
      await alertsDone();
    } finally {
      mock.restore();
    }
    expect((await order(orderId)).status).toBe('paid');
  });

  it('refuses staff cancel while Square says the payment is still in progress, and allows it once the check no longer says so', async () => {
    const item = await oneOff();
    const { orderId } = await lateUnsureCharge(item, { email: 'inprogress@example.com' });
    const cancel = () =>
      http.post(`/admin/orders/${orderId}/cancel`).set('Authorization', staff.auth).send({});
    await chargedAgo(orderId, 16);
    let mock = await inProgress(orderId);
    try {
      await recovery.run();
    } finally {
      mock.restore();
    }
    expect((await cancel().expect(409)).body.error).toContain('still in progress');
    expect((await order(orderId)).status).toBe('pending');
    expect(
      warningCodes((await quote(item, { email: 'rival@example.com' }).expect(200)).body),
    ).toEqual(['OUT_OF_STOCK']);
    // Square cannot be reached on the next check: that says nothing new, so the payment is still in progress and Cancel still waits
    // (audit F1: one failed lookup used to let staff cancel a payment Square still had in progress)
    mock = square({ list: () => new Response('{}', { status: 500 }) });
    try {
      await recovery.run();
    } finally {
      mock.restore();
    }
    expect((await order(orderId)).provider_metadata).toMatchObject({
      payment_unknown_reason: 'the payment provider could not be asked',
      payment_in_progress: true,
    });
    expect((await cancel().expect(409)).body.error).toContain('still in progress');
    expect((await order(orderId)).status).toBe('pending');
    // Square then answers with the payment no longer in progress (voided there, so it lists it as CANCELED): the check lets it go
    const voided = await listedPayment(orderId, 'CANCELED');
    mock = square({ list: () => voided });
    try {
      await recovery.run();
    } finally {
      mock.restore();
    }
    expect((await order(orderId)).status).toBe('cancelled');
    expect(
      warningCodes((await quote(item, { email: 'rival@example.com' }).expect(200)).body),
    ).toEqual([]);
  });
});
