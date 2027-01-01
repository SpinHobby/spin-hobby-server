import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { CodeUsesCheckService } from '../../src/modules/discounts/code-uses-check.service.js';
import { mockFetch, seedProduct } from '../support/harness.js';
import { address, startShop } from '../support/shop.js';

/*
 * The 'shipping' kind of discount code ("Free shipping"): the order's cheapest shipping option is free, nothing comes off the goods,
 * and every place that shows or counts a used code knows it although discount_cents is 0.
 */
const shop = await startShop();
afterAll(shop.close);
const { http, pglite, owner, staff, shopper } = shop;

const CODE = 'SHIPFREE';
const BUYER = 'parcel@example.com';
const unique = () => Math.random().toString(36).slice(2);
// $20.00: far under the $75 free-shipping amount. Flat prices: standard $8.99, express $19.99; Alberta tax 5%.
await seedProduct(pglite, {
  id: 'CHEAP',
  name: 'Cheap Keychain',
  category: 'Other',
  priceCents: 2000,
  stock: 200,
});

const cart = (discountCode?: string, extra: Record<string, unknown> = {}) => ({
  items: [{ variationId: 'CHEAP_V', quantity: 1 }],
  shippingMethod: 'standard',
  country: 'CA',
  province: 'AB',
  ...(discountCode ? { discountCode } : {}),
  ...extra,
});
const quote = async (code?: string, extra?: Record<string, unknown>) =>
  (await http.post('/cart/quote').send(cart(code, extra)).expect(200)).body;
const create = (body: Record<string, unknown>) =>
  http.post('/admin/discounts').set('Authorization', owner.auth).send(body);
const intent = (
  code: string | undefined,
  { email = BUYER, auth, ...extra }: { email?: string; auth?: string; [k: string]: unknown } = {},
) => {
  const req = http.post('/checkout/intent');
  if (auth) req.set('Authorization', auth);
  return req.send({
    quote: cart(code, extra),
    email,
    billing: address,
    shipping: { ...address, phone: '+1 403-555-0100' },
  });
};
const pay = (orderId: number, email = BUYER) =>
  http.post('/square/payments').send({ orderId, email, sourceId: 'cnon:ok' });
const usesOf = async (code: string) =>
  (await pglite.query<any>('select uses from public.discount_codes where code = $1', [code]))
    .rows[0].uses;
const stored = async (id: number) =>
  (await pglite.query<any>('select * from public.orders where id = $1', [id])).rows[0];

let square: ReturnType<typeof mockFetch>;
beforeAll(async () => {
  await http
    .put('/admin/settings')
    .set('Authorization', owner.auth)
    .send({ payment_provider: 'square' })
    .expect(200);
  await create({ code: CODE, kind: 'shipping' }).expect(200);
});
beforeEach(() => {
  square = mockFetch({
    '/v2/orders': () => ({ order: { id: `SQ-${unique()}` } }),
    '/v2/refunds': () => ({ refund: { id: `SQR-${unique()}`, status: 'COMPLETED' } }),
    '/v2/payments': () => ({
      payment: { id: `PAY-${unique()}`, status: 'COMPLETED', receipt_url: null },
    }),
    'api.resend.com': () => ({ id: `e-${unique()}` }),
  });
});
afterEach(() => square.restore());

/** A paid order; returns its number. */
async function buy(code?: string, options: Parameters<typeof intent>[1] = {}) {
  const made = await intent(code, options).expect(200);
  await pay(made.body.orderId, options.email).expect(200);
  return made.body.orderId as number;
}
const receipt = () =>
  square.calls.find((c) => c.url.includes('api.resend.com'))!.body.html as string;

describe('the migration', () => {
  const sql = readFileSync(
    join(
      import.meta.dirname,
      '../../supabase/migrations/20261231090000_discount_free_shipping.sql',
    ),
    'utf8',
  );

  it('runs again over codes of every kind, and still refuses an unknown kind', async () => {
    await create({ code: 'OLDPCT', kind: 'percent', value: 10 }).expect(200);
    await create({ code: 'OLDAMT', kind: 'amount', value: 500 }).expect(200);
    await pglite.exec(sql);
    await pglite.exec(sql);
    const insert = (kind: string, value: number) =>
      pglite.query('insert into public.discount_codes (code, kind, value) values ($1, $2, $3)', [
        `T-${unique().slice(0, 8).toUpperCase()}`,
        kind,
        value,
      ]);
    await expect(insert('gift', 1)).rejects.toThrow(/discount_codes_kind_check/);
    await expect(insert('percent', 101)).rejects.toThrow(/check constraint/);
    await expect(insert('shipping', 0)).rejects.toThrow(/check constraint/);
    await insert('shipping', 1);
  });
});

describe('making a free-shipping code', () => {
  it('needs no value, and ignores one that is sent', async () => {
    for (const [i, sent] of [{}, { value: null }, { value: '' }, { value: 5000 }].entries()) {
      const { body } = await create({ code: `NOVALUE${i}`, kind: 'shipping', ...sent }).expect(200);
      expect(body.code).toMatchObject({ kind: 'shipping', value: 1, uses: 0, active: true });
    }
  });

  it('still needs a value for the other kinds, and a kind it knows', async () => {
    for (const kind of ['percent', 'amount'])
      expect((await create({ code: 'NEEDSONE', kind }).expect(400)).body.error).toContain(
        'value must be a whole number above 0.',
      );
    expect((await create({ code: 'WHAT', kind: 'gift', value: 1 }).expect(400)).body.error).toBe(
      'kind must be percent, amount or shipping.',
    );
  });

  it('can be edited and switched off like any other', async () => {
    const { code } = (await create({ code: 'EDITME', kind: 'shipping' }).expect(200)).body;
    const patch = (body: Record<string, unknown>) =>
      http.patch(`/admin/discounts/${code.id}`).set('Authorization', owner.auth).send(body);
    expect((await patch({ maxUses: 4, note: 'Otafest' }).expect(200)).body.code).toMatchObject({
      kind: 'shipping',
      value: 1,
      max_uses: 4,
      note: 'Otafest',
    });
    await patch({ active: false }).expect(200);
    expect((await quote('EDITME')).discountMessage).toBe("That code isn't valid.");
  });
});

describe('pricing with a free-shipping code', () => {
  it('makes the cheapest option free, takes nothing off the goods and taxes the goods alone', async () => {
    expect(await quote()).toMatchObject({ shippingCents: 899, taxCents: 145, totalCents: 3044 });
    const q = await quote(' shipfree ');
    expect(q).toMatchObject({
      discount: { code: CODE, label: 'Free shipping', freeShipping: true },
      discountMessage: null,
      subtotalCents: 2000,
      discountCents: 0,
      shippingCents: 0,
      taxCents: 100,
      totalCents: 2100,
    });
    expect(q.shippingOptions.map((o: any) => [o.service, o.cents, o.fullCents, o.free])).toEqual([
      ['Standard', 0, 899, true],
      ['Express', 1100, 1999, false],
    ]);
  });

  it('charges a faster option only the difference, taxed, as over the free-shipping amount', async () => {
    const q = await quote(CODE, { shippingMethod: 'express' });
    expect(q).toMatchObject({ shippingCents: 1100, taxCents: 155, totalCents: 3255 });
    const over = await quote(undefined, {
      items: [{ variationId: 'CHEAP_V', quantity: 4 }],
      shippingMethod: 'express',
    });
    expect(over.shippingCents).toBe(1100);
    // over the amount already: the code changes no price
    const both = await quote(CODE, {
      items: [{ variationId: 'CHEAP_V', quantity: 4 }],
      shippingMethod: 'express',
    });
    expect(both.totalCents).toBe(over.totalCents);
  });

  it('works on live courier rates too', async () => {
    process.env.EASYPOST_API_KEY = 'EZTK_test';
    const rate = (service: string, price: string) => ({
      carrier: 'CanadaPost',
      service,
      rate: price,
      currency: 'CAD',
      delivery_days: 3,
    });
    const easypost = mockFetch({
      'api.easypost.com': () => ({
        rates: [rate('Xpresspost', '24.10'), rate('RegularParcel', '14.20')],
      }),
    });
    const from = (ship_from_postal: string | null) =>
      http
        .put('/admin/settings')
        .set('Authorization', owner.auth)
        .send({ ship_from_postal, ship_from_city: 'Calgary', ship_from_province: 'AB' })
        .expect(200);
    try {
      await from('T2P1J9');
      const to = { postalCode: 'T5J 0N3', city: 'Edmonton' };
      const q = await quote(CODE, to);
      expect(q.shippingLive).toBe(true);
      expect(q.shippingOptions.map((o: any) => [o.cents, o.free])).toEqual([
        [0, true],
        [990, false],
      ]);
      expect((await quote(undefined, to)).shippingCents).toBe(1420); // the same rates, without the code
    } finally {
      easypost.restore();
      delete process.env.EASYPOST_API_KEY;
      await from(null);
    }
  });

  it('follows the minimum order, the dates and the limit like the other kinds', async () => {
    await create({ code: 'MIN50', kind: 'shipping', minSubtotalCents: 5000 }).expect(200);
    expect(await quote('MIN50')).toMatchObject({
      discount: null,
      discountMessage: 'That code needs an order of $50.00 or more.',
      shippingCents: 899,
    });
    const items = [{ variationId: 'CHEAP_V', quantity: 3 }];
    expect((await quote('MIN50', { items })).shippingCents).toBe(0);

    await create({ code: 'LATER', kind: 'shipping', startsAt: '2099-01-01' }).expect(200);
    expect((await quote('LATER')).discountMessage).toBe("That code isn't active yet.");
    await create({ code: 'GONE', kind: 'shipping', endsAt: '2020-01-01' }).expect(200);
    expect((await quote('GONE')).discountMessage).toBe('That code has expired.');

    await create({ code: 'JUST1', kind: 'shipping', maxUses: 1 }).expect(200);
    await buy('JUST1', { email: 'one@example.com' });
    expect(await usesOf('JUST1')).toBe(1);
    expect(await quote('JUST1')).toMatchObject({
      discountMessage: 'That code has been used up.',
      shippingCents: 899,
    });
    const refused = await intent('JUST1', { email: 'two@example.com' }).expect(409);
    expect(refused.body).toMatchObject({ code: 'CART_CHANGED', quote: { shippingCents: 899 } });
  });

  it('is refused on a pickup order with a plain message, and not used', async () => {
    const saved = [process.env.LOCAL_PICKUP, process.env.LOCAL_PICKUP_INSTRUCTIONS];
    process.env.LOCAL_PICKUP = 'on';
    process.env.LOCAL_PICKUP_INSTRUCTIONS = 'Weekdays 4-7 pm.';
    const message = 'That code is for free shipping, and pickup is already free.';
    try {
      const uses = await usesOf(CODE);
      const q = await quote(CODE, { delivery: 'pickup' });
      expect(q).toMatchObject({
        discount: null,
        discountMessage: message,
        shippingCents: 0,
        totalCents: 2100,
      });
      const refused = await intent(CODE, { delivery: 'pickup' }).expect(409);
      expect(refused.body).toMatchObject({
        code: 'CART_CHANGED',
        quote: { discountMessage: message },
      });
      const { body } = await intent(undefined, { delivery: 'pickup' }).expect(200);
      expect((await stored(body.orderId)).discount_code).toBeNull();
      expect(await usesOf(CODE)).toBe(uses);
    } finally {
      for (const [i, key] of ['LOCAL_PICKUP', 'LOCAL_PICKUP_INSTRUCTIONS'].entries())
        if (saved[i] === undefined) delete process.env[key];
        else process.env[key] = saved[i];
    }
  });
});

describe('an order with a free-shipping code', () => {
  it('stores the code with no discount, charges the total shown, and counts the use once paid', async () => {
    const uses = await usesOf(CODE);
    const { body } = await intent(CODE).expect(200);
    expect(await usesOf(CODE)).toBe(uses); // not counted for an unpaid checkout
    await pay(body.orderId).expect(200);
    expect(await usesOf(CODE)).toBe(uses + 1);
    expect(await stored(body.orderId)).toMatchObject({
      status: 'paid',
      discount_code: CODE,
      discount_cents: 0,
      subtotal_cents: 2000,
      shipping_cents: 0,
      tax_cents: 100,
      total_cents: 2100,
      shipping_method: 'standard',
    });

    // Square's copy has no discount and no shipping charge, and adds up to what was paid
    const copy = square.calls.find((c) => c.url.endsWith('/v2/orders'))!.body.order;
    expect(copy).not.toHaveProperty('discounts');
    expect(copy.service_charges.map((s: any) => [s.name, s.amount_money.amount])).toEqual([
      ['Sales tax', 100],
    ]);
    const charge = square.calls.find((c) => c.url.endsWith('/v2/payments'))!.body;
    expect(charge.amount_money.amount).toBe(2100);

    // the receipt names the code in words, never as an amount
    expect(receipt()).toContain(`Code (${CODE})`);
    expect(receipt()).toContain('Free shipping');
    expect(receipt()).not.toContain('Discount (');
    expect(receipt()).not.toContain('-$');
  });

  it('keeps the shipping really charged for a faster option', async () => {
    const id = await buy(CODE, { shippingMethod: 'express' });
    expect(await stored(id)).toMatchObject({
      discount_code: CODE,
      discount_cents: 0,
      shipping_cents: 1100,
      tax_cents: 155,
      total_cents: 3255,
      shipping_method: 'express',
    });
  });

  it('works once per customer when the code says so, asked again before the charge', async () => {
    await create({ code: 'ONCESHIP', kind: 'shipping', oncePerCustomer: true }).expect(200);
    const email = 'again@example.com';
    const { body: slow } = await intent('ONCESHIP', { email }).expect(200);
    await buy('ONCESHIP', { email });
    expect((await pay(slow.orderId, email).expect(409)).body.code).toBe('DISCOUNT_USED_UP');
    expect((await intent('ONCESHIP', { email }).expect(409)).body.quote.discountMessage).toBe(
      "You've already used this code.",
    );
    expect(await usesOf('ONCESHIP')).toBe(1);
  });

  it('is told apart everywhere the order is read, by its buyer and by staff', async () => {
    const id = await buy(CODE, { auth: shopper.auth, email: 'fan@example.com' });
    const query = { order: id, email: 'fan@example.com' };
    for (const path of ['/orders/lookup', '/orders/confirmation'])
      expect((await http.get(path).query(query).expect(200)).body.order).toMatchObject({
        discountCode: CODE,
        discountCents: 0,
        freeShippingCode: true,
        shippingCents: 0,
      });
    const flagged = { discount_code: CODE, discount_cents: 0, free_shipping_code: true };
    const as = (auth: string, path: string) =>
      http.get(path).set('Authorization', auth).expect(200);
    const mine = (await as(shopper.auth, '/orders')).body.items;
    expect(mine.find((o: any) => o.id === id)).toMatchObject(flagged);
    expect((await as(shopper.auth, `/orders/${id}`)).body.order).toMatchObject(flagged);
    expect((await as(staff.auth, `/orders/${id}`)).body.order).toMatchObject(flagged);
    expect((await as(staff.auth, `/admin/orders/${id}`)).body.order).toMatchObject(flagged);
    const list = (await as(staff.auth, `/admin/orders?q=${id}`)).body.items;
    expect(list.find((o: any) => o.id === id)).toMatchObject(flagged);
  });

  it('adds nothing to any other order: no code, or a percentage that came to nothing', async () => {
    await create({ code: 'TINY', kind: 'percent', value: 1 }).expect(200);
    await seedProduct(pglite, {
      id: 'PENNY',
      name: 'Penny',
      category: 'Other',
      priceCents: 1,
      stock: 9,
    });
    const items = [{ variationId: 'PENNY_V', quantity: 1 }];
    for (const [code, extra] of [
      [undefined, {}],
      ['TINY', { items }],
    ] as const) {
      const id = await buy(code, { auth: shopper.auth, email: 'fan@example.com', ...extra });
      expect(receipt()).not.toContain('Code (');
      expect(receipt()).toContain('Shipping (Spin Hobby Standard)');
      square.restore();
      square = mockFetch({
        '/v2/orders': () => ({ order: { id: `SQ-${unique()}` } }),
        '/v2/payments': () => ({
          payment: { id: `PAY-${unique()}`, status: 'COMPLETED', receipt_url: null },
        }),
        'api.resend.com': () => ({ id: 'e' }),
      });
      expect(await stored(id)).toMatchObject({ discount_cents: 0, shipping_cents: 899 });
      const seen = [
        (await http.get('/orders/lookup').query({ order: id, email: 'fan@example.com' })).body,
        (await http.get(`/orders/${id}`).set('Authorization', shopper.auth)).body,
        (await http.get(`/admin/orders/${id}`).set('Authorization', staff.auth)).body,
        (
          await http.get(`/admin/orders?q=${id}`).set('Authorization', staff.auth)
        ).body.items.filter((o: any) => o.id === id),
      ];
      expect(JSON.stringify(seen)).toContain('"shipping');
      expect(JSON.stringify(seen)).not.toMatch(/free_?shipping_?code/i);
    }
  });

  it('can be a one-cent test order: the code leaves only the cent to pay', async () => {
    await seedProduct(pglite, {
      id: 'CENT',
      name: 'One cent',
      category: 'Other',
      priceCents: 1,
      stock: 5,
    });
    const id = await buy(CODE, { items: [{ variationId: 'CENT_V', quantity: 1 }] });
    expect(await stored(id)).toMatchObject({ shipping_cents: 0, tax_cents: 0, total_cents: 1 });
  });

  it('is refunded in part and then in full by what was paid, and keeps its use', async () => {
    const id = await buy(CODE);
    const uses = await usesOf(CODE);
    const refund = (body: object) =>
      http.post(`/admin/orders/${id}/refund`).set('Authorization', owner.auth).send(body);
    const part = (await refund({ amountCents: 600, requestKey: `part-refund-${id}` }).expect(200))
      .body;
    expect(part).toMatchObject({ amountCents: 600, refundedCents: 600, remainingCents: 1500 });
    const rest = (await refund({ requestKey: `rest-refund-${id}` }).expect(200)).body;
    expect(rest).toMatchObject({ status: 'refunded', refundedCents: 2100, remainingCents: 0 });
    expect(await usesOf(CODE)).toBe(uses);
  });

  it('earns points on the whole price of the goods', async () => {
    await http
      .put('/admin/rewards/settings')
      .set('Authorization', owner.auth)
      .send({ enabled: true, pointsPerDollar: 10 })
      .expect(200);
    try {
      expect((await quote(CODE)).rewardPoints).toBe(200);
      const id = await buy(CODE, { auth: shopper.auth, email: 'fan@example.com' });
      const { entries } = (
        await http.get('/account/rewards').set('Authorization', shopper.auth).expect(200)
      ).body;
      expect(
        JSON.stringify(entries.find((e: any) => JSON.stringify(e).includes(`${id}`))),
      ).toContain('200');
    } finally {
      await http
        .put('/admin/rewards/settings')
        .set('Authorization', owner.auth)
        .send({ enabled: false })
        .expect(200);
    }
  });

  it('adds up in the orders export and the audit report', async () => {
    const id = await buy(CODE, { shippingMethod: 'express' });
    const day = (n: number) => new Date(Date.now() + n * 86_400_000).toISOString().slice(0, 10);
    const range = `from=${day(-1)}&to=${day(1)}`;
    const get = (path: string) => http.get(path).set('Authorization', owner.auth).expect(200);
    const csv = (await get(`/admin/orders/export.csv?${range}`)).text;
    const line = csv.split('\r\n').find((l) => l.startsWith(`${id},`))!;
    expect(line).toContain(',20.00,0.00,11.00,1.55,32.55,0.00,CAD,'); // goods, discount, shipping, tax, total, refunded

    const sales = (await get(`/admin/audit/sales?${range}`)).body;
    expect(sales.orders.find((o: any) => o.id === id)).toMatchObject({
      discount_cents: 0,
      shipping_cents: 1100,
      total_cents: 3255,
    });
    const t = sales.totals;
    expect(t.subtotalCents - t.discountCents + t.shippingCents + t.taxCents).toBe(t.grossCents);
  });

  it('counts right for the check of code uses', async () => {
    // (codes an earlier test set up by hand aside, every count is the orders that hold it)
    const check = shop.app.get(CodeUsesCheckService);
    expect(await check.differing()).toEqual([]);
    await pglite.query('update public.discount_codes set uses = uses + 1 where code = $1', [CODE]);
    expect((await check.differing()).map((d) => d.code)).toEqual([CODE]);
    await pglite.query('update public.discount_codes set uses = uses - 1 where code = $1', [CODE]);
  });
});
