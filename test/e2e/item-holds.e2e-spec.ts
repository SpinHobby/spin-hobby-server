import { afterAll, afterEach, beforeEach, describe, expect, it } from 'vitest';
import { CartReminderService } from '../../src/modules/reminders/cart-reminder.service.js';
import { RestockNewsService } from '../../src/modules/reminders/restock-news.service.js';
import { mockFetch, seedProduct } from '../support/harness.js';
import { address, startShop } from '../support/shop.js';
import { squarePayments } from '../support/square-payments.js';

/*
 * ITEM_HOLDS: a found item kept for the shopper who asked for it (orders/item-holds.ts). Square and Resend are faked; every test uses
 * its own products.
 */
process.env.PAYMENT_RECOVERY_INTERVAL_MINUTES = '0';
const shop = await startShop();
afterAll(() => shop.close());
const { http, pglite, staff, owner, shopper } = shop;
const asStaff = { Authorization: staff.auth };
await http
  .put('/admin/settings')
  .set('Authorization', owner.auth)
  .send({ payment_provider: 'square' })
  .expect(200);

/** How Resend answers, by the address written to. */
let resend: (to: string) => unknown = () => ({ id: 'e' });
/** How Square answers a charge. */
let charge: () => unknown;
const payments = squarePayments();
let net: ReturnType<typeof mockFetch>;
let n = 0;
beforeEach(() => {
  process.env.ITEM_HOLDS = 'on';
  resend = () => ({ id: 'e' });
  charge = () => ({
    payment: { id: `SQ-${++n}`, status: 'COMPLETED', receipt_url: 'https://sq/r' },
  });
  net = mockFetch({
    '/v2/orders': () => ({ order: { id: `SQ-ORDER-${++n}`, version: 1 } }),
    '/v2/payments/': payments.lookup,
    '/v2/payments': (init) => payments.charge(init, charge()),
    'api.resend.com': (init) => resend(JSON.parse(String(init?.body)).to[0]),
  });
});
afterEach(() => {
  net.restore();
  delete process.env.ITEM_HOLDS;
  delete process.env.RESTOCK_EMAILS;
});

/** A sold item that `names` asked for, and a listing of it with `stock` units. */
const asked = async (names: string[], stock = 1) => {
  const id = `KEEP${++n}`;
  const seed = (suffix: string, units: number) =>
    seedProduct(pglite, {
      id: id + suffix,
      name: `Figure ${id}${suffix}`,
      category: 'Figures',
      priceCents: 5000,
      stock: units,
    });
  await seed('OLD', 0);
  await seed('NEW', stock);
  for (const name of names)
    await http
      .post('/requests')
      .send({ productId: `${id}OLD`, email: `${name}.${id.toLowerCase()}@example.com` })
      .expect(200);
  const { rows } = await pglite.query<{ id: string; email: string }>(
    'select id, email from public.item_requests where square_item_id = $1',
    [`${id}OLD`],
  );
  return {
    old: `${id}OLD`,
    listing: `${id}NEW`,
    variation: `${id}NEW_V`,
    requestOf: (name: string) => rows.find((r) => r.email.startsWith(`${name}.`))!.id,
  };
};
type Asked = Awaited<ReturnType<typeof asked>>;
const answer = (item: Asked, keepFor?: string, holdDays: unknown = 3) =>
  http
    .post(`/admin/requests/${item.old}/answer`)
    .set(asStaff)
    .send({
      found: true,
      buyProductId: item.listing,
      ...(keepFor ? { holdRequestId: item.requestOf(keepFor), holdDays } : {}),
    });
/** The emails to `name`, as HTML. */
const emailsTo = (name: string) =>
  net.calls
    .filter((c) => c.url.includes('api.resend.com') && c.body.to[0].startsWith(`${name}.`))
    .map((c) => String(c.body.html));
const tokenIn = (html: string) => /#kept=([A-Za-z0-9_-]{43})"/.exec(html)?.[1];
/** Keeps one for ana and returns the token in her email. */
const keepForAna = async (item: Asked) => {
  await answer(item, 'ana').expect(200);
  return tokenIn(emailsTo('ana').at(-1)!)!;
};
const cart = (variationId: string, quantity = 1) => ({
  items: [{ variationId, quantity }],
  shippingMethod: 'standard',
  country: 'CA',
  province: 'AB',
});
const quote = async (variationId: string, itemHolds?: unknown, quantity = 1) =>
  (
    await http
      .post('/cart/quote')
      .send({ ...cart(variationId, quantity), ...(itemHolds === undefined ? {} : { itemHolds }) })
      .expect(200)
  ).body;
const codes = (body: any) => (body.warnings ?? body.quote.warnings).map((w: any) => w.code);
const intent = (variationId: string, itemHolds?: string[], holdToken?: string, quantity = 1) =>
  http.post('/checkout/intent').send({
    quote: cart(variationId, quantity),
    email: 'buyer@example.com',
    billing: address,
    shipping: address,
    ...(itemHolds ? { itemHolds } : {}),
    ...(holdToken ? { holdToken } : {}),
  });
const pay = (orderId: number) =>
  http
    .post('/square/payments')
    .send({ orderId, email: 'buyer@example.com', sourceId: 'cnon:card' });
const kept = async (...tokens: string[]) =>
  (await http.post('/cart/kept').send({ tokens }).expect(200)).body.items;
const shown = async (item: Asked) =>
  (await http.get(`/square/catalog/${item.listing}`).expect(200)).body.item;
const holdOf = async (item: Asked) =>
  (
    await pglite.query<any>('select * from public.item_holds where square_variation_id = $1', [
      item.variation,
    ])
  ).rows;
const statusOf = async (orderId: number) =>
  (await pglite.query<any>('select status from public.orders where id = $1', [orderId])).rows[0]
    .status;
const adminHolds = async (item: Asked) =>
  (await http.get('/admin/requests').set(asStaff).expect(200)).body.holds.filter(
    (h: any) => h.productId === item.listing,
  );
const setStock = (item: Asked, units: number) =>
  pglite.query(
    'update public.inventory_snapshots set quantity = $2 where square_variation_id = $1',
    [item.variation, units],
  );
/** The time of the hold is over. */
const runOut = (item: Asked) =>
  pglite.query(
    "update public.item_holds set created_at = now() - interval '4 days', expires_at = now() - interval '1 minute' where square_variation_id = $1",
    [item.variation],
  );

describe('keeping the last one for one of the people who asked', () => {
  it('emails that person a link and a time, the others today’s words, and stores only a hash', async () => {
    const item = await asked(['ana', 'ben']);
    const res = await answer(item, 'ana').expect(200);
    expect(res.body).toMatchObject({ sent: 2, failed: 0, unsure: 0 });
    const until = Date.parse(res.body.kept.until);
    expect(Math.abs(until - Date.now() - 3 * 86_400_000)).toBeLessThan(60_000);
    const [ana] = emailsTo('ana');
    const [ben] = emailsTo('ben');
    expect(ana).toContain('we are keeping it for you until');
    expect(ana).toContain('Calgary time');
    expect(ana).not.toContain('It is not held for you');
    expect(ben).toContain('It is not held for you: the first to check out gets it.');
    expect(ben).not.toContain('kept=');
    const token = tokenIn(ana)!;
    const [row] = await holdOf(item);
    expect(row).toMatchObject({ request_id: item.requestOf('ana'), quantity: 1, ended_at: null });
    const everything = await pglite.query(
      'select h::text from public.item_holds h union all select l::text from public.admin_logs l',
    );
    expect(JSON.stringify(everything.rows)).not.toContain(token);
  });

  it('lets that shopper alone buy it, on any device, and closes the hold with the payment', async () => {
    const item = await asked(['ana']);
    const token = await keepForAna(item);
    // everyone else: not available, whatever they send
    for (const wrong of [undefined, [], ['A'.repeat(43)], 'x', [42]])
      expect(codes(await quote(item.variation, wrong))).toEqual(['OUT_OF_STOCK']);
    expect((await intent(item.variation).expect(409)).body.code).toBe('CART_CHANGED');
    expect(await shown(item)).toMatchObject({ status: 'out', stockCount: 0, kept: true });
    expect(await kept('A'.repeat(43))).toEqual([]);
    // the shopper: it is theirs
    expect(await kept(token)).toMatchObject([
      { productId: item.listing, variationId: item.variation, available: true },
    ]);
    expect(codes(await quote(item.variation, [token]))).toEqual([]);
    const first = (await intent(item.variation, [token]).expect(200)).body;
    expect((await adminHolds(item))[0].state).toBe('checkout');
    expect(codes(await quote(item.variation))).toEqual(['OUT_OF_STOCK']);
    // the same link in another browser, with no proof of the first checkout: that one is let go
    expect(codes(await quote(item.variation, [token]))).toEqual([]);
    const second = (await intent(item.variation, [token]).expect(200)).body;
    expect(await statusOf(first.orderId)).toBe('cancelled');
    expect((await pay(first.orderId)).status).toBe(409);
    expect((await pay(second.orderId).expect(200)).body.status).toBe('paid');
    expect((await holdOf(item))[0]).toMatchObject({
      ended_reason: 'bought',
      order_id: second.orderId,
    });
    // used: the token proves nothing any more
    expect(await kept(token)).toEqual([]);
    expect(codes(await quote(item.variation, [token]))).toEqual(['OUT_OF_STOCK']);
    expect(await adminHolds(item)).toEqual([]);
  });

  it('two checkouts at the same moment: only the one with the token is made', async () => {
    const item = await asked(['ana']);
    const token = await keepForAna(item);
    const answers = await Promise.all([
      intent(item.variation),
      intent(item.variation, [token]),
      intent(item.variation),
    ]);
    expect(answers.map((r) => r.status)).toEqual([409, 200, 409]);
    expect((await pay(answers[1].body.orderId).expect(200)).body.status).toBe('paid');
  });

  it('a token is worth nothing for another item', async () => {
    const [a, b] = [await asked(['ana']), await asked(['ana'])];
    const token = await keepForAna(a);
    await keepForAna(b);
    expect(codes(await quote(b.variation, [token]))).toEqual(['OUT_OF_STOCK']);
  });

  it('after the time it is for everyone, with or without the token', async () => {
    const item = await asked(['ana']);
    const token = await keepForAna(item);
    await runOut(item);
    expect(await kept(token)).toEqual([]);
    expect(await adminHolds(item)).toEqual([]);
    expect((await shown(item)).status).not.toBe('out');
    const other = (await intent(item.variation).expect(200)).body;
    expect(codes(await quote(item.variation, [token]))).toEqual(['OUT_OF_STOCK']);
    expect((await pay(other.orderId).expect(200)).body.status).toBe('paid');
  });

  it('an unpaid checkout that runs out leaves the item kept', async () => {
    const item = await asked(['ana']);
    const token = await keepForAna(item);
    const { orderId } = (await intent(item.variation, [token]).expect(200)).body;
    await pglite.query(
      "update public.orders set created_at = now() - interval '2 hours' where id = $1",
      [orderId],
    );
    expect(codes(await quote(item.variation))).toEqual(['OUT_OF_STOCK']);
    expect(codes(await quote(item.variation, [token]))).toEqual([]);
  });
});

describe('with more than one in stock', () => {
  it('two in stock, one kept: one is for everyone, and the shopper’s own checkout takes only the kept one', async () => {
    const item = await asked(['ana'], 2);
    const token = await keepForAna(item);
    expect(await shown(item)).toMatchObject({ stockCount: 1 });
    expect((await shown(item)).status).not.toBe('out');
    expect((await quote(item.variation, undefined, 2)).lines[0].quantity).toBe(1);
    const ana = (await intent(item.variation, [token]).expect(200)).body;
    const other = (await intent(item.variation).expect(200)).body;
    expect(codes(await quote(item.variation))).toEqual(['OUT_OF_STOCK']);
    expect((await pay(other.orderId).expect(200)).body.status).toBe('paid');
    expect((await pay(ana.orderId).expect(200)).body.status).toBe('paid');
  });

  it('two kept and one sold at a booth: the first kept can still be bought, the other shows as broken', async () => {
    const item = await asked(['ana', 'ben'], 2);
    resend = (to) => (to.startsWith('ben.') ? new Response('{}', { status: 422 }) : { id: 'e' });
    const ana = await keepForAna(item);
    resend = () => ({ id: 'e' });
    await answer(item, 'ben').expect(200);
    const ben = tokenIn(emailsTo('ben').at(-1)!)!;
    await setStock(item, 1);
    expect((await adminHolds(item)).map((h: any) => h.state).sort()).toEqual(['broken', 'kept']);
    expect(codes(await quote(item.variation, [ben]))).toEqual(['OUT_OF_STOCK']);
    expect((await kept(ana, ben)).map((k: any) => k.available)).toEqual([true, true]);
    expect((await kept(ben))[0].available).toBe(false);
    const { orderId } = (await intent(item.variation, [ana]).expect(200)).body;
    expect((await pay(orderId).expect(200)).body.status).toBe('paid');
  });
});

describe('two kept for two shoppers', () => {
  /** One kept for ana, then one for ben; `between` runs after the first. */
  const keepBoth = async (stock: number, between?: (item: Asked, ana: string) => Promise<void>) => {
    const item = await asked(['ana', 'ben'], stock);
    resend = (to) => (to.startsWith('ben.') ? new Response('{}', { status: 422 }) : { id: 'e' });
    const ana = await keepForAna(item);
    await between?.(item, ana);
    resend = () => ({ id: 'e' });
    await answer(item, 'ben').expect(200);
    return { item, ana, ben: tokenIn(emailsTo('ben').at(-1)!)! };
  };

  it('each can buy their own one and not the other’s, whoever was first', async () => {
    const { item, ana, ben } = await keepBoth(2);
    for (const token of [ana, ben]) {
      const two = await quote(item.variation, [token], 2);
      expect(codes(two)).toEqual(['QTY_REDUCED']);
      expect(two.lines[0].quantity).toBe(1);
      expect((await intent(item.variation, [token], undefined, 2).expect(409)).body.code).toBe(
        'CART_CHANGED',
      );
      expect((await kept(token))[0].available).toBe(true);
    }
    expect((await adminHolds(item)).map((h: any) => h.state)).toEqual(['kept', 'kept']);
    const first = (await intent(item.variation, [ana]).expect(200)).body;
    expect(codes(await quote(item.variation, [ben]))).toEqual([]);
    const second = (await intent(item.variation, [ben]).expect(200)).body;
    expect((await adminHolds(item)).map((h: any) => h.state)).toEqual(['checkout', 'checkout']);
    expect((await pay(first.orderId).expect(200)).body.status).toBe('paid');
    expect((await pay(second.orderId).expect(200)).body.status).toBe('paid');
  });

  it('a third one that nobody needs is for either of them too', async () => {
    const { item, ana, ben } = await keepBoth(3);
    for (const token of [ana, ben]) {
      expect(codes(await quote(item.variation, [token], 2))).toEqual([]);
      expect((await quote(item.variation, [token], 3)).lines[0].quantity).toBe(2);
    }
  });

  it('a checkout for two that ran out of time cannot be paid once the other one is kept', async () => {
    let orderId = 0;
    const { item, ben } = await keepBoth(2, async (i, ana) => {
      orderId = (await intent(i.variation, [ana], undefined, 2).expect(200)).body.orderId;
      await pglite.query(
        "update public.orders set created_at = now() - interval '2 hours' where id = $1",
        [orderId],
      );
    });
    await pay(orderId).expect(409);
    expect(net.calls.filter((c) => c.url.endsWith('/v2/payments'))).toEqual([]);
    expect(codes(await quote(item.variation, [ben]))).toEqual([]);
  });
});

describe('when the unit is gone', () => {
  it('sold at a booth: the shopper sees sold out, is not charged, and staff see the hold as broken', async () => {
    const item = await asked(['ana']);
    const token = await keepForAna(item);
    const { orderId } = (await intent(item.variation, [token]).expect(200)).body;
    await setStock(item, 0);
    const refused = await pay(orderId).expect(409);
    expect(refused.body.error ?? refused.body.message).toMatch(/has just sold/);
    expect(net.calls.filter((c) => c.url.endsWith('/v2/payments'))).toEqual([]);
    const now = await quote(item.variation, [token]);
    expect(now.warnings[0].message).toMatch(/is sold out/);
    expect((await kept(token))[0].available).toBe(false);
    expect((await adminHolds(item))[0].state).toBe('broken');
  });

  it('nothing is kept, and nobody emailed, while someone else has the last one in their checkout', async () => {
    const item = await asked(['ana']);
    await intent(item.variation).expect(200);
    await answer(item, 'ana').expect(409);
    expect(emailsTo('ana')).toEqual([]);
    expect(await holdOf(item)).toEqual([]);
    const waiting = (await http.get('/admin/requests').set(asStaff)).body.items;
    expect(waiting.find((i: any) => i.productId === item.old).count).toBe(1);
  });
});

describe('a payment whose answer is unsure', () => {
  it('keeps the unit past the end of the hold, is never charged twice, and closes the hold when it lands', async () => {
    const item = await asked(['ana'], 2);
    const token = await keepForAna(item);
    const { orderId } = (await intent(item.variation, [token]).expect(200)).body;
    charge = () => new Response('{}', { status: 503 });
    await pay(orderId);
    expect(await statusOf(orderId)).toBe('pending');
    // the same link on another device: told it is being checked, although a second one is in stock
    expect((await quote(item.variation, [token])).paymentChecking).toBeTruthy();
    expect((await intent(item.variation, [token]).expect(504)).body.code).toBe(
      'PAYMENT_UNCONFIRMED',
    );
    await runOut(item);
    await setStock(item, 1);
    expect(codes(await quote(item.variation))).toEqual(['OUT_OF_STOCK']);
    expect((await quote(item.variation, [token])).paymentChecking).toBeTruthy();
    charge = () => ({
      payment: { id: 'SQ-LATE', status: 'COMPLETED', receipt_url: 'https://sq/r' },
    });
    expect((await pay(orderId).expect(200)).body.status).toBe('paid');
    expect((await holdOf(item))[0].ended_reason).toBe('bought');
  });
});

describe('emails that do not go out', () => {
  it('a refused one keeps nothing and waits again; answering once more makes one hold', async () => {
    const item = await asked(['ana', 'ben']);
    resend = (to) => (to.startsWith('ana.') ? new Response('{}', { status: 422 }) : { id: 'e' });
    const first = await answer(item, 'ana').expect(200);
    expect(first.body).toMatchObject({ sent: 1, failed: 1, kept: null });
    expect(await holdOf(item)).toEqual([]);
    expect(codes(await quote(item.variation))).toEqual([]);
    resend = () => ({ id: 'e' });
    const again = await answer(item, 'ana').expect(200);
    expect(again.body).toMatchObject({ sent: 1, failed: 0 });
    expect(again.body.kept.until).toBeTruthy();
    expect(await holdOf(item)).toHaveLength(1);
    await answer(item, 'ana').expect(404);
    expect(await holdOf(item)).toHaveLength(1);
    expect(emailsTo('ben')).toHaveLength(1);
  });

  it('one that may have arrived keeps the item, as its link may be in the shopper’s hands', async () => {
    const item = await asked(['ana']);
    resend = () => {
      throw new Error('timeout');
    };
    const res = await answer(item, 'ana').expect(200);
    expect(res.body).toMatchObject({ sent: 0, unsure: 1 });
    expect(res.body.kept.until).toBeTruthy();
    expect(await holdOf(item)).toHaveLength(1);
  });

  it('two presses at once make one hold and one email', async () => {
    const item = await asked(['ana']);
    const both = await Promise.all([answer(item, 'ana'), answer(item, 'ana')]);
    expect(both.filter((r) => r.status === 200)).toHaveLength(1);
    expect(await holdOf(item)).toHaveLength(1);
    expect(emailsTo('ana')).toHaveLength(1);
  });
});

describe('staff', () => {
  it('can release it early, which puts it on sale again', async () => {
    const item = await asked(['ana']);
    const token = await keepForAna(item);
    const [hold] = await adminHolds(item);
    expect(hold).toMatchObject({ state: 'kept', name: `Figure ${item.listing}` });
    expect(JSON.stringify(hold)).not.toContain('hash');
    const release = () => http.post(`/admin/requests/holds/${hold.id}/release`);
    await release().set('Authorization', shopper.auth).expect(403);
    await release().set(asStaff).expect(200);
    await release().set(asStaff).expect(409);
    await http.post('/admin/requests/holds/nope/release').set(asStaff).expect(404);
    expect(await kept(token)).toEqual([]);
    expect(codes(await quote(item.variation))).toEqual([]);
    expect((await holdOf(item))[0].ended_reason).toBe('released');
  });

  it('must pick one waiting person and 1 to 7 days; otherwise nobody is emailed', async () => {
    const item = await asked(['ana']);
    for (const days of [0, 8, 1.5, 'x', null]) await answer(item, 'ana', days).expect(400);
    const send = (body: object) =>
      http
        .post(`/admin/requests/${item.old}/answer`)
        .set(asStaff)
        .send({ found: true, buyProductId: item.listing, ...body });
    await send({ holdDays: 3 }).expect(400);
    await send({ holdDays: 3, holdRequestId: 'nope' }).expect(400);
    await send({ holdDays: 3, holdRequestId: '00000000-0000-4000-8000-000000000000' }).expect(409);
    await send({ holdDays: 3, holdRequestId: item.requestOf('ana'), found: false }).expect(400);
    await send({
      holdDays: 3,
      holdRequestId: item.requestOf('ana'),
      buyProductId: 'FIG1',
    }).expect(400);
    expect(emailsTo('ana')).toEqual([]);
  });

  it('picking nobody answers as before', async () => {
    const item = await asked(['ana']);
    const res = await answer(item).expect(200);
    expect(res.body).toEqual({ success: true, sent: 1, failed: 0, unsure: 0 });
    expect(emailsTo('ana')[0]).toContain('It is not held for you');
    expect(await holdOf(item)).toEqual([]);
  });
});

describe('other shoppers', () => {
  it('can press Notify me and Ask us to find one on it, and no restock email goes while it is kept', async () => {
    process.env.RESTOCK_EMAILS = 'on';
    const item = await asked(['ana']);
    await keepForAna(item);
    await http
      .post('/alerts')
      .send({ email: 'cat@example.com', variationId: item.variation })
      .expect((r) => expect(r.status).toBeLessThan(300));
    await http
      .post('/requests')
      .send({ productId: item.listing, email: 'cat@example.com' })
      .expect(200);
    await shop.app.get(RestockNewsService).sendDue();
    expect(JSON.stringify(net.calls)).not.toContain('cat@example.com');
    const listed = (await http.get(`/products?ids=${item.listing}`).expect(200)).body.items;
    expect(listed[0]).toMatchObject({ status: 'out', kept: true });
  });

  it('are not reminded of a kept item left in their cart, only of what they can buy', async () => {
    const [item, free] = [await asked(['ana']), await asked([])];
    const email = `cart.${item.listing.toLowerCase()}@example.com`;
    await http
      .post('/checkout/cart-reminder')
      .send({
        email,
        lines: [item, free].map((i) => ({ variationId: i.variation, quantity: 1 })),
      })
      .expect(200);
    await pglite.query(
      "update public.cart_reminders set updated_at = now() - interval '4 hours' where email = $1",
      [email],
    );
    await keepForAna(item);
    await shop.app.get(CartReminderService).sendDue();
    const [reminder] = emailsTo('cart');
    expect(reminder).toContain(`Figure ${free.listing}`);
    expect(reminder).not.toContain(`Figure ${item.listing}`);
  });
});

describe('with ITEM_HOLDS off', () => {
  it('nothing can be kept, a hold made before counts for nothing, and the answers have no new fields', async () => {
    const item = await asked(['ana', 'ben'], 1);
    const token = await keepForAna(item);
    const other = await asked(['ana']);
    process.env.ITEM_HOLDS = '';
    await answer(other, 'ana').expect(400);
    expect(codes(await quote(item.variation))).toEqual([]);
    expect(await kept(token)).toEqual([]);
    expect(await shown(item)).not.toHaveProperty('kept');
    expect((await shown(item)).status).not.toBe('out');
    const list = (await http.get('/admin/requests').set(asStaff).expect(200)).body;
    expect(Object.keys(list).sort()).toEqual(['items', 'success', 'waiting']);
    const sent = await answer(other).expect(200);
    expect(sent.body).toEqual({ success: true, sent: 1, failed: 0, unsure: 0 });
  });
});
