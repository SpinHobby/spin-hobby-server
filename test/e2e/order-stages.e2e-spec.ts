import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { shopDayOf } from '../../src/common/shop-time.js';
import { OrdersService } from '../../src/modules/orders/orders.service.js';
import { mockFetch, seedProduct } from '../support/harness.js';
import { address, startShop } from '../support/shop.js';

/*
 * One stage for an order everywhere (order-stage.ts): the admin's list and drawer, the CSV export, the packing slip and the buyer's own
 * order page agree for a pickup order (to pick up, ready, collected), a cancelled order, a fully refunded one and a partly refunded one,
 * and offer only the actions that fit. Also: "Put items back on sale" only for refunds the refund tools recorded, the cancel email
 * says cancelled and refunded with the amount, and sales by source takes refunds off. And what the buyer's answers say of an order paid
 * after it was cancelled.
 */
const shop = await startShop();
afterAll(shop.close);
const { http, pglite, owner, shopper } = shop;

const BUYER = 'fan@example.com'; // the shopper's own email, so their orders are theirs
const unique = () => Math.random().toString(36).slice(2, 10);
const saved = {
  LOCAL_PICKUP: process.env.LOCAL_PICKUP,
  LOCAL_PICKUP_INSTRUCTIONS: process.env.LOCAL_PICKUP_INSTRUCTIONS,
};
beforeAll(async () => {
  process.env.LOCAL_PICKUP = 'on';
  process.env.LOCAL_PICKUP_INSTRUCTIONS =
    'Spin Hobby, 123 Example St NW, Calgary. Weekdays 4-7 pm.';
  await http
    .put('/admin/settings')
    .set('Authorization', owner.auth)
    .send({ payment_provider: 'paypal' })
    .expect(200);
});
afterEach(() => {
  process.env.LOCAL_PICKUP = 'on';
});
afterAll(() => {
  for (const [key, value] of Object.entries(saved))
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
});

let n = 0;
/** A new one-of-a-kind product to buy (each test buys its own). */
const product = async () =>
  seedProduct(pglite, {
    id: `STG${++n}`,
    name: `Stage Figure ${n}`,
    category: 'Scale Figures',
    priceCents: 4000,
    stock: 1,
  });

/** PayPal and Resend, faked; every call is kept in `calls`. */
const providers = () =>
  mockFetch({
    '/v1/oauth2/token': () => ({ access_token: 'tok' }),
    '/captures/': () => ({ id: `R-${unique()}`, status: 'COMPLETED' }),
    '/capture': (_init, url) => ({
      status: 'COMPLETED',
      purchase_units: [
        { payments: { captures: [{ id: `CAP-${/orders\/([^/]+)\//.exec(url)![1]}` }] } },
      ],
      links: [],
    }),
    '/v2/checkout/orders': () => ({ id: `PP-${unique()}` }),
    'api.resend.com': () => ({ id: `e-${unique()}` }),
  });
let fake = providers();
afterAll(() => fake.restore());

/** Buys one new product as the signed-in shopper, shipped or picked up, paid through PayPal unless `pay` is false; the order's number. */
async function buy(delivery: 'ship' | 'pickup' = 'ship', pay = true) {
  const variationId = await product();
  const intent = await http
    .post('/checkout/intent')
    .set('Authorization', shopper.auth)
    .send({
      quote: {
        items: [{ variationId, quantity: 1 }],
        shippingMethod: 'standard',
        country: 'CA',
        province: 'AB',
        ...(delivery === 'pickup' ? { delivery } : {}),
      },
      email: BUYER,
      billing: { ...address, phone: '+1 403-555-0100' },
      shipping: { ...address, phone: '+1 403-555-0100' },
    })
    .expect(200);
  if (pay)
    await http
      .post('/paypal/capture')
      .send({ paypalOrderId: intent.body.paypalOrderId })
      .expect(200);
  return intent.body.orderId as number;
}

const as = { Authorization: owner.auth };
const post = (path: string, body: object = {}) => http.post(path).set(as).send(body);
const detail = async (id: number) =>
  (await http.get(`/admin/orders/${id}`).set(as).expect(200)).body.order;
const inList = async (id: number, view = 'all') => {
  const res = await http.get(`/admin/orders?view=${view}&limit=100`).set(as).expect(200);
  return (res.body.items as { id: number }[]).find((o) => o.id === id) as
    Record<string, unknown> | undefined;
};
const today = shopDayOf(new Date());
const csvStatus = async (id: number) => {
  const res = await http
    .get(`/admin/orders/export.csv?from=${today}&to=${today}`)
    .set(as)
    .buffer(true)
    .parse((r, done) => {
      const chunks: Buffer[] = [];
      r.on('data', (c: Buffer) => chunks.push(c));
      r.on('end', () => done(null, Buffer.concat(chunks).toString('utf8')));
    })
    .expect(200);
  const line = (res.body as string).split('\r\n').find((l) => l.startsWith(`${id},`));
  return line?.split(',')[2];
};
const slip = async (id: number) =>
  (await http.get(`/admin/orders/${id}/packing-slip`).set(as).expect(200)).body.html as string;
const slips = async (ids: number[]) =>
  (
    await http
      .get(`/admin/orders/packing-slips?ids=${ids.join(',')}`)
      .set(as)
      .expect(200)
  ).text;
const mine = async (id: number) =>
  (await http.get('/orders').set('Authorization', shopper.auth).expect(200)).body.items.find(
    (o: { id: number }) => o.id === id,
  );
const buyerStage = async (id: number) => {
  const own = (await http.get(`/orders/${id}`).set('Authorization', shopper.auth).expect(200)).body;
  const found = (await http.get('/orders/lookup').query({ order: id, email: BUYER }).expect(200))
    .body;
  const signedIn = (own.order ?? own).stage as string;
  const guest = (found.order ?? found).stage as string;
  expect(guest).toBe(signedIn);
  expect((await mine(id)).stage).toBe(signedIn);
  return signedIn;
};

/** Every place an order's stage shows, at once. */
async function everywhere(id: number) {
  const order = await detail(id);
  const row = await inList(id);
  return {
    drawer: order.stage_label as string,
    list: row?.stage_label as string,
    actions: order.actions as string[],
    csv: await csvStatus(id),
    slip: /Status: ([^<·]+)/.exec(await slip(id))?.[1]?.trim(),
    buyer: await buyerStage(id),
  };
}

describe('a pickup order', () => {
  it('reads To pick up, then Ready for pickup, then Picked up in the list, its view, the drawer, the CSV, the slip and for the buyer', async () => {
    const id = await buy('pickup');
    expect(await everywhere(id)).toEqual({
      drawer: 'To pick up',
      list: 'To pick up',
      actions: ['pickup_ready', 'picked_up', 'refund', 'cancel'],
      csv: 'To pick up',
      slip: 'To pick up',
      buyer: 'to_pick_up',
    });
    expect((await inList(id, 'to-pick-up'))?.stage_label).toBe('To pick up');
    expect(await inList(id, 'to-ship')).toBeUndefined();
    // never shipped: the ship step refuses it
    await post(`/admin/orders/${id}/ship`, { trackingNumber: 'X1', carrier: 'UPS' }).expect(400);

    await post(`/admin/orders/${id}/pickup-ready`).expect(200);
    expect(await everywhere(id)).toEqual({
      drawer: 'Ready for pickup',
      list: 'Ready for pickup',
      actions: ['pickup_ready', 'picked_up', 'refund', 'cancel'],
      csv: 'Ready for pickup',
      slip: 'Ready for pickup',
      buyer: 'ready_for_pickup',
    });
    expect((await inList(id, 'to-pick-up'))?.stage_label).toBe('Ready for pickup');

    await post(`/admin/orders/${id}/picked-up`).expect(200);
    expect(await everywhere(id)).toEqual({
      drawer: 'Picked up',
      list: 'Picked up',
      actions: ['refund'],
      csv: 'Picked up',
      slip: 'Picked up',
      buyer: 'picked_up',
    });
    expect(await inList(id, 'to-pick-up')).toBeUndefined();
    expect((await inList(id, 'shipped'))?.stage_label).toBe('Picked up');
  });
});

describe('a cancelled order', () => {
  it('reads Cancelled with its refunded amount, offers nothing more, and its email says cancelled and refunded with the amount', async () => {
    const id = await buy();
    const before = await detail(id);
    fake.restore();
    fake = providers();
    await post(`/admin/orders/${id}/cancel`, { requestKey: `stage-test-cancel-${id}` }).expect(200);
    const order = await detail(id);
    expect(order).toMatchObject({
      status: 'refunded', // the database's status is unchanged: only what it is called
      stage: 'cancelled',
      stage_label: 'Cancelled',
      refunded_cents: before.total_cents,
      partly_refunded: false,
      actions: [], // items went back with the cancel, so not even "Put items back on sale"
    });
    expect(await everywhere(id)).toMatchObject({
      list: 'Cancelled',
      csv: 'Cancelled',
      slip: 'Cancelled',
      buyer: 'cancelled',
    });
    expect(await slip(id)).toContain('Cancelled and refunded: do not pack or hand over.');
    const amount = `$${(before.total_cents / 100).toFixed(2)}`;
    const mail = fake.calls.find((c) => c.url.includes('api.resend.com'))!.body;
    expect(mail.subject).toBe(
      `Your Spin Hobby order #${id} has been cancelled and refunded (${amount})`,
    );
    expect(mail.html).toContain(`cancelled and refunded in full: <strong>${amount}</strong>`);
    // and the endpoints agree with the missing buttons
    await post(`/admin/orders/${id}/refund`).expect(400);
    await post(`/admin/orders/${id}/ship`, { trackingNumber: 'X1', carrier: 'UPS' }).expect(400);
  });
});

describe('a checkout let go before payment', () => {
  it('reads Cancelled with nothing refunded, and its slip says it was never paid, not refunded', async () => {
    const id = await buy('ship', false);
    expect(await detail(id)).toMatchObject({ status: 'pending', stage: 'pending' });
    await post(`/admin/orders/${id}/cancel`, { requestKey: `stage-test-letgo-${id}` }).expect(200);
    // the drawer words its callout from these: status 'cancelled' with nothing refunded is "Cancelled before payment"
    expect(await detail(id)).toMatchObject({
      status: 'cancelled',
      stage: 'cancelled',
      stage_label: 'Cancelled',
      refunded_cents: 0,
      actions: [],
    });
    const html = await slip(id);
    expect(html).toContain('Cancelled before payment: do not pack.');
    expect(html).not.toContain('refunded');
  });
});

describe('an order paid after it was cancelled', () => {
  /** Staff cancel the unpaid checkout, then its payment still arrives. */
  const paidLate = async (delivery: 'ship' | 'pickup') => {
    const id = await buy(delivery, false);
    await post(`/admin/orders/${id}/cancel`, { requestKey: `stage-test-late-${id}` }).expect(200);
    await shop.app.get(OrdersService).markPaid(id, `LATE-PAY-${id}`, null, {});
    return id;
  };
  /** The after-cancel fact in each of the buyer's answers, which carry nothing else of the event. */
  const told = async (id: number) => {
    const guest = { order: id, email: BUYER };
    const own = await http.get(`/orders/${id}`).set('Authorization', shopper.auth).expect(200);
    const lookup = await http.get('/orders/lookup').query(guest).expect(200);
    const confirmation = await http.get('/orders/confirmation').query(guest).expect(200);
    const row = await mine(id);
    expect(JSON.stringify([own.body, lookup.body, confirmation.body, row])).not.toMatch(
      /LATE-PAY|paid_after_cancel|cancelled_by|charge_unanswered|payment_id/,
    );
    return {
      confirmation: confirmation.body.order.afterCancel,
      lookup: lookup.body.order.afterCancel,
      own: own.body.order.after_cancel,
      list: row.after_cancel,
    };
  };
  const everyAnswer = (fact: boolean) => ({
    confirmation: fact,
    lookup: fact,
    own: fact,
    list: fact,
  });

  it('says so to the buyer until it ships', async () => {
    const id = await paidLate('ship');
    expect(await told(id)).toEqual(everyAnswer(true));
    await post(`/admin/orders/${id}/ship`, { trackingNumber: 'X1', carrier: 'UPS' }).expect(200);
    expect(await told(id)).toEqual(everyAnswer(false));
  });

  it("says so for a pickup, with its instructions, until it is ready (its status stays 'paid')", async () => {
    const id = await paidLate('pickup');
    expect(await told(id)).toEqual(everyAnswer(true));
    const confirmation = await http
      .get('/orders/confirmation')
      .query({ order: id, email: BUYER })
      .expect(200);
    expect(confirmation.body.order.pickup.instructions).toContain('123 Example St NW');
    await post(`/admin/orders/${id}/pickup-ready`).expect(200);
    expect((await detail(id)).status).toBe('paid');
    expect(await told(id)).toEqual(everyAnswer(false));
  });

  it('stops saying so once it is cancelled and refunded', async () => {
    const id = await paidLate('ship');
    await post(`/admin/orders/${id}/cancel`, { requestKey: `stage-test-back-${id}` }).expect(200);
    expect(await told(id)).toEqual(everyAnswer(false));
    expect(await buyerStage(id)).toBe('cancelled');
  });

  it('never says so of an order that was paid in time', async () => {
    expect(await told(await buy())).toEqual(everyAnswer(false));
  });
});

describe('refunds', () => {
  it('a part refund keeps the stage and actions; refunding the rest makes it Refunded, not Cancelled', async () => {
    const id = await buy();
    await post(`/admin/orders/${id}/refund`, {
      amountCents: 500,
      requestKey: `stage-test-part-${id}`,
    }).expect(200);
    expect(await detail(id)).toMatchObject({
      stage: 'to_ship',
      stage_label: 'To ship',
      partly_refunded: true,
      refunded_cents: 500,
      actions: ['ship', 'refund', 'cancel'],
    });
    expect(await everywhere(id)).toMatchObject({
      list: 'To ship',
      csv: 'To ship',
      buyer: 'to_ship',
    });
    expect((await mine(id)).refunded_cents).toBe(500);

    await post(`/admin/orders/${id}/refund`, {
      restock: false,
      requestKey: `stage-test-rest-${id}`,
    }).expect(200);
    expect(await everywhere(id)).toEqual({
      drawer: 'Refunded',
      list: 'Refunded',
      // recorded by the refund tools with the items left off sale: they can go back
      actions: ['restock'],
      csv: 'Refunded',
      slip: 'Refunded',
      buyer: 'refunded',
    });
    expect((await inList(id, 'refunded'))?.stage).toBe('refunded');
  });

  it('"Put items back on sale" works for a refund the refund tools recorded, and is refused for one from before them', async () => {
    const recorded = await buy();
    await post(`/admin/orders/${recorded}/refund`, {
      restock: false,
      requestKey: `stage-test-rec-${recorded}`,
    }).expect(200);
    expect((await detail(recorded)).actions).toEqual(['restock']);
    expect((await post(`/admin/orders/${recorded}/restock`).expect(200)).body).toMatchObject({
      restocked: true,
    });
    expect((await detail(recorded)).actions).toEqual([]);

    // an order refunded before the refund tools: status 'refunded', a 'refunded' event without a refund number, and the copied
    // order_refunds row that migration 20261218010000 made for it; restocked_at was never set
    const old = await buy();
    const { total_cents: total } = await detail(old);
    await pglite.query("update public.orders set status = 'refunded' where id = $1", [old]);
    await pglite.query(
      "insert into public.order_events (order_id, event_type, data) values ($1, 'refunded', $2)",
      [old, JSON.stringify({ amount_cents: total })],
    );
    await pglite.query(
      "insert into public.order_refunds (order_id, seq, amount_cents, status, completed_at) values ($1, 1, $2, 'completed', now())",
      [old, total],
    );
    expect(await detail(old)).toMatchObject({ stage: 'refunded', actions: [] });
    const refused = await post(`/admin/orders/${old}/restock`).expect(409);
    expect(refused.body.code).toBe('REFUND_TOO_OLD_TO_RESTOCK');
    expect(
      (
        await pglite.query<{ restocked_at: string | null }>(
          'select restocked_at from public.orders where id = $1',
          [old],
        )
      ).rows[0].restocked_at,
    ).toBeNull();
  });

  it('"Put items back on sale" is neither offered nor done for an order refunded in part before the refund tools and in full after', async () => {
    const id = await buy();
    // the part refund from before the refund tools: a 'refunded' event without a refund number, and its copied order_refunds row
    await pglite.query(
      "insert into public.order_events (order_id, event_type, data) values ($1, 'refunded', $2)",
      [id, JSON.stringify({ amount_cents: 500 })],
    );
    await pglite.query(
      "insert into public.order_refunds (order_id, seq, amount_cents, status, completed_at) values ($1, 1, 500, 'completed', now())",
      [id],
    );
    await post(`/admin/orders/${id}/refund`, {
      restock: false,
      requestKey: `stage-test-mixed-${id}`,
    }).expect(200);
    expect(await detail(id)).toMatchObject({ status: 'refunded', stage: 'refunded', actions: [] });
    const refused = await post(`/admin/orders/${id}/restock`).expect(409);
    expect(refused.body.code).toBe('REFUND_TOO_OLD_TO_RESTOCK');
  });

  it('a batch of packing slips prints each order’s stage', async () => {
    const shipped = await buy();
    const pickup = await buy('pickup');
    const html = await slips([shipped, pickup]);
    expect(html).toContain('Status: To ship');
    expect(html).toContain('Status: To pick up');
  });
});

describe('sales by source takes refunds off', () => {
  it('counts a part-refunded order at what it kept, and a fully refunded one at nothing', async () => {
    const report = async () =>
      (await http.get('/admin/analytics/sources?days=7').set(as).expect(200)).body.totals as {
        orders: number;
        revenueCents: number;
      };
    const start = await report();
    const id = await buy();
    const { total_cents: total } = await detail(id);
    const bought = await report();
    expect(bought.revenueCents - start.revenueCents).toBe(total);
    await post(`/admin/orders/${id}/refund`, {
      amountCents: 1234,
      requestKey: `stage-test-src-${id}`,
    }).expect(200);
    const part = await report();
    expect(part.revenueCents - start.revenueCents).toBe(total - 1234);
    expect(part.orders).toBe(bought.orders);
    await post(`/admin/orders/${id}/refund`, { requestKey: `stage-test-src-all-${id}` }).expect(
      200,
    );
    expect((await report()).revenueCents).toBe(start.revenueCents);
  });
});
