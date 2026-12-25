import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { PaymentRecoveryService } from '../../src/modules/payments/payment-recovery.service.js';
import { mockFetch, seedProduct, signUp } from '../support/harness.js';
import { address, startShop } from '../support/shop.js';

/*
 * A buyer's own unfinished checkout never blocks them (orders/own-hold.ts): a guest proves it with the holdToken their tab got from
 * POST /checkout/intent, a signed-in buyer with their account. Without the proof, or with a wrong one, everything answers as before;
 * an order being charged or paid is never let go; two tabs or two buyers can never both pay for a last unit or a code's last use.
 * Square, PayPal and Resend are faked; each product is used by one test only.
 */
process.env.PAYMENT_RECOVERY_INTERVAL_MINUTES = '0';
const shop = await startShop();
afterAll(() => shop.close());
const { http, pglite, owner } = shop;

const unique = () => Math.random().toString(36).slice(2);
let n = 0;
/** A one-of-a-kind product (or `stock` units). */
const oneOff = async (stock = 1) => {
  const id = `OWN${++n}`;
  await seedProduct(pglite, {
    id,
    name: `One-off ${id}`,
    category: 'Figures',
    priceCents: 5000,
    stock,
  });
  return `${id}_V`;
};
const provider = (name: 'square' | 'paypal') =>
  http
    .put('/admin/settings')
    .set('Authorization', owner.auth)
    .send({ payment_provider: name })
    .expect(200);
const cart = (variationId: string, code?: string) => ({
  items: [{ variationId, quantity: 1 }],
  shippingMethod: 'standard',
  country: 'CA',
  province: 'AB',
  ...(code ? { discountCode: code } : {}),
});
type Who = { email?: string; auth?: string; code?: string; holdToken?: unknown };
const quote = (variationId: string, who: Who = {}) => {
  const req = http.post('/cart/quote');
  if (who.auth) req.set('Authorization', who.auth);
  return req.send({
    ...cart(variationId, who.code),
    ...(who.holdToken !== undefined ? { holdToken: who.holdToken } : {}),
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
    ...(who.holdToken !== undefined ? { holdToken: who.holdToken } : {}),
  });
};
const pay = (orderId: number, email = 'guest@example.com') =>
  http.post('/square/payments').send({ orderId, email, sourceId: 'cnon:card' });
const order = async (id: number) =>
  (
    await pglite.query<any>(
      'select status, discount_cents, provider_metadata from public.orders where id = $1',
      [id],
    )
  ).rows[0];
const events = async (id: number) =>
  (
    await pglite.query<any>(
      'select event_type from public.order_events where order_id = $1 order by id',
      [id],
    )
  ).rows.map((e) => e.event_type);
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
const paidWith = async (code: string) =>
  Number(
    (
      await pglite.query<any>(
        'select count(*)::int as n from public.orders where discount_code = $1 and paid_at is not null',
        [code],
      )
    ).rows[0].n,
  );
const usesOf = async (code: string) =>
  Number(
    (await pglite.query<any>('select uses from public.discount_codes where code = $1', [code]))
      .rows[0].uses,
  );
const addCode = (code: string, maxUses: number) =>
  pglite.query(
    "insert into public.discount_codes (code, kind, value, max_uses) values ($1, 'amount', 500, $2)",
    [code, maxUses],
  );
/** The charge was asked for (as when a payment's outcome is still unknown). */
const chargeStarted = (id: number) =>
  pglite.query(
    `update public.orders set provider_metadata = provider_metadata || jsonb_build_object('capture_started_at', now()) where id = $1`,
    [id],
  );
const warningCodes = (body: any) =>
  (body.warnings ?? body.quote?.warnings ?? []).map((w: any) => w.code);
/** A well-formed token that belongs to no checkout. */
const strangerToken = () => 'A'.repeat(43);

const square = () =>
  mockFetch({
    '/v2/orders': () => ({ order: { id: `SQ-ORDER-${unique()}`, version: 1 } }),
    '/v2/payments': () => ({
      payment: { id: `SQ-PAY-${unique()}`, status: 'COMPLETED', receipt_url: 'https://sq/r' },
    }),
    'api.resend.com': () => ({ id: `e-${unique()}` }),
  });
const charges = (mock: ReturnType<typeof mockFetch>) =>
  mock.calls.filter((c) => c.url.endsWith('/v2/payments'));

beforeEach(() => provider('square'));

describe('a guest with a last-unit item', () => {
  it('gets it back with the proof: the quote shows it, the new checkout supersedes the old one', async () => {
    const item = await oneOff();
    const first = (await intent(item).expect(200)).body;
    expect(first.holdToken).toMatch(/^[A-Za-z0-9_-]{43}$/);

    const again = await quote(item, { holdToken: first.holdToken }).expect(200);
    expect(warningCodes(again.body)).toEqual([]);
    expect(again.body.lines).toHaveLength(1);
    // asking changes nothing
    expect((await order(first.orderId)).status).toBe('pending');
    expect(await events(first.orderId)).toEqual(['created']);

    const second = (await intent(item, { holdToken: first.holdToken }).expect(200)).body;
    // the tab keeps its one token: the new checkout is proven by the token it already holds
    expect(second.holdToken).toBe(first.holdToken);
    expect((await order(first.orderId)).status).toBe('cancelled');
    expect(await events(first.orderId)).toEqual(['created', 'superseded']);

    const mock = square();
    try {
      expect((await pay(second.orderId).expect(200)).body.status).toBe('paid');
    } finally {
      mock.restore();
    }
    expect(await paidFor(item)).toBe(1);
  });

  it('answers exactly as before without the proof or with a wrong one, and the earlier order is untouched', async () => {
    const item = await oneOff();
    const first = (await intent(item).expect(200)).body;
    const plain = (await quote(item).expect(200)).body;
    expect(warningCodes(plain)).toEqual(['OUT_OF_STOCK']);
    for (const wrong of [strangerToken(), 'not-a-token', first.holdToken.slice(1), 42, null]) {
      expect((await quote(item, { holdToken: wrong }).expect(200)).body).toEqual(plain);
      const refused = await intent(item, { holdToken: wrong }).expect(409);
      expect(refused.body.code).toBe('CART_CHANGED');
      expect(warningCodes(refused.body)).toEqual(['OUT_OF_STOCK']);
    }
    // another guest's own proof doesn't reach this order either
    const theirs = (await intent(await oneOff(), { email: 'other@example.com' }).expect(200)).body;
    expect(warningCodes((await quote(item, { holdToken: theirs.holdToken })).body)).toEqual([
      'OUT_OF_STOCK',
    ]);
    await intent(item, { email: 'other@example.com', holdToken: theirs.holdToken }).expect(409);
    expect((await order(first.orderId)).status).toBe('pending');
    expect(await events(first.orderId)).toEqual(['created']);
  });
});

describe('a checkout refused because the cart changed', () => {
  it('leaves the earlier checkout pending and holding its unit', async () => {
    const item = await oneOff();
    const code = `GONE-${unique().toUpperCase()}`;
    await addCode(code, 5);
    const first = (await intent(item, { code }).expect(200)).body;
    // the code stops working, so the next checkout is refused with the new totals
    await pglite.query('update public.discount_codes set max_uses = 1, uses = 1 where code = $1', [
      code,
    ]);
    const refused = await intent(item, { code, holdToken: first.holdToken }).expect(409);
    expect(refused.body.code).toBe('CART_CHANGED');
    expect((await order(first.orderId)).status).toBe('pending');
    expect(await events(first.orderId)).toEqual(['created']);
    // nobody else can take the unit meanwhile, and the buyer still can
    expect(warningCodes((await quote(item).expect(200)).body)).toEqual(['OUT_OF_STOCK']);
    await intent(item, { email: 'other@example.com' }).expect(409);
    const again = (await intent(item, { holdToken: first.holdToken }).expect(200)).body;
    expect(await events(first.orderId)).toEqual(['created', 'superseded']);
    expect((await order(again.orderId)).status).toBe('pending');
  });
});

describe('an answer that never reached the tab', () => {
  it('still lets the tab retry with the token it holds', async () => {
    const item = await oneOff();
    const first = (await intent(item).expect(200)).body;
    // the second checkout is made, but its answer is lost: the tab still holds only the first token
    const lost = (await intent(item, { holdToken: first.holdToken }).expect(200)).body;
    expect(warningCodes((await quote(item, { holdToken: first.holdToken })).body)).toEqual([]);
    const third = (await intent(item, { holdToken: first.holdToken }).expect(200)).body;
    expect(await events(lost.orderId)).toEqual(['created', 'superseded']);
    expect(third.holdToken).toBe(first.holdToken);
  });

  it('never adopts a token the server did not hand out', async () => {
    const made = (await intent(await oneOff(), { holdToken: strangerToken() }).expect(200)).body;
    expect(made.holdToken).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(made.holdToken).not.toBe(strangerToken());
  });
});

describe('a guest with a single-use code', () => {
  it('keeps it on a second attempt with the proof; nobody else gets it, before or after they pay', async () => {
    await addCode('ONCE-OWN-1', 1);
    const item = await oneOff(5);
    const first = (await intent(item, { code: 'ONCE-OWN-1' }).expect(200)).body;

    // a different buyer, while that checkout is live
    const other = await intent(item, { email: 'other@example.com', code: 'ONCE-OWN-1' }).expect(
      409,
    );
    expect(other.body.quote.discount).toBeNull();
    expect(other.body.quote.discountMessage).toBe('That code has been used up.');

    const q = (await quote(item, { code: 'ONCE-OWN-1', holdToken: first.holdToken }).expect(200))
      .body;
    expect(q.discount).toMatchObject({ code: 'ONCE-OWN-1' });
    const second = (
      await intent(item, { code: 'ONCE-OWN-1', holdToken: first.holdToken }).expect(200)
    ).body;
    expect(await events(first.orderId)).toEqual(['created', 'superseded']);
    expect((await order(second.orderId)).discount_cents).toBe(500);

    const mock = square();
    try {
      await pay(second.orderId).expect(200);
    } finally {
      mock.restore();
    }
    expect(await usesOf('ONCE-OWN-1')).toBe(1);
    const late = await intent(item, { email: 'other@example.com', code: 'ONCE-OWN-1' }).expect(409);
    expect(late.body.quote.discountMessage).toBe('That code has been used up.');
    // nor the same guest again: their proof only ever reaches an unpaid checkout
    const mine = await intent(item, { code: 'ONCE-OWN-1', holdToken: second.holdToken }).expect(
      409,
    );
    expect(mine.body.quote.discount).toBeNull();
    expect((await order(second.orderId)).status).toBe('paid');
    expect(await paidWith('ONCE-OWN-1')).toBe(1);
  });
});

describe('a signed-in buyer', () => {
  it('sees their own held item in the quote, and the new checkout supersedes the old one', async () => {
    const buyer = await signUp(pglite, `buyer-${unique()}@example.com`);
    const someone = await signUp(pglite, `someone-${unique()}@example.com`);
    const item = await oneOff();
    const first = (await intent(item, { auth: buyer.auth }).expect(200)).body;

    expect(warningCodes((await quote(item, { auth: buyer.auth }).expect(200)).body)).toEqual([]);
    expect(warningCodes((await quote(item, { auth: someone.auth }).expect(200)).body)).toEqual([
      'OUT_OF_STOCK',
    ]);
    // nobody signed in and no token: as before
    expect(warningCodes((await quote(item).expect(200)).body)).toEqual(['OUT_OF_STOCK']);
    expect((await order(first.orderId)).status).toBe('pending');

    await intent(item, { auth: buyer.auth }).expect(200);
    expect(await events(first.orderId)).toEqual(['created', 'superseded']);
  });
});

describe('orders that are never let go', () => {
  it('an order whose charge was asked for keeps its hold against its own proof and its own account', async () => {
    const buyer = await signUp(pglite, `charging-${unique()}@example.com`);
    for (const who of [{}, { auth: buyer.auth }] as Who[]) {
      const item = await oneOff();
      const first = (await intent(item, who).expect(200)).body;
      await chargeStarted(first.orderId);
      const proof = { ...who, holdToken: first.holdToken };
      // its unit is still held, for everyone: the buyer's own quote says it is being checked instead of sold
      const mine = (await quote(item, proof).expect(200)).body;
      expect(warningCodes(mine)).toEqual([]);
      expect(mine.paymentChecking).toContain("Please don't pay again yet");
      expect(warningCodes((await quote(item).expect(200)).body)).toEqual(['OUT_OF_STOCK']);
      // its money may still arrive: a second checkout for it is refused as still being checked (see the next describe)
      expect((await intent(item, proof).expect(504)).body.code).toBe('PAYMENT_UNCONFIRMED');
      expect((await order(first.orderId)).status).toBe('pending');
      expect(await events(first.orderId)).toEqual(['created']);
    }
  });

  it('a paid order is never superseded through its proof or its account', async () => {
    const buyer = await signUp(pglite, `paid-${unique()}@example.com`);
    for (const who of [{}, { auth: buyer.auth }] as Who[]) {
      const item = await oneOff(2);
      const first = (await intent(item, who).expect(200)).body;
      const mock = square();
      try {
        await pay(first.orderId, 'guest@example.com').expect(200);
      } finally {
        mock.restore();
      }
      const second = (await intent(item, { ...who, holdToken: first.holdToken }).expect(200)).body;
      expect((await order(first.orderId)).status).toBe('paid');
      expect(await events(first.orderId)).not.toContain('superseded');
      expect(second.orderId).not.toBe(first.orderId);
    }
  });

  it('a payment for a superseded checkout is refused before any money moves (Square and PayPal)', async () => {
    const item = await oneOff();
    const first = (await intent(item).expect(200)).body;
    const second = (await intent(item, { holdToken: first.holdToken }).expect(200)).body;
    const mock = square();
    try {
      const refused = await pay(first.orderId).expect(409);
      expect(refused.body.code).toBe('ORDER_EXPIRED');
      expect(charges(mock)).toHaveLength(0);
      await pay(second.orderId).expect(200);
    } finally {
      mock.restore();
    }

    await provider('paypal');
    const pp = await oneOff();
    let captures = 0;
    const paypal = mockFetch({
      '/v1/oauth2/token': () => ({ access_token: 'tok' }),
      '/capture': () => {
        captures++;
        return {
          status: 'COMPLETED',
          purchase_units: [
            { payments: { captures: [{ id: `CAP-${unique()}`, status: 'COMPLETED' }] } },
          ],
          links: [],
        };
      },
      '/v2/checkout/orders': (init) =>
        init?.method === 'GET' ? { status: 'APPROVED' } : { id: `PP-${unique()}` },
      'api.resend.com': () => ({ id: `e-${unique()}` }),
    });
    try {
      const a = (await intent(pp).expect(200)).body;
      expect(a.paypalOrderId).toBeTruthy();
      // the PayPal order id is added to the order, never in place of its proof
      expect((await order(a.orderId)).provider_metadata).toMatchObject({
        paypal_order_id: a.paypalOrderId,
        hold_token_hash: expect.stringMatching(/^[0-9a-f]{64}$/),
      });
      const b = (await intent(pp, { holdToken: a.holdToken }).expect(200)).body;
      expect(await events(a.orderId)).toEqual(['created', 'superseded']);
      // the buyer approves in the first PayPal window anyway
      const late = await http
        .post('/paypal/capture')
        .send({ paypalOrderId: a.paypalOrderId })
        .expect(409);
      expect(late.body).toMatchObject({ code: 'ORDER_EXPIRED' });
      expect(late.body.error).toBe('This checkout expired. Please check out again.');
      expect(captures).toBe(0);
      expect(
        (await http.post('/paypal/capture').send({ paypalOrderId: b.paypalOrderId }).expect(200))
          .body.status,
      ).toBe('paid');
      expect(captures).toBe(1);
    } finally {
      paypal.restore();
    }
  });
});

describe('a payment whose outcome Square left unsure', () => {
  /** Square answers the charge with an error of this status: the charge may still have gone through. */
  const answer = (status: number, code: string, category: string) => () =>
    new Response(JSON.stringify({ errors: [{ category, code, detail: 'Refused.' }] }), {
      status,
      headers: { 'content-type': 'application/json' },
    });
  /** Square, faked: `charge` answers each payment, `list` the payments the payment check lists. */
  const squareAnswering = (
    charge: () => unknown,
    list: () => unknown = () => ({ payments: [] }),
  ) => {
    const mock = mockFetch({
      '/v2/orders': () => ({ order: { id: `SQ-ORDER-${unique()}`, version: 1 } }),
      '/v2/payments': (init) => (init?.method === 'GET' ? list() : charge()),
      'api.resend.com': () => ({ id: `e-${unique()}` }),
    });
    return { ...mock, charges: () => charges(mock).length };
  };
  const ordersFor = async (variationId: string) =>
    Number(
      (
        await pglite.query<any>(
          'select count(distinct order_id)::int as n from public.order_items where square_variation_id = $1',
          [variationId],
        )
      ).rows[0].n,
    );
  const recovery = shop.app.get(PaymentRecoveryService);

  const unsure: [string, () => Response][] = [
    ['a 503', answer(503, 'SERVICE_UNAVAILABLE', 'API_ERROR')],
    ['a 409', answer(409, 'CONFLICT', 'INVALID_REQUEST_ERROR')],
    ['a 429', answer(429, 'RATE_LIMITED', 'RATE_LIMIT_ERROR')],
  ];
  for (const [what, charge] of unsure)
    it(`after ${what}, Pay again is told the payment is still being checked, never charges twice, and the check settles it`, async () => {
      const buyer = await signUp(pglite, `unsure-${unique()}@example.com`);
      for (const who of [{}, { auth: buyer.auth }] as Who[]) {
        const item = await oneOff(2); // a second unit, so only the earlier charge can stop a second checkout
        const first = (await intent(item, who).expect(200)).body;
        const mock = squareAnswering(charge);
        try {
          await pay(first.orderId).expect(502);
          const proof = { ...who, holdToken: first.holdToken };
          // Pay again on the website: a fresh quote, then a new checkout with the tab's proof
          await quote(item, proof).expect(200);
          const again = await intent(item, proof).expect(504);
          expect(again.body.code).toBe('PAYMENT_UNCONFIRMED');
          expect(again.body.error).toContain("Please don't pay again yet");
          expect(await ordersFor(item)).toBe(1); // no second order, so no second charge
          expect(mock.charges()).toBe(1);
        } finally {
          mock.restore();
        }
        // never superseded, still pending and holding its unit, with no answer recorded
        const row = await order(first.orderId);
        expect(row.status).toBe('pending');
        expect(row.provider_metadata.capture_started_at).toBeTruthy();
        expect(row.provider_metadata.capture_answered_for).toBeUndefined();
        expect(await events(first.orderId)).toEqual(['created']);

        // the payment check finds the charge went through, and records the order paid once
        const { total_cents, square_order_id } = (
          await pglite.query<any>(
            'select total_cents, square_order_id from public.orders where id = $1',
            [first.orderId],
          )
        ).rows[0];
        await pglite.query(
          `update public.orders set provider_metadata = jsonb_set(provider_metadata, '{capture_started_at}',
             to_jsonb(now() - interval '6 minutes')) where id = $1`,
          [first.orderId],
        );
        const settle = squareAnswering(charge, () => ({
          payments: [
            {
              id: `SQ-PAY-${unique()}`,
              status: 'COMPLETED',
              order_id: square_order_id,
              amount_money: { amount: Number(total_cents), currency: 'CAD' },
            },
          ],
        }));
        try {
          expect((await recovery.run()).recovered).toBe(1);
        } finally {
          settle.restore();
        }
        expect((await order(first.orderId)).status).toBe('paid');
        expect(await paidFor(item)).toBe(1);
        // settled: a tab that has not heard is told instead of charged again; once it has, the buyer may buy the other unit
        const told = await intent(item, { ...who, holdToken: first.holdToken }).expect(409);
        expect(told.body.quote.paymentSettled).toMatchObject({
          orderId: first.orderId,
          paid: true,
        });
        await intent(item, who).expect(200);
      }
    });

  it("after a 503 on the last unit with a single-use code, the buyer's own quote says it is being checked, never sold or used up", async () => {
    const buyer = await signUp(pglite, `last-unit-${unique()}@example.com`);
    const rival = await signUp(pglite, `last-rival-${unique()}@example.com`);
    for (const [i, who] of ([{}, { auth: buyer.auth }] as Who[]).entries()) {
      const code = `ONCE-LAST-${i}`;
      await addCode(code, 1);
      const item = await oneOff(1);
      const first = (await intent(item, { ...who, code }).expect(200)).body;
      const mock = squareAnswering(answer(503, 'SERVICE_UNAVAILABLE', 'API_ERROR'));
      try {
        await pay(first.orderId).expect(502);
        expect((await order(first.orderId)).provider_metadata.code_claimed).toBe(true);
        expect(await usesOf(code)).toBe(1);
        const proof = { ...who, code, holdToken: first.holdToken };
        // Pay again on the website: the quote first, then (were it to go ahead) the new checkout
        const mine = (await quote(item, proof).expect(200)).body;
        expect(mine.paymentChecking).toContain("Please don't pay again yet");
        expect(warningCodes(mine)).toEqual([]);
        expect(mine.discount).toMatchObject({ code });
        expect(mine.discountMessage).toBeNull();
        expect((await intent(item, proof).expect(504)).body.code).toBe('PAYMENT_UNCONFIRMED');
        expect(mock.charges()).toBe(1);
        // everyone else is still refused the unit and the code, and is told nothing about another's payment
        for (const other of [
          { code },
          { code, holdToken: strangerToken() },
          { code, auth: rival.auth },
        ] as Who[]) {
          const theirs = (await quote(item, other).expect(200)).body;
          expect(theirs.paymentChecking).toBeNull();
          expect(warningCodes(theirs)).toEqual(['OUT_OF_STOCK']);
          expect(theirs.discountMessage).toBe('That code has been used up.');
          const refused = await intent(item, { ...other, email: 'rival@example.com' }).expect(409);
          expect(warningCodes(refused.body)).toEqual(['OUT_OF_STOCK']);
          expect(refused.body.quote.discountMessage).toBe('That code has been used up.');
        }
      } finally {
        mock.restore();
      }
      expect((await order(first.orderId)).status).toBe('pending');
      expect(await events(first.orderId)).toEqual(['created']);
      expect(await usesOf(code)).toBe(1);
    }
  });

  it('after a final 400 (no payment for certain), a new checkout is not held up', async () => {
    const item = await oneOff(2);
    const first = (await intent(item).expect(200)).body;
    const mock = squareAnswering(answer(400, 'INVALID_VALUE', 'INVALID_REQUEST_ERROR'));
    try {
      expect((await pay(first.orderId).expect(402)).body.code).toBe('PAYMENT_DECLINED');
    } finally {
      mock.restore();
    }
    await intent(item, { holdToken: first.holdToken }).expect(200);
  });
});

describe('other buyers while one checkout is live and unpaid', () => {
  it('a different guest and a different signed-in buyer are refused the last unit and the single-use code', async () => {
    await addCode('ONCE-OTHERS', 1);
    const holder = await signUp(pglite, `holder-${unique()}@example.com`);
    const otherBuyer = await signUp(pglite, `rival-${unique()}@example.com`);
    const item = await oneOff();
    const coded = await oneOff(5);
    const unit = (await intent(item, { auth: holder.auth }).expect(200)).body;
    await intent(coded, { auth: holder.auth, code: 'ONCE-OTHERS' }).expect(200);
    // another guest's own valid proof, from a checkout of their own
    const theirs = (await intent(await oneOff(), { email: 'rival@example.com' }).expect(200)).body;
    const others: Who[] = [
      { email: 'rival@example.com' },
      { email: 'rival@example.com', holdToken: theirs.holdToken },
      { auth: otherBuyer.auth, email: 'rival2@example.com' },
      { auth: otherBuyer.auth, email: 'rival2@example.com', holdToken: theirs.holdToken },
    ];
    for (const who of others) {
      expect(warningCodes((await quote(item, who).expect(200)).body)).toEqual(['OUT_OF_STOCK']);
      const stock = await intent(item, who).expect(409);
      expect(stock.body.code).toBe('CART_CHANGED');
      expect(warningCodes(stock.body)).toEqual(['OUT_OF_STOCK']);
      const code = await intent(coded, { ...who, code: 'ONCE-OTHERS' }).expect(409);
      expect(code.body.quote.discount).toBeNull();
      expect(code.body.quote.discountMessage).toBe('That code has been used up.');
    }
    expect((await order(unit.orderId)).status).toBe('pending');
    expect(await events(unit.orderId)).toEqual(['created']);
  });
});

describe('two tabs of one guest racing to pay', () => {
  /** Tab A's checkout is unpaid; tab B (a copy of it, with its token) checks out again while tab A pays. */
  const race = async (item: string, code?: string) => {
    const a = (await intent(item, { code }).expect(200)).body;
    const mock = square();
    try {
      const [paidA, b] = await Promise.all([
        pay(a.orderId),
        intent(item, { code, holdToken: a.holdToken }),
      ]);
      const paidB = b.status === 200 ? await pay(b.body.orderId) : null;
      return { paidA: paidA.status, intentB: b.status, paidB: paidB?.status ?? null };
    } finally {
      mock.restore();
    }
  };

  it('ends with exactly one paid order for one last unit', async () => {
    for (let i = 0; i < 3; i++) {
      const item = await oneOff();
      const outcome = await race(item);
      expect(await paidFor(item)).toBe(1);
      expect([outcome.paidA, outcome.paidB].filter((s) => s === 200)).toHaveLength(1);
    }
  });

  it('ends with exactly one paid order for one single-use code', async () => {
    for (let i = 0; i < 3; i++) {
      const code = `ONCE-RACE-${i}`;
      await addCode(code, 1);
      await race(await oneOff(5), code);
      expect(await paidWith(code)).toBe(1);
      expect(await usesOf(code)).toBe(1);
    }
  });
});

describe('the proof stays with the tab', () => {
  it('is in no answer about the order and in no email', async () => {
    const item = await oneOff();
    const first = (await intent(item, { email: 'secret@example.com' }).expect(200)).body;
    const second = (
      await intent(item, { email: 'secret@example.com', holdToken: first.holdToken }).expect(200)
    ).body;
    const mock = square();
    try {
      await pay(second.orderId, 'secret@example.com').expect(200);
      await new Promise((r) => setTimeout(r, 50));
      const answers = [
        await http
          .get('/orders/confirmation')
          .query({ order: second.orderId, email: 'secret@example.com' })
          .expect(200),
        await http
          .get('/orders/lookup')
          .query({ order: second.orderId, email: 'secret@example.com' })
          .expect(200),
        await http
          .get('/orders/lookup')
          .query({ order: first.orderId, email: 'secret@example.com' })
          .expect(404), // superseded before it was paid: not an order to its buyer
        await http
          .get(`/admin/orders/${second.orderId}`)
          .set('Authorization', owner.auth)
          .expect(200),
        await http
          .get(`/admin/orders/${first.orderId}`)
          .set('Authorization', owner.auth)
          .expect(200),
        await http.get('/admin/orders').set('Authorization', owner.auth).expect(200),
      ].map((r) => JSON.stringify(r.body));
      const sent = JSON.stringify(mock.calls.map((c) => c.body));
      for (const token of [first.holdToken, second.holdToken]) {
        for (const answer of answers) expect(answer).not.toContain(token);
        expect(sent).not.toContain(token);
      }
      // nor its hash: staff have no use for it
      for (const answer of answers) expect(answer).not.toContain('hold_token_hash');
    } finally {
      mock.restore();
    }
  });
});
