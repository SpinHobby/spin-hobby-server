import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { NestExpressApplication } from '@nestjs/platform-express';
import { RateLimitGuard } from '../../src/common/guards/rate-limit.guard.js';
import { Db } from '../../src/database/db.service.js';
import { DiscountsService } from '../../src/modules/discounts/discounts.service.js';
import { OrdersService } from '../../src/modules/orders/orders.service.js';
import { mockFetch, seedProduct, signUp } from '../support/harness.js';
import { address, startShop } from '../support/shop.js';
import { squarePayments } from '../support/square-payments.js';

const shop = await startShop();
afterAll(shop.close);
const { http, pglite, owner, staff } = shop;

const cart = (discountCode?: string) => ({
  items: [{ variationId: 'PRZ1_V', quantity: 2 }], // 2 x $39.00 = $78.00
  shippingMethod: 'standard',
  country: 'CA',
  province: 'AB',
  ...(discountCode !== undefined ? { discountCode } : {}),
});
const quote = async (code?: string) =>
  (await http.post('/cart/quote').send(cart(code)).expect(200)).body;
const create = (body: Record<string, unknown>, who = owner) =>
  http.post('/admin/discounts').set('Authorization', who.auth).send(body);

describe('discount codes', () => {
  it('are managed by the owner only', async () => {
    await create({ code: 'NOPE', kind: 'percent', value: 10 }, staff).expect(403);
    await http.get('/admin/discounts').set('Authorization', staff.auth).expect(403);
    await create({ code: 'x', kind: 'percent', value: 10 }).expect(400);
    await create({ code: 'BIG', kind: 'percent', value: 150 }).expect(400);
  });

  it('keep exactly the minimum order that was sent, or are refused', async () => {
    for (const minSubtotalCents of ['abc', -1, 10.5, 10_000_001, [], true])
      await create({ code: 'MINBAD', kind: 'amount', value: 1000, minSubtotalCents }).expect(400, {
        success: false,
        error: 'minSubtotalCents must be a whole number of 0 or more.',
      });
    const kept = async (code: string, body: Record<string, unknown>) =>
      (await create({ code, kind: 'amount', value: 1000, ...body }).expect(200)).body.code
        .min_subtotal_cents;
    expect(await kept('MINNONE', {})).toBe(0);
    expect(await kept('MINNULL', { minSubtotalCents: null })).toBe(0);
    expect(await kept('MINFIFTY', { minSubtotalCents: 5000 })).toBe(5000);
  });

  it('take a percentage off the goods; tax and free shipping follow the discounted price', async () => {
    await create({ code: 'save10', kind: 'percent', value: 10, note: 'Discord' }).expect(200);
    const plain = await quote();
    expect(plain).toMatchObject({
      discountCents: 0,
      shippingCents: 0,
      discount: null,
      discountMessage: null,
    });

    const q = await quote(' Save10 ');
    expect(q.discount).toEqual({ code: 'SAVE10', label: '10% off' });
    expect(q.discountCents).toBe(780);
    expect(q.shippingCents).toBe(899); // $70.20 of goods is under the $75 free-shipping line
    expect(q.totalCents).toBe(q.subtotalCents - q.discountCents + q.shippingCents + q.taxCents);
  });

  it("says why a code doesn't apply, without blocking the cart", async () => {
    const q = await quote('NOSUCHCODE');
    expect(q).toMatchObject({
      discount: null,
      discountCents: 0,
      discountMessage: "That code isn't valid.",
    });
    await create({ code: 'BIGSPEND', kind: 'amount', value: 2000, minSubtotalCents: 10000 }).expect(
      200,
    );
    expect((await quote('BIGSPEND')).discountMessage).toBe(
      'That code needs an order of $100.00 or more.',
    );
  });

  it('charges the discounted total, tells Square about the discount, and counts the use once paid', async () => {
    const square = mockFetch({
      '/v2/orders': () => ({ order: { id: 'SQ-ORDER-D' } }),
      '/v2/payments': () => ({
        payment: { id: 'SQ-PAY-D', status: 'COMPLETED', receipt_url: null },
      }),
      'api.resend.com': () => ({ id: 'e' }),
    });
    try {
      await http
        .put('/admin/settings')
        .set('Authorization', owner.auth)
        .send({ payment_provider: 'square' })
        .expect(200);
      const intent = await http
        .post('/checkout/intent')
        .send({
          quote: cart('SAVE10'),
          email: 'deal@example.com',
          billing: address,
          shipping: address,
        })
        .expect(200);
      const before = (await http.get('/admin/discounts').set('Authorization', owner.auth)).body
        .codes;
      expect(before.find((c: any) => c.code === 'SAVE10').uses).toBe(0); // not counted for an unpaid checkout

      await http
        .post('/square/payments')
        .send({ orderId: intent.body.orderId, email: 'deal@example.com', sourceId: 'cnon:ok' })
        .expect(200);
      const order = (
        await pglite.query<any>('select * from public.orders where id = $1', [intent.body.orderId])
      ).rows[0];
      expect(order).toMatchObject({ discount_code: 'SAVE10', discount_cents: 780 });
      const squareOrder = square.calls.find((c) => c.url.endsWith('/v2/orders'))!.body.order;
      expect(squareOrder.discounts).toEqual([
        expect.objectContaining({
          name: 'Code SAVE10',
          amount_money: { amount: 780, currency: 'CAD' },
          scope: 'ORDER',
        }),
      ]);
      const payment = square.calls.find((c) => c.url.endsWith('/v2/payments'))!.body;
      expect(payment.amount_money.amount).toBe(order.total_cents);
      const receipt = square.calls.find((c) => c.url.includes('api.resend.com'))!.body.html;
      expect(receipt).toContain('Discount (SAVE10)');
      expect(receipt).toContain('-$7.80');

      const after = (await http.get('/admin/discounts').set('Authorization', owner.auth)).body
        .codes;
      expect(after.find((c: any) => c.code === 'SAVE10').uses).toBe(1);
    } finally {
      square.restore();
      await http
        .put('/admin/settings')
        .set('Authorization', owner.auth)
        .send({ payment_provider: 'paypal' })
        .expect(200);
    }
  });

  it('refuses a code that stopped working before paying, so the shopper sees the new price first', async () => {
    const codes = (await http.get('/admin/discounts').set('Authorization', owner.auth)).body.codes;
    const id = codes.find((c: any) => c.code === 'SAVE10').id;
    await http
      .patch(`/admin/discounts/${id}`)
      .set('Authorization', owner.auth)
      .send({ active: false })
      .expect(200);
    const res = await http
      .post('/checkout/intent')
      .send({
        quote: cart('SAVE10'),
        email: 'late@example.com',
        billing: address,
        shipping: address,
      })
      .expect(409);
    expect(res.body.code).toBe('CART_CHANGED');
    expect(res.body.quote).toMatchObject({
      discount: null,
      discountMessage: "That code isn't valid.",
    });
  });

  it('stop at their use limit', async () => {
    const made = (
      await create({ code: 'ONCE', kind: 'amount', value: 500, maxUses: 1 }).expect(200)
    ).body.code;
    await pglite.query('update public.discount_codes set uses = 1 where id = $1', [made.id]);
    expect((await quote('ONCE')).discountMessage).toBe('That code has been used up.');
  });
});

describe('a code each customer may use once', () => {
  const ALREADY_USED = "You've already used this code.";
  type Buyer = { email?: string; auth?: string; holdToken?: string; code?: string };
  const cartOf = (variationId: string, { code = 'WELCOME10' }: Buyer) => ({
    ...cart(code),
    items: [{ variationId, quantity: 1 }],
  });
  const quoteFor = async (variationId: string, buyer: Buyer) => {
    const req = http.post('/cart/quote');
    if (buyer.auth) req.set('Authorization', buyer.auth);
    const { email, holdToken } = buyer;
    return (await req.send({ ...cartOf(variationId, buyer), email, holdToken }).expect(200)).body;
  };
  const checkOut = (variationId: string, buyer: Buyer & { email: string }) => {
    const req = http.post('/checkout/intent');
    if (buyer.auth) req.set('Authorization', buyer.auth);
    return req.send({
      quote: cartOf(variationId, buyer),
      email: buyer.email,
      billing: address,
      shipping: address,
      holdToken: buyer.holdToken,
    });
  };
  const pay = (orderId: number, email: string) =>
    http.post('/square/payments').send({ orderId, email, sourceId: 'cnon:ok' });
  const statusOf = async (id: number) =>
    (await pglite.query<any>('select status from public.orders where id = $1', [id])).rows[0]
      .status;
  const usesOf = async (code: string) =>
    (await pglite.query<any>('select uses from public.discount_codes where code = $1', [code]))
      .rows[0].uses;

  let products = 0;
  /** A product of its own, so that one test's checkouts never hold another's stock. */
  const product = async () => {
    const id = `ONE${++products}`;
    await seedProduct(pglite, { id, name: id, category: 'Figures', priceCents: 5000, stock: 9 });
    return `${id}_V`;
  };

  let chargeAnswer: () => unknown;
  const completed = () => ({
    payment: { id: `SQ-PAY-${Math.random()}`, status: 'COMPLETED', receipt_url: null },
  });
  const refusedWith = (status: number, category: string, code: string) => () =>
    new Response(JSON.stringify({ errors: [{ category, code }] }), {
      status,
      headers: { 'content-type': 'application/json' },
    });
  let square: ReturnType<typeof mockFetch>;
  const atSquare = squarePayments();
  const charges = () => square.calls.filter((c) => c.url.endsWith('/v2/payments')).length;

  beforeAll(async () => {
    square = mockFetch({
      '/v2/orders': () => ({ order: { id: `SQ-ORDER-${Math.random()}` } }),
      '/v2/payments/': atSquare.lookup,
      '/v2/payments': (init) => atSquare.charge(init, chargeAnswer()),
      'api.resend.com': () => ({ id: 'e' }),
    });
    await http
      .put('/admin/settings')
      .set('Authorization', owner.auth)
      .send({ payment_provider: 'square' })
      .expect(200);
    await create({ code: 'WELCOME10', kind: 'percent', value: 10, oncePerCustomer: true }).expect(
      200,
    );
  });
  beforeEach(() => {
    chargeAnswer = completed;
  });
  afterAll(async () => {
    square.restore();
    await http
      .put('/admin/settings')
      .set('Authorization', owner.auth)
      .send({ payment_provider: 'paypal' })
      .expect(200);
  });

  /** A paid order with the code. */
  const buy = async (buyer: Buyer & { email: string }) => {
    const { body } = await checkOut(await product(), buyer).expect(200);
    await pay(body.orderId, buyer.email).expect(200);
    return body.orderId as number;
  };

  it('is a setting the owner makes, sees and changes; other codes are made without it', async () => {
    const made = (await create({ code: 'PLAIN5', kind: 'amount', value: 500 }).expect(200)).body
      .code;
    expect(made.once_per_customer).toBe(false);
    const patch = (body: Record<string, unknown>) =>
      http.patch(`/admin/discounts/${made.id}`).set('Authorization', owner.auth).send(body);
    expect((await patch({ oncePerCustomer: true }).expect(200)).body.code.once_per_customer).toBe(
      true,
    );
    // a change to something else leaves it as it was
    expect((await patch({ note: 'Discord' }).expect(200)).body.code.once_per_customer).toBe(true);
    const { codes } = (await http.get('/admin/discounts').set('Authorization', owner.auth)).body;
    expect(codes.find((c: any) => c.code === 'PLAIN5').once_per_customer).toBe(true);
    expect((await patch({ oncePerCustomer: false }).expect(200)).body.code.once_per_customer).toBe(
      false,
    );
    await patch({ oncePerCustomer: 'yes' }).expect(400);
    await patch({ oncePerCustomer: null }).expect(400);
    await create({ code: 'PLAIN6', kind: 'amount', value: 500, oncePerCustomer: 'yes' }).expect(
      400,
    );
  });

  it('works on the first paid order, then not again for the same email, however it is capitalised', async () => {
    const email = 'first@example.com';
    const item = await product();
    expect((await quoteFor(item, { email })).discount).toMatchObject({ code: 'WELCOME10' });
    await buy({ email });

    const again = await quoteFor(item, { email: ' First@Example.COM ' });
    expect(again).toMatchObject({
      discount: null,
      discountCents: 0,
      discountMessage: ALREADY_USED,
      paymentSettled: null,
    });
    const refused = await checkOut(item, { email: 'FIRST@example.com' }).expect(409);
    expect(refused.body).toMatchObject({
      code: 'CART_CHANGED',
      quote: { discount: null, discountMessage: ALREADY_USED },
    });

    // someone else, and a buyer who hasn't said who they are yet
    expect((await quoteFor(item, { email: 'second@example.com' })).discount).not.toBeNull();
    expect((await quoteFor(item, {})).discount).not.toBeNull();
    expect((await quoteFor(item, { email: 'first@exam' })).discount).not.toBeNull();
    await checkOut(item, { email: 'second@example.com' }).expect(200);
  });

  it('knows a signed-in customer by their account, whatever email the order is for', async () => {
    const buyer = await signUp(pglite, 'member@example.com');
    const other = await signUp(pglite, 'other-member@example.com');
    await buy({ auth: buyer.auth, email: 'work@example.com' });
    const item = await product();
    expect((await quoteFor(item, { auth: buyer.auth })).discountMessage).toBe(ALREADY_USED);
    const refused = await checkOut(item, { auth: buyer.auth, email: 'home@example.com' }).expect(
      409,
    );
    expect(refused.body.quote.discountMessage).toBe(ALREADY_USED);
    // the same email without signing in is the same customer too
    expect((await quoteFor(item, { email: 'work@example.com' })).discountMessage).toBe(
      ALREADY_USED,
    );
    expect((await quoteFor(item, { auth: other.auth })).discount).not.toBeNull();
  });

  it('counts paid orders only, and still counts one that was refunded', async () => {
    const email = 'states@example.com';
    const item = await product();
    const { body: open } = await checkOut(item, { email }).expect(200);
    expect((await quoteFor(item, { email })).discount).not.toBeNull(); // unpaid
    chargeAnswer = refusedWith(402, 'PAYMENT_METHOD_ERROR', 'GENERIC_DECLINE');
    await pay(open.orderId, email).expect(402);
    expect(await statusOf(open.orderId)).toBe('cancelled');
    expect((await quoteFor(item, { email })).discount).not.toBeNull(); // declined, so cancelled

    chargeAnswer = completed;
    const paid = await buy({ email });
    await pglite.query("update public.orders set status = 'refunded' where id = $1", [paid]);
    expect((await quoteFor(item, { email })).discountMessage).toBe(ALREADY_USED);
  });

  it('never limits a code without the setting', async () => {
    await create({ code: 'EVERYTIME', kind: 'amount', value: 500 }).expect(200);
    const buyer = { email: 'regular@example.com', code: 'EVERYTIME' };
    await buy(buyer);
    await buy(buyer);
    expect((await quoteFor(await product(), buyer)).discount).not.toBeNull();
  });

  it('is refused before the charge when the customer paid another checkout with it meanwhile', async () => {
    const email = 'two-tabs@example.com';
    const { body: slow } = await checkOut(await product(), { email }).expect(200);
    const uses = await usesOf('WELCOME10');
    await buy({ email });
    const before = charges();
    const refused = await pay(slow.orderId, email).expect(409);
    expect(refused.body).toMatchObject({ success: false, code: 'DISCOUNT_USED_UP' });
    expect(refused.body.error).toContain('once per customer');
    expect(refused.body.error).toContain('not been charged');
    expect(charges()).toBe(before);
    expect(await statusOf(slow.orderId)).toBe('cancelled');
    expect(await usesOf('WELCOME10')).toBe(uses + 1);
  });

  it('is refused before the charge while a payment with it is unanswered, and that payment can be tried again', async () => {
    const email = 'unsure@example.com';
    const { body: first } = await checkOut(await product(), { email }).expect(200);
    const { body: second } = await checkOut(await product(), { email }).expect(200);
    chargeAnswer = refusedWith(503, 'API_ERROR', 'SERVICE_UNAVAILABLE');
    await pay(first.orderId, email).expect(502);
    chargeAnswer = completed;
    const before = charges();
    await pay(second.orderId, email).expect(409);
    expect(charges()).toBe(before);
    await pay(first.orderId, email).expect(200);
    expect(await statusOf(first.orderId)).toBe('paid');
  });

  it('lets only one of two checkouts paid at the same moment through', async () => {
    const email = 'same-moment@example.com';
    const { body: one } = await checkOut(await product(), { email }).expect(200);
    const { body: two } = await checkOut(await product(), { email }).expect(200);
    const orders = shop.app.get(OrdersService);
    const results = await Promise.allSettled([
      orders.beginCapture(one.orderId),
      orders.beginCapture(two.orderId),
    ]);
    expect(results.map((r) => r.status).sort()).toEqual(['fulfilled', 'rejected']);
  });

  it("tells the buyer's own tab that a payment with the code is still being checked, for any cart", async () => {
    const email = 'checking@example.com';
    const { body: first } = await checkOut(await product(), { email }).expect(200);
    chargeAnswer = refusedWith(503, 'API_ERROR', 'SERVICE_UNAVAILABLE');
    await pay(first.orderId, email).expect(502);
    const item = await product();
    const mine = { email, holdToken: first.holdToken };
    expect((await quoteFor(item, mine)).paymentChecking).toContain("Please don't pay again yet");
    await checkOut(item, mine).expect(504);

    chargeAnswer = completed;
    await pay(first.orderId, email).expect(200);
    expect((await quoteFor(item, mine)).discountMessage).toBe(
      `That code was used on your order #${first.orderId}.`,
    );
  });
});

describe('many codes that do not exist from one address', () => {
  const db = shop.app.get(Db);
  const one = db.one.bind(db);
  let looked: string[] = [];

  beforeAll(async () => {
    for (const code of ['GUARD10', 'GUARD20'])
      await create({ code, kind: 'percent', value: 10 }).expect(200);
    await create({ code: 'GUARDOLD', kind: 'percent', value: 10 }).expect(200);
    await pglite.query(
      "update public.discount_codes set ends_at = now() - interval '1 day' where code = 'GUARDOLD'",
    );
  });
  beforeEach(() => {
    (shop.app as NestExpressApplication).set('trust proxy', 1);
    shop.app.get(DiscountsService).unknownCodes.reset();
    process.env.THROTTLE_DISABLED = 'false';
    looked = [];
    db.one = (sql: string, params: unknown[], tx: never) => {
      if (sql.includes('from public.discount_codes where code = $1'))
        looked.push(String(params[0]));
      return one(sql, params, tx);
    };
  });
  afterEach(() => {
    db.one = one;
    process.env.THROTTLE_DISABLED = 'true';
    (shop.app as NestExpressApplication).set('trust proxy', false);
  });

  const quoteFrom = async (ip: string, code: string) => {
    shop.app.get(RateLimitGuard).reset(); // the limit of 60 a minute is tested elsewhere
    return (await http.post('/cart/quote').set('X-Forwarded-For', ip).send(cart(code)).expect(200))
      .body;
  };
  const sendUnknown = async (count: number) => {
    for (let i = 0; i < count; i++) {
      const q = await quoteFrom('203.0.113.9', `GUESS${i}`);
      // the same answer all the way, and always the prices
      expect(q).toMatchObject({
        discount: null,
        discountMessage: "That code isn't valid.",
        subtotalCents: 7800,
      });
      expect(q.totalCents).toBeGreaterThan(7800);
      expect(q.lines).toHaveLength(1);
    }
  };

  it('counts the same wrong code once, however often the cart asks for its price', async () => {
    for (let i = 0; i < 45; i++) await quoteFrom('203.0.113.9', 'TYPO');
    expect(looked).toHaveLength(45);
    expect((await quoteFrom('203.0.113.9', 'GUARD10')).discount).toMatchObject({ code: 'GUARD10' });
  });

  it('still takes a real code after fifteen unknown ones, and says the same about an expired one', async () => {
    await sendUnknown(16);
    looked = [];
    await quoteFrom('203.0.113.9', 'guess3');
    expect(looked).toEqual([]);
    expect((await quoteFrom('203.0.113.9', 'GUARD10')).discount).toMatchObject({ code: 'GUARD10' });
    expect((await quoteFrom('203.0.113.9', 'GUARDOLD')).discountMessage).toBe(
      'That code has expired.',
    );
  });

  it('stops looking codes up at forty, and still prices, sells and keeps the code already in the cart', async () => {
    await quoteFrom('203.0.113.9', 'GUARD10');
    looked = [];
    await sendUnknown(50);
    expect(looked).toHaveLength(40);
    expect((await quoteFrom('203.0.113.9', 'GUARD20')).discount).toBeNull();
    expect((await quoteFrom('198.51.100.9', 'GUARD20')).discount).toMatchObject({
      code: 'GUARD20',
    });

    const paypal = mockFetch({
      '/v1/oauth2/token': () => ({ access_token: 'tok' }),
      '/v2/checkout/orders': () => ({ id: `PP-${Math.random()}` }),
    });
    try {
      for (const code of ['GUARD10', undefined])
        await http
          .post('/checkout/intent')
          .set('X-Forwarded-For', '203.0.113.9')
          .send({
            quote: cart(code),
            email: 'honest@example.com',
            billing: address,
            shipping: address,
          })
          .expect(200);
      // checkout is under the same ceiling
      looked = [];
      const refused = await http
        .post('/checkout/intent')
        .set('X-Forwarded-For', '203.0.113.9')
        .send({
          quote: cart('GUARD20'),
          email: 'honest@example.com',
          billing: address,
          shipping: address,
        })
        .expect(409);
      expect(refused.body.quote.totalCents).toBeGreaterThan(0);
      expect(looked).toEqual([]);
    } finally {
      paypal.restore();
    }
  });
});
