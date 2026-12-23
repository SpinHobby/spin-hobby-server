import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { OrdersService } from '../../src/modules/orders/orders.service.js';
import { PaymentRecoveryService } from '../../src/modules/payments/payment-recovery.service.js';
import { mockFetch, seedProduct, signUp } from '../support/harness.js';
import { address, startShop } from '../support/shop.js';

/*
 * When a buyer's unsure payment is settled, their open checkout is told the truth (QuoteService.ownSettled): POST /cart/quote with
 * the proof the order is theirs (the tab's holdToken, or their account) says which of their orders went through (`paymentSettled`),
 * and names the unit and the code that order took as theirs, never as sold out or used up by someone else. Without the proof, with a
 * made-up token or with another buyer's account, the answer is exactly what it is today. Square and Resend are faked; each product is
 * used by one test only.
 */
process.env.PAYMENT_RECOVERY_INTERVAL_MINUTES = '0'; // the payment check is run by hand here
const shop = await startShop();
afterAll(() => shop.close());
const { http, pglite, owner } = shop;
const recovery = shop.app.get(PaymentRecoveryService);

const unique = () => Math.random().toString(36).slice(2);
let n = 0;
const oneOff = async (stock = 1) => {
  const id = `SET${++n}`;
  await seedProduct(pglite, {
    id,
    name: `Settled ${id}`,
    category: 'Figures',
    priceCents: 5000,
    stock,
  });
  return { variationId: `${id}_V`, name: `Settled ${id}` };
};
const cart = (variationId: string, code?: string) => ({
  items: [{ variationId, quantity: 1 }],
  shippingMethod: 'standard',
  country: 'CA',
  province: 'AB',
  ...(code ? { discountCode: code } : {}),
});
type Who = {
  email?: string;
  auth?: string;
  code?: string;
  holdToken?: string;
  aboutOrder?: number;
};
const quote = (variationId: string, who: Who = {}) => {
  const req = http.post('/cart/quote');
  if (who.auth) req.set('Authorization', who.auth);
  return req.send({
    ...cart(variationId, who.code),
    ...(who.holdToken ? { holdToken: who.holdToken } : {}),
    ...(who.aboutOrder ? { aboutOrder: who.aboutOrder } : {}),
  });
};
const intent = (variationId: string, who: Who = {}) => {
  const req = http.post('/checkout/intent');
  if (who.auth) req.set('Authorization', who.auth);
  return req.send({
    quote: cart(variationId, who.code),
    email: who.email ?? 'guest@example.com',
    billing: address,
    shipping: address,
    ...(who.holdToken ? { holdToken: who.holdToken } : {}),
  });
};
const pay = (orderId: number) =>
  http
    .post('/square/payments')
    .send({ orderId, email: 'guest@example.com', sourceId: 'cnon:card' });
const addCode = (code: string) =>
  pglite.query(
    "insert into public.discount_codes (code, kind, value, max_uses) values ($1, 'amount', 500, 1)",
    [code],
  );
const usesOf = async (code: string) =>
  Number(
    (await pglite.query<any>('select uses from public.discount_codes where code = $1', [code]))
      .rows[0].uses,
  );
const status = async (id: number) =>
  (await pglite.query<any>('select status from public.orders where id = $1', [id])).rows[0].status;
/** A well-formed token that belongs to no checkout. */
const strangerToken = () => 'B'.repeat(43);

/** Square, faked: every charge answers 503 (it may have gone through), the payment check lists `listed`. */
const squareAnswering = (listed: () => unknown[] = () => []) =>
  mockFetch({
    '/v2/orders': () => ({ order: { id: `SQ-ORDER-${unique()}`, version: 1 } }),
    '/v2/payments': (init) =>
      init?.method === 'GET'
        ? { payments: listed() }
        : new Response(
            JSON.stringify({
              errors: [{ category: 'API_ERROR', code: 'SERVICE_UNAVAILABLE', detail: 'Down.' }],
            }),
            { status: 503, headers: { 'content-type': 'application/json' } },
          ),
    'api.resend.com': () => ({ id: `e-${unique()}` }),
  });

/** The first charge got a Square 503: the order stays pending with its charge asked for and its answer lost. */
const unsureCharge = async (item: string, who: Who) => {
  const first = (await intent(item, who).expect(200)).body;
  const mock = squareAnswering();
  try {
    await pay(first.orderId).expect(502);
  } finally {
    mock.restore();
  }
  return first as { orderId: number; holdToken: string };
};
/** The charge was asked for `minutes` ago (and the order made then, with `made`), so the payment check takes it up. */
const chargedAgo = (id: number, minutes: number, made = false) =>
  pglite.query(
    `update public.orders set provider_metadata = jsonb_set(provider_metadata, '{capture_started_at}',
       to_jsonb(now() - make_interval(mins => $2::int)))${made ? ', created_at = now() - make_interval(mins => $2::int)' : ''}
      where id = $1`,
    [id, minutes],
  );
/** The payment check runs, and Square lists the order's payment as completed (`paid`) or lists nothing. */
const paymentCheck = async (id: number, paid: boolean) => {
  const { total_cents, square_order_id } = (
    await pglite.query<any>(
      'select total_cents, square_order_id from public.orders where id = $1',
      [id],
    )
  ).rows[0];
  const mock = squareAnswering(() =>
    paid
      ? [
          {
            id: `SQ-PAY-${unique()}`,
            status: 'COMPLETED',
            order_id: square_order_id,
            amount_money: { amount: Number(total_cents), currency: 'CAD' },
          },
        ]
      : [],
  );
  try {
    return await recovery.run();
  } finally {
    mock.restore();
  }
};
/** Everything a buyer without the proof is told about this cart: the answer must not change when someone else's payment settles. */
const strangers = async (item: string, code: string, rival: { auth: string }) => {
  const answers = [];
  for (const other of [{ code }, { code, holdToken: strangerToken() }, { code, auth: rival.auth }])
    answers.push((await quote(item, other).expect(200)).body);
  return answers;
};

beforeEach(() =>
  http
    .put('/admin/settings')
    .set('Authorization', owner.auth)
    .send({ payment_provider: 'square' })
    .expect(200),
);

describe('a buyer whose unsure first payment the payment check records as paid', () => {
  it('is told by their own quote that it went through and which order, for a last unit and a single-use code', async () => {
    const buyer = await signUp(pglite, `settled-${unique()}@example.com`);
    const rival = await signUp(pglite, `settled-rival-${unique()}@example.com`);
    for (const [i, who] of ([{}, { auth: buyer.auth }] as Who[]).entries()) {
      const code = `SETTLED-ONCE-${i}`;
      await addCode(code);
      const { variationId: item, name } = await oneOff(1);
      const first = await unsureCharge(item, { ...who, code });
      // a guest proves it with the tab's token; a signed-in buyer with the account alone
      const proof: Who = who.auth ? { auth: who.auth, code } : { code, holdToken: first.holdToken };
      expect((await quote(item, proof).expect(200)).body.paymentChecking).toContain(
        "Please don't pay again yet",
      );
      // what everyone else is told before the payment check
      const before = await strangers(item, code, rival);

      await chargedAgo(first.orderId, 6);
      expect((await paymentCheck(first.orderId, true)).recovered).toBe(1);
      expect(await status(first.orderId)).toBe('paid');
      expect(await usesOf(code)).toBe(1);

      const mine = (await quote(item, proof).expect(200)).body;
      expect(mine.paymentChecking).toBeNull();
      expect(mine.paymentSettled).toEqual({
        orderId: first.orderId,
        paid: true,
        status: 'paid',
        items: [{ variationId: item, quantity: 1 }],
      });
      // the unit and the code went to their own order: named as theirs, never "sold out" or "used up"
      expect(mine.warnings).toEqual([
        {
          variationId: item,
          code: 'OUT_OF_STOCK',
          message: `You bought ${name}: it's in your order #${first.orderId}.`,
        },
      ]);
      expect(mine.discount).toBeNull();
      expect(mine.discountMessage).toBe(`That code was used on your order #${first.orderId}.`);

      // without the proof, with a made-up token, with another buyer's account: exactly today's answer, and nothing of this order
      const after = await strangers(item, code, rival);
      for (const theirs of after) {
        expect(theirs.paymentSettled).toBeNull();
        expect(theirs.paymentChecking).toBeNull();
        expect(theirs.warnings).toEqual([
          { variationId: item, code: 'OUT_OF_STOCK', message: `${name} is sold out.` },
        ]);
        expect(theirs.discountMessage).toBe('That code has been used up.');
        expect(JSON.stringify(theirs)).not.toContain('your order');
      }
      // and nothing about them changed with the settling: the same answer as before it
      expect(after).toEqual(before);
      // the paid order is never superseded or charged again: a new checkout is refused the unit as before
      await intent(item, { ...proof, email: 'guest@example.com' }).expect(409);
      expect(await status(first.orderId)).toBe('paid');
    }
  });

  it('is told the same when the payment is recorded late, on a checkout staff had already cancelled', async () => {
    const buyer = await signUp(pglite, `late-${unique()}@example.com`);
    const rival = await signUp(pglite, `late-rival-${unique()}@example.com`);
    for (const [i, who] of ([{}, { auth: buyer.auth }] as Who[]).entries()) {
      const code = `SETTLED-LATE-${i}`;
      await addCode(code);
      const { variationId: item, name } = await oneOff(1);
      const first = await unsureCharge(item, { ...who, code });
      const proof: Who = who.auth ? { auth: who.auth, code } : { code, holdToken: first.holdToken };
      await chargedAgo(first.orderId, 31, true);
      // the hold keeps an unsure charge (orders/unsure-charge.ts); staff cancel it by hand once it is on the stuck-payment alert
      await shop.app.get(OrdersService).expireStale();
      expect(await status(first.orderId)).toBe('pending');
      expect(await shop.app.get(OrdersService).cancelUnpaid(first.orderId, 'staff')).toEqual({
        cancelled: true,
      });
      expect(await status(first.orderId)).toBe('cancelled');
      // cancelled while its charge was unsure: nobody knows yet, so nothing is said either way
      expect((await quote(item, proof).expect(200)).body.paymentSettled).toBeNull();
      const before = await strangers(item, code, rival);

      expect((await paymentCheck(first.orderId, true)).recovered).toBe(1);
      expect(await status(first.orderId)).toBe('paid');
      const mine = (await quote(item, proof).expect(200)).body;
      // paid after the cancel: the shop checks its units before it ships (the receipt says so), and the open checkout is told so
      expect(mine.paymentSettled).toEqual({
        orderId: first.orderId,
        paid: true,
        status: 'paid',
        items: [{ variationId: item, quantity: 1 }],
        afterCancel: true,
      });
      expect(mine.warnings.map((w: any) => w.message)).toEqual([
        `You bought ${name}: it's in your order #${first.orderId}.`,
      ]);
      expect(mine.discountMessage).toBe(`That code was used on your order #${first.orderId}.`);
      const after = await strangers(item, code, rival);
      for (const theirs of after) {
        expect(theirs.paymentSettled).toBeNull();
        expect(theirs.warnings.map((w: any) => w.message)).toEqual([`${name} is sold out.`]);
        expect(theirs.discountMessage).toBe('That code has been used up.');
      }
      // before the late payment the unit was free and the code's use given back; now both are taken, for everyone else as before
      expect(before.every((b) => b.warnings.length === 0 && b.discount?.code === code)).toBe(true);
    }
  });
});

describe('a buyer whose unsure first payment the payment check finds was never made', () => {
  it('is told it did not go through, and keeps the unit and the code; nobody else is told anything', async () => {
    const rival = await signUp(pglite, `unpaid-rival-${unique()}@example.com`);
    const code = 'SETTLED-UNPAID';
    await addCode(code);
    const { variationId: item } = await oneOff(1);
    const first = await unsureCharge(item, { code });
    const proof = { code, holdToken: first.holdToken };
    await chargedAgo(first.orderId, 6);
    expect((await paymentCheck(first.orderId, false)).released).toBe(1);
    expect(await status(first.orderId)).toBe('cancelled');

    const mine = (await quote(item, proof).expect(200)).body;
    expect(mine.paymentChecking).toBeNull();
    expect(mine.paymentSettled).toEqual({
      orderId: first.orderId,
      paid: false,
      status: 'cancelled',
      items: [{ variationId: item, quantity: 1 }],
    });
    expect(mine.warnings).toEqual([]);
    expect(mine.discount).toMatchObject({ code });
    for (const theirs of await strangers(item, code, rival))
      expect(theirs.paymentSettled).toBeNull();

    // a day later it is old news
    await pglite.query(
      "update public.order_events set created_at = now() - interval '25 hours' where order_id = $1",
      [first.orderId],
    );
    expect((await quote(item, proof).expect(200)).body.paymentSettled).toBeNull();
    // and paying now gives one paid order
    await intent(item, proof).expect(200);
  });
});

describe('orders that are not news', () => {
  it('an ordinary earlier purchase, and a recovered one more than a day old, are never reported', async () => {
    const buyer = await signUp(pglite, `ordinary-${unique()}@example.com`);
    const { variationId: item } = await oneOff(3);
    // bought the ordinary way: its own answer said so
    const bought = (await intent(item, { auth: buyer.auth }).expect(200)).body;
    const mock = mockFetch({
      '/v2/orders': () => ({ order: { id: `SQ-ORDER-${unique()}`, version: 1 } }),
      '/v2/payments': () => ({
        payment: { id: `SQ-PAY-${unique()}`, status: 'COMPLETED', receipt_url: 'https://sq/r' },
      }),
      'api.resend.com': () => ({ id: `e-${unique()}` }),
    });
    try {
      await pay(bought.orderId).expect(200);
    } finally {
      mock.restore();
    }
    expect((await quote(item, { auth: buyer.auth }).expect(200)).body.paymentSettled).toBeNull();

    // recovered by the payment check, but more than a day ago
    const late = await unsureCharge(item, { auth: buyer.auth });
    await chargedAgo(late.orderId, 6);
    expect((await paymentCheck(late.orderId, true)).recovered).toBe(1);
    expect((await quote(item, { auth: buyer.auth }).expect(200)).body.paymentSettled).toMatchObject(
      {
        orderId: late.orderId,
        paid: true,
      },
    );
    await pglite.query(
      "update public.orders set paid_at = now() - interval '25 hours' where id = $1",
      [late.orderId],
    );
    expect((await quote(item, { auth: buyer.auth }).expect(200)).body.paymentSettled).toBeNull();
  });
});

describe('an older settled order never answers for a payment that is still unknown', () => {
  /** Square, faked: every charge is a certain refusal (402), so the order is cancelled as payment_failed. */
  const declined = async (orderId: number) => {
    const mock = mockFetch({
      '/v2/orders': () => ({ order: { id: `SQ-ORDER-${unique()}`, version: 1 } }),
      '/v2/payments': () =>
        new Response(
          JSON.stringify({
            errors: [{ category: 'PAYMENT_METHOD_ERROR', code: 'GENERIC_DECLINE', detail: 'No.' }],
          }),
          { status: 402, headers: { 'content-type': 'application/json' } },
        ),
      'api.resend.com': () => ({ id: `e-${unique()}` }),
    });
    try {
      await pay(orderId).expect(402);
    } finally {
      mock.restore();
    }
  };
  /**
   * The order is let go while its charge is still unsure: the hold keeps it (orders/unsure-charge.ts), so staff cancel it by hand
   * once it is on the stuck-payment alert.
   */
  const letGoUnsure = async (id: number) => {
    await chargedAgo(id, 31, true);
    await shop.app.get(OrdersService).expireStale();
    expect(await status(id)).toBe('pending');
    expect(await shop.app.get(OrdersService).cancelUnpaid(id, 'staff')).toEqual({
      cancelled: true,
    });
    expect(await status(id)).toBe('cancelled');
  };

  it('a card declined earlier is not reported as the outcome of a later unsure charge', async () => {
    const buyer = await signUp(pglite, `older-declined-${unique()}@example.com`);
    for (const signedIn of [false, true]) {
      const { variationId: item } = await oneOff(2);
      const who: Who = signedIn ? { auth: buyer.auth } : {};
      const a = (await intent(item, who).expect(200)).body;
      await declined(a.orderId);
      expect(await status(a.orderId)).toBe('cancelled');
      const proofA: Who = signedIn ? who : { holdToken: a.holdToken };
      // the declined card on its own is news for the tab that waited on it
      expect((await quote(item, proofA).expect(200)).body.paymentSettled).toMatchObject({
        orderId: a.orderId,
        paid: false,
      });
      const b = await unsureCharge(item, proofA);
      const proof: Who = signedIn ? who : { holdToken: b.holdToken };
      await letGoUnsure(b.orderId);
      const q = (await quote(item, proof).expect(200)).body;
      expect(q.paymentChecking).toBeNull();
      // B's payment is still unknown: nothing is said, rather than A's "didn't go through"
      expect(q.paymentSettled).toBeNull();
    }
  });

  it('an older purchase the payment check recorded is not reported for a later unsure charge with the same code', async () => {
    const buyer = await signUp(pglite, `older-paid-${unique()}@example.com`);
    for (const signedIn of [false, true]) {
      const code = `SETTLED-MANY-${signedIn ? 'S' : 'G'}`;
      await pglite.query(
        "insert into public.discount_codes (code, kind, value, max_uses) values ($1, 'amount', 500, 10)",
        [code],
      );
      const { variationId: first } = await oneOff(1);
      const { variationId: second } = await oneOff(1);
      const who: Who = signedIn ? { auth: buyer.auth, code } : { code };
      const a = await unsureCharge(first, who);
      await chargedAgo(a.orderId, 6);
      expect((await paymentCheck(a.orderId, true)).recovered).toBe(1);
      const proofA: Who = signedIn ? who : { code, holdToken: a.holdToken };
      expect((await quote(second, proofA).expect(200)).body.paymentSettled).toMatchObject({
        orderId: a.orderId,
        paid: true,
      });
      const b = await unsureCharge(second, proofA);
      const proof: Who = signedIn ? who : { code, holdToken: b.holdToken };
      await letGoUnsure(b.orderId);
      const q = (await quote(second, proof).expect(200)).body;
      expect(q.paymentChecking).toBeNull();
      // B's payment is still unknown: A's confirmation is never shown for it
      expect(q.paymentSettled).toBeNull();
    }
  });
});

describe('a buyer who asks about one order by its number', () => {
  const about = async (item: string, who: Who) =>
    (await quote(item, who).expect(200)).body.aboutOrder;
  /** Everything that happened to the order happened two days ago. */
  const longAgo = async (id: number) => {
    await pglite.query(
      `update public.orders set created_at = created_at - interval '2 days', paid_at = paid_at - interval '2 days',
              provider_metadata = provider_metadata - 'payment_recorded_at' where id = $1`,
      [id],
    );
    await pglite.query(
      "update public.order_events set created_at = created_at - interval '2 days' where order_id = $1",
      [id],
    );
  };
  const cancelByStaff = async (id: number) => {
    await chargedAgo(id, 31);
    expect(await shop.app.get(OrdersService).cancelUnpaid(id, 'staff')).toEqual({
      cancelled: true,
    });
  };

  it('is told how it ended, however long ago and whatever they ordered since', async () => {
    const buyer = await signUp(pglite, `named-${unique()}@example.com`);
    for (const who of [{}, { auth: buyer.auth }] as Who[]) {
      const { variationId: item } = await oneOff(5);
      const first = await unsureCharge(item, who);
      const named: Who = { holdToken: first.holdToken, ...who, aboutOrder: first.orderId };
      const order = { orderId: first.orderId, items: [{ variationId: item, quantity: 1 }] };
      expect(await about(item, named)).toEqual({ ...order, state: 'checking', status: 'pending' });

      await chargedAgo(first.orderId, 6);
      expect((await paymentCheck(first.orderId, true)).recovered).toBe(1);
      await longAgo(first.orderId);
      const later = await unsureCharge(item, { auth: buyer.auth });
      const told = (await quote(item, named).expect(200)).body;
      expect(told.paymentSettled).toBeNull(); // what a quote says by itself is only news, and only of the latest
      expect(told.aboutOrder).toEqual({ ...order, state: 'paid', status: 'paid' });
      expect(await about(item, { auth: buyer.auth, aboutOrder: later.orderId })).toMatchObject({
        orderId: later.orderId,
        state: 'checking',
      });

      await pglite.query("update public.orders set status = 'refunded' where id = $1", [
        first.orderId,
      ]);
      expect(await about(item, named)).toEqual({ ...order, state: 'refunded', status: 'refunded' });
      await cancelByStaff(later.orderId); // leaves nothing of this account being checked for the next round
    }
  });

  it('is told that nothing was taken only once that is certain', async () => {
    const { variationId: item } = await oneOff(9);
    const none = { state: 'unpaid', status: 'cancelled' };

    // the provider says it took nothing
    const checked = await unsureCharge(item, {});
    const aboutChecked = { holdToken: checked.holdToken, aboutOrder: checked.orderId };
    await chargedAgo(checked.orderId, 6);
    await paymentCheck(checked.orderId, false);
    await longAgo(checked.orderId);
    expect(await about(item, aboutChecked)).toMatchObject(none);
    // ...and then turns out to hold money for it after all, also once the shop has stopped asking about it
    for (const days of [0, 40]) {
      await pglite.query(
        `update public.orders set provider_metadata = provider_metadata
           || jsonb_build_object('payment_held_since', now() - make_interval(days => $2::int)) where id = $1`,
        [checked.orderId, days],
      );
      expect(await about(item, aboutChecked)).toBeNull();
    }

    // the charge never reached the shop: it still may, until the checkout is let go
    const unasked = (await intent(item).expect(200)).body;
    const aboutUnasked = { holdToken: unasked.holdToken, aboutOrder: unasked.orderId };
    expect(await about(item, aboutUnasked)).toBeNull();
    await pglite.query(
      "update public.orders set created_at = now() - interval '2 hours' where id = $1",
      [unasked.orderId],
    );
    await shop.app.get(OrdersService).expireStale();
    expect(await about(item, aboutUnasked)).toMatchObject(none);
    await pay(unasked.orderId).expect(409); // which can then no longer be charged

    // staff let it go with its charge unanswered: nobody knows
    const unknown = await unsureCharge(item, {});
    await cancelByStaff(unknown.orderId);
    expect(
      await about(item, { holdToken: unknown.holdToken, aboutOrder: unknown.orderId }),
    ).toBeNull();
  });

  it('is told that an order was paid after its cancel', async () => {
    const { variationId: item } = await oneOff(2);
    const first = await unsureCharge(item, {});
    await cancelByStaff(first.orderId);
    expect((await paymentCheck(first.orderId, true)).recovered).toBe(1);
    expect(
      await about(item, { holdToken: first.holdToken, aboutOrder: first.orderId }),
    ).toMatchObject({ state: 'paid', afterCancel: true });
  });

  it('learns nothing without the proof, not even that the order exists', async () => {
    const rival = await signUp(pglite, `named-rival-${unique()}@example.com`);
    const { variationId: item } = await oneOff(5);
    const paid = await unsureCharge(item, {});
    await chargedAgo(paid.orderId, 6);
    expect((await paymentCheck(paid.orderId, true)).recovered).toBe(1);
    const checking = await unsureCharge(item, {});
    const NO_SUCH_ORDER = 999_999_999;
    for (const other of [{}, { holdToken: strangerToken() }, { auth: rival.auth }] as Who[]) {
      const unasked = (await quote(item, other).expect(200)).body;
      expect(unasked).not.toHaveProperty('aboutOrder');
      for (const aboutOrder of [paid.orderId, checking.orderId, NO_SUCH_ORDER])
        expect((await quote(item, { ...other, aboutOrder }).expect(200)).body).toEqual({
          ...unasked,
          aboutOrder: null,
        });
    }
    // the proof of one order says nothing of another
    expect(
      await about(item, { holdToken: checking.holdToken, aboutOrder: paid.orderId }),
    ).toBeNull();
  });
});
