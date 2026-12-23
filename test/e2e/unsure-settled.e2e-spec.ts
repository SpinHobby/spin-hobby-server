import { afterAll, afterEach, beforeEach, describe, expect, it } from 'vitest';
import { OrdersService } from '../../src/modules/orders/orders.service.js';
import { PaymentRecoveryService } from '../../src/modules/payments/payment-recovery.service.js';
import { mockFetch, seedProduct, signUp } from '../support/harness.js';
import { address, startShop } from '../support/shop.js';

/*
 * The seam between the unsure-charge rule (orders/unsure-charge.ts: an order whose charge is unsure keeps its unit, its code and the
 * buyer's guard past the 30-minute hold, until the provider answers) and the buyer's own quote saying how that payment ended
 * (QuoteService.ownSettled). Both read the one rule, CHARGE_UNSURE, and the one test of which own orders a quote is about
 * (OWN_ORDER_ABOUT), so with the clock past the hold the buyer who proves the order is theirs is told: still being checked, then
 * that it went through (with the order) or that it didn't (and the unit and the code are theirs to pay for). Anyone else is told
 * exactly what they are told without these answers. Square and Resend are faked; each product is used by one test only.
 */
process.env.PAYMENT_RECOVERY_INTERVAL_MINUTES = '0'; // the payment check is run by hand here
const shop = await startShop();
afterAll(() => shop.close());
const { http, pglite, owner } = shop;
const recovery = shop.app.get(PaymentRecoveryService);
const orders = shop.app.get(OrdersService);

const unique = () => Math.random().toString(36).slice(2);
let n = 0;
const oneOff = async () => {
  const id = `USET${++n}`;
  await seedProduct(pglite, {
    id,
    name: `Unsure settled ${id}`,
    category: 'Figures',
    priceCents: 5000,
    stock: 1,
  });
  return { variationId: `${id}_V`, name: `Unsure settled ${id}` };
};
type Who = {
  email?: string;
  auth?: string;
  code?: string;
  holdToken?: string;
  pickup?: boolean;
};
const cart = (variationId: string, { code, pickup }: Who) => ({
  items: [{ variationId, quantity: 1 }],
  shippingMethod: 'standard',
  country: 'CA',
  province: 'AB',
  ...(code ? { discountCode: code } : {}),
  ...(pickup ? { delivery: 'pickup' } : {}),
});
const quote = (variationId: string, who: Who = {}) => {
  const req = http.post('/cart/quote');
  if (who.auth) req.set('Authorization', who.auth);
  return req.send({
    ...cart(variationId, who),
    ...(who.holdToken ? { holdToken: who.holdToken } : {}),
  });
};
const intent = (variationId: string, who: Who = {}) => {
  const req = http.post('/checkout/intent');
  if (who.auth) req.set('Authorization', who.auth);
  return req.send({
    quote: cart(variationId, who),
    email: who.email ?? 'guest@example.com',
    billing: address,
    // a pickup order needs a phone number to reach whoever collects it
    shipping: who.pickup ? { ...address, phone: '+1 403-555-0100' } : address,
    ...(who.holdToken ? { holdToken: who.holdToken } : {}),
  });
};
const pay = (orderId: number) =>
  http
    .post('/square/payments')
    .send({ orderId, email: 'guest@example.com', sourceId: 'cnon:card' });
const addCode = (code: string, maxUses: number | null) =>
  pglite.query(
    "insert into public.discount_codes (code, kind, value, max_uses) values ($1, 'amount', 500, $2)",
    [code, maxUses],
  );
const status = async (id: number) =>
  (await pglite.query<any>('select status from public.orders where id = $1', [id])).rows[0].status;

/** Square, faked: a charge answers `charge` (a 503 by default: it may have gone through); the payment check lists `listed`. */
const square = (listed: () => unknown[] = () => [], charge?: () => Response) =>
  mockFetch({
    '/v2/orders': () => ({ order: { id: `SQ-ORDER-${unique()}`, version: 1 } }),
    '/v2/payments': (init) =>
      init?.method === 'GET'
        ? { payments: listed() }
        : (charge?.() ??
          new Response(
            JSON.stringify({
              errors: [{ category: 'API_ERROR', code: 'SERVICE_UNAVAILABLE', detail: 'Down.' }],
            }),
            { status: 503, headers: { 'content-type': 'application/json' } },
          )),
    'api.resend.com': () => ({ id: `e-${unique()}` }),
  });
/** A checkout whose charge got a Square 503: pending, its charge asked for, its answer lost. */
const unsureCharge = async (item: string, who: Who) => {
  const first = (await intent(item, who).expect(200)).body;
  const mock = square();
  try {
    await pay(first.orderId).expect(502);
  } finally {
    mock.restore();
  }
  return first as { orderId: number; holdToken: string };
};
/** The clock moves past the hold: the order was made 40 minutes ago and its charge asked for 35 minutes ago. */
const pastTheHold = (id: number) =>
  pglite.query(
    `update public.orders set created_at = now() - interval '40 minutes',
       provider_metadata = jsonb_set(provider_metadata, '{capture_started_at}', to_jsonb(now() - interval '35 minutes'))
      where id = $1`,
    [id],
  );
/** The payment check runs, and Square lists the order's payment as completed (`paid`) or lists nothing. */
const paymentCheck = async (id: number, paid: boolean) => {
  const { total_cents, square_order_id } = (
    await pglite.query<any>(
      'select total_cents, square_order_id from public.orders where id = $1',
      [id],
    )
  ).rows[0];
  const mock = square(() =>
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
/** Everyone without the proof: no proof, a made-up token, another buyer's account. */
const strangers = (rival: { auth: string }, code: string): Who[] => [
  { code },
  { code, holdToken: 'C'.repeat(43) },
  { code, auth: rival.auth },
];
/** No answer of any kind carries the proof's hash. */
const noHash = (body: unknown) => expect(JSON.stringify(body)).not.toContain('hold_token_hash');

beforeEach(() =>
  http
    .put('/admin/settings')
    .set('Authorization', owner.auth)
    .send({ payment_provider: 'square' })
    .expect(200),
);

describe('an unsure charge past the hold, as its own buyer and everyone else see it', () => {
  it('is still being checked past the hold, then went through: the buyer is told so with the order, nobody else is', async () => {
    const buyer = await signUp(pglite, `past-paid-${unique()}@example.com`);
    const rival = await signUp(pglite, `past-paid-rival-${unique()}@example.com`);
    for (const [i, signedIn] of [false, true].entries()) {
      const code = `PAST-PAID-${i}`;
      await addCode(code, 1);
      const { variationId: item, name } = await oneOff();
      const first = await unsureCharge(item, signedIn ? { auth: buyer.auth, code } : { code });
      const proof: Who = signedIn
        ? { auth: buyer.auth, code }
        : { code, holdToken: first.holdToken };
      await pastTheHold(first.orderId);
      expect(await orders.expireStale()).toBe(0);
      expect(await status(first.orderId)).toBe('pending');

      // 1. still unsure, past the hold: the buyer's quote says it is being checked, and nothing has settled
      const checking = (await quote(item, proof).expect(200)).body;
      expect(checking.paymentChecking).toContain("Please don't pay again yet");
      expect(checking.paymentSettled).toBeNull();
      noHash(checking);
      expect((await intent(item, proof).expect(504)).body.code).toBe('PAYMENT_UNCONFIRMED');
      // everyone else: the unit and the code are held, as for any open checkout
      for (const other of strangers(rival, code)) {
        const theirs = (await quote(item, other).expect(200)).body;
        expect(theirs.paymentChecking).toBeNull();
        expect(theirs.paymentSettled).toBeNull();
        expect(theirs.warnings.map((w: any) => w.code)).toEqual(['OUT_OF_STOCK']);
        expect(theirs.discountMessage).toBe('That code has been used up.');
        noHash(theirs);
        await intent(item, { ...other, email: 'rival@example.com' }).expect(409);
      }

      // 2. the payment check finds the payment: the buyer is told it went through, with the order
      expect((await paymentCheck(first.orderId, true)).recovered).toBe(1);
      expect(await status(first.orderId)).toBe('paid');
      const mine = (await quote(item, proof).expect(200)).body;
      expect(mine.paymentChecking).toBeNull();
      expect(mine.paymentSettled).toEqual({
        orderId: first.orderId,
        paid: true,
        status: 'paid',
        items: [{ variationId: item, quantity: 1 }],
      });
      expect(mine.warnings.map((w: any) => w.message)).toEqual([
        `You bought ${name}: it's in your order #${first.orderId}.`,
      ]);
      noHash(mine);
      for (const other of strangers(rival, code)) {
        const theirs = (await quote(item, other).expect(200)).body;
        expect(theirs.paymentSettled).toBeNull();
        expect(theirs.warnings.map((w: any) => w.message)).toEqual([`${name} is sold out.`]);
        expect(JSON.stringify(theirs)).not.toContain('your order');
      }
    }
  });

  it('went through late, on a checkout the hold had cancelled before the unsure-charge rule: the buyer is told so', async () => {
    const code = 'PAST-EXPIRED';
    await addCode(code, 1);
    const { variationId: item } = await oneOff();
    const first = await unsureCharge(item, { code });
    const proof: Who = { code, holdToken: first.holdToken };
    await pastTheHold(first.orderId);
    // what the hold did to such a checkout before the rule: cancelled as expired, its code use given back
    await pglite.query(
      `update public.orders set status = 'cancelled', provider_metadata = provider_metadata - 'code_claimed' where id = $1`,
      [first.orderId],
    );
    await pglite.query('update public.discount_codes set uses = 0 where code = $1', [code]);
    await pglite.query(
      "insert into public.order_events (order_id, event_type, data) values ($1, 'expired', '{}')",
      [first.orderId],
    );
    // nobody knows yet: nothing is said either way
    const before = (await quote(item, proof).expect(200)).body;
    expect(before.paymentChecking).toBeNull();
    expect(before.paymentSettled).toBeNull();

    expect((await paymentCheck(first.orderId, true)).recovered).toBe(1);
    expect(await status(first.orderId)).toBe('paid');
    expect((await quote(item, proof).expect(200)).body.paymentSettled).toMatchObject({
      orderId: first.orderId,
      paid: true,
    });
  });

  it("is still being checked past the hold after a second attempt's certain refusal, then didn't go through: the unit and the code are the buyer's", async () => {
    const rival = await signUp(pglite, `past-unpaid-rival-${unique()}@example.com`);
    const code = 'PAST-UNPAID';
    await addCode(code, 1);
    const { variationId: item } = await oneOff();
    const first = await unsureCharge(item, { code });
    const proof: Who = { code, holdToken: first.holdToken };
    // a second press is refused for certain (a final 400): it took nothing, but says nothing of the first attempt
    const final = square(undefined, () =>
      Response.json(
        { errors: [{ category: 'INVALID_REQUEST_ERROR', code: 'INVALID_VALUE', detail: 'Bad.' }] },
        { status: 400 },
      ),
    );
    try {
      await pay(first.orderId).expect(502);
    } finally {
      final.restore();
    }
    await pastTheHold(first.orderId);
    await orders.expireStale();
    expect(await status(first.orderId)).toBe('pending');
    const checking = (await quote(item, proof).expect(200)).body;
    expect(checking.paymentChecking).toContain("Please don't pay again yet");
    expect(checking.paymentSettled).toBeNull();

    // 3. Square holds no payment for the order: a certain "no"
    expect((await paymentCheck(first.orderId, false)).released).toBe(1);
    expect(await status(first.orderId)).toBe('cancelled');
    const mine = (await quote(item, proof).expect(200)).body;
    expect(mine.paymentChecking).toBeNull();
    expect(mine.paymentSettled).toMatchObject({ orderId: first.orderId, paid: false });
    expect(mine.warnings).toEqual([]);
    expect(mine.discount).toMatchObject({ code });
    for (const other of strangers(rival, code))
      expect((await quote(item, other).expect(200)).body.paymentSettled).toBeNull();
    // and they can pay for it now
    const again = (await intent(item, proof).expect(200)).body;
    expect(again.orderId).toBeGreaterThan(first.orderId);
  });
});

describe("a signed-in buyer's payment that did not go through", () => {
  it('is told by their account alone: the unit and the code are theirs to pay for, and nobody else hears of it', async () => {
    const buyer = await signUp(pglite, `account-unpaid-${unique()}@example.com`);
    const rival = await signUp(pglite, `account-unpaid-rival-${unique()}@example.com`);
    const code = 'ACCOUNT-UNPAID';
    await addCode(code, 1);
    const { variationId: item } = await oneOff();
    const proof: Who = { auth: buyer.auth, code }; // no token: another tab, or another device
    const first = await unsureCharge(item, proof);
    await pastTheHold(first.orderId);
    expect(await orders.expireStale()).toBe(0);
    const checking = (await quote(item, proof).expect(200)).body;
    expect(checking.paymentChecking).toContain("Please don't pay again yet");
    expect(checking.paymentSettled).toBeNull();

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
    noHash(mine);
    for (const other of strangers(rival, code))
      expect((await quote(item, other).expect(200)).body.paymentSettled).toBeNull();
    const again = (await intent(item, proof).expect(200)).body;
    expect(again.orderId).toBeGreaterThan(first.orderId);
  });
});

describe('a pickup order whose charge is unsure', () => {
  const saved = {
    LOCAL_PICKUP: process.env.LOCAL_PICKUP,
    LOCAL_PICKUP_INSTRUCTIONS: process.env.LOCAL_PICKUP_INSTRUCTIONS,
  };
  beforeEach(() => {
    process.env.LOCAL_PICKUP = 'on';
    process.env.LOCAL_PICKUP_INSTRUCTIONS = 'Weekdays 4-7 pm. Bring your order number.';
  });
  afterEach(() => {
    for (const [key, value] of Object.entries(saved))
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
  });
  const deliveryOf = async (id: number) =>
    (
      await pglite.query<any>(
        'select delivery_method, shipping_cents from public.orders where id = $1',
        [id],
      )
    ).rows[0];

  for (const paid of [true, false])
    it(`is still being checked past the hold, then ${paid ? 'went through' : "didn't go through"}, and stays a pickup order`, async () => {
      const code = `PICKUP-${paid ? 'PAID' : 'UNPAID'}`;
      await addCode(code, 1);
      const { variationId: item, name } = await oneOff();
      const first = await unsureCharge(item, { code, pickup: true });
      const proof: Who = { code, pickup: true, holdToken: first.holdToken };
      await pastTheHold(first.orderId);
      expect(await orders.expireStale()).toBe(0);
      const checking = (await quote(item, proof).expect(200)).body;
      expect(checking.delivery).toBe('pickup');
      expect(checking.paymentChecking).toContain("Please don't pay again yet");
      expect(checking.paymentSettled).toBeNull();
      expect((await intent(item, proof).expect(504)).body.code).toBe('PAYMENT_UNCONFIRMED');

      expect(await paymentCheck(first.orderId, paid)).toMatchObject(
        paid ? { recovered: 1 } : { released: 1 },
      );
      expect(await status(first.orderId)).toBe(paid ? 'paid' : 'cancelled');
      expect(await deliveryOf(first.orderId)).toEqual({
        delivery_method: 'pickup',
        shipping_cents: 0,
      });
      const mine = (await quote(item, proof).expect(200)).body;
      expect(mine.delivery).toBe('pickup');
      expect(mine.paymentChecking).toBeNull();
      expect(mine.paymentSettled).toMatchObject({ orderId: first.orderId, paid });
      expect(mine.warnings.map((w: any) => w.message)).toEqual(
        paid ? [`You bought ${name}: it's in your order #${first.orderId}.`] : [],
      );
      if (paid) return;
      // the unit and the code are theirs again, and the next checkout is a pickup order too
      expect(mine.discount).toMatchObject({ code });
      const again = (await intent(item, proof).expect(200)).body;
      expect(again.orderId).toBeGreaterThan(first.orderId);
      expect((await deliveryOf(again.orderId)).delivery_method).toBe('pickup');
    });
});

describe('a reusable public code on an unsure order', () => {
  it('lets the buyer check out other items with it, and its "went through" is never told for that other cart', async () => {
    const buyer = await signUp(pglite, `reusable-${unique()}@example.com`);
    for (const [i, signedIn] of [false, true].entries()) {
      const code = `PAST-PUBLIC-${i}`;
      await addCode(code, null);
      const { variationId: bought } = await oneOff();
      const { variationId: other } = await oneOff();
      const first = await unsureCharge(bought, signedIn ? { auth: buyer.auth, code } : { code });
      const proof: Who = signedIn
        ? { auth: buyer.auth, code }
        : { code, holdToken: first.holdToken };
      await pastTheHold(first.orderId);
      // the other cart is not about the unsure order: no "still checking" for it
      expect((await quote(other, proof).expect(200)).body.paymentChecking).toBeNull();

      expect((await paymentCheck(first.orderId, true)).recovered).toBe(1);
      // the order's own items: told it went through
      expect((await quote(bought, proof).expect(200)).body.paymentSettled).toMatchObject({
        orderId: first.orderId,
        paid: true,
      });
      // the other cart with the same public code: nothing is said of the first order
      const q = (await quote(other, proof).expect(200)).body;
      expect(q.paymentSettled).toBeNull();
      expect(q.warnings).toEqual([]);
      expect(q.discount).toMatchObject({ code });
      // and it can be bought
      const second = (await intent(other, proof).expect(200)).body;
      expect(second.orderId).toBeGreaterThan(first.orderId);
    }
  });
});
