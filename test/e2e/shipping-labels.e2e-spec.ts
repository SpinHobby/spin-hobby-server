import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { mockFetch } from '../support/harness.js';
import { address, startShop } from '../support/shop.js';

const shop = await startShop();
afterAll(shop.close);
const { http, owner, staff, shopper, pglite } = shop;

const SETTINGS = ['EASYPOST_API_KEY', 'SHIPPING_LABELS', 'SHIP_FROM_STREET', 'SHIP_FROM_PHONE'];
const LABEL_URL = 'https://easypost-files.test/label.png';

/** Shipments numbered across the whole file, since EasyPost never gives two the same id. */
let shipmentNumber = 0;

/**
 * A stand-in for EasyPost that keeps shipments and sells each one's label once, as EasyPost does. `buying` and `reading` replace its
 * next answers (after the purchase really happened, or before), to lose or refuse them.
 */
function fakeEasyPost() {
  const shipments = new Map<string, Record<string, any>>();
  let sold = 0;
  const fake = {
    sold: () => sold,
    /** Before EasyPost does anything: a refusal or a failure. */
    beforeBuy: null as null | (() => Response),
    /** After it sold the label: the answer that arrives instead. */
    afterBuy: null as null | (() => Response),
    onRead: null as null | (() => Response),
    calls: [] as { url: string; body: any }[],
    restore: () => undefined as void,
  };
  const mock = mockFetch({
    'api.easypost.com': async (init, url) => {
      const [, id, buy] = /\/shipments(?:\/([^/]+))?(\/buy)?$/.exec(url)!;
      if (!id) {
        const n = ++shipmentNumber;
        const shipment = {
          id: `shp_${n}`,
          rates: [
            {
              id: `rate_${n}_x`,
              carrier: 'CanadaPost',
              service: 'Xpresspost',
              rate: '24.10',
              currency: 'CAD',
              delivery_days: 1,
            },
            {
              id: `rate_${n}_e`,
              carrier: 'CanadaPost',
              service: 'ExpeditedParcel',
              rate: '16.80',
              currency: 'CAD',
              delivery_days: 3,
            },
            {
              id: `rate_${n}_u`,
              carrier: 'USPS',
              service: 'Priority',
              rate: '9.00',
              currency: 'USD',
            },
          ],
          selected_rate: null,
          tracking_code: null,
          postage_label: null,
        };
        shipments.set(shipment.id, shipment);
        return shipment;
      }
      const shipment = shipments.get(id)!;
      if (!buy) return fake.onRead?.() ?? shipment;
      if (fake.beforeBuy) return fake.beforeBuy();
      if (shipment.postage_label) return refusal(422, 'Postage already exists for this shipment.');
      const { rate } = JSON.parse(init!.body as string);
      // time for a second press to arrive while the first is still being answered
      await new Promise((done) => setTimeout(done, 50));
      sold++;
      Object.assign(shipment, {
        selected_rate: shipment.rates.find((r: { id: string }) => r.id === rate.id),
        tracking_code: `TRACK-${id}`,
        postage_label: { label_url: LABEL_URL },
      });
      return fake.afterBuy?.() ?? shipment;
    },
  });
  fake.calls = mock.calls;
  fake.restore = mock.restore;
  return fake;
}
const refusal = (status: number, message: string) =>
  new Response(JSON.stringify({ error: { code: 'X', message } }), { status });

let easypost: ReturnType<typeof fakeEasyPost>;

/** A paid order of one Miku Prize Figure to Edmonton, changed as each case needs. */
async function order(set: Record<string, unknown> = {}) {
  const values: Record<string, unknown> = {
    status: 'paid',
    provider: 'paypal',
    subtotal_cents: 3900,
    shipping_cents: 899,
    total_cents: 4799,
    shipping_method: 'standard',
    billing_email: 'fan@example.com',
    billing_address: JSON.stringify({ ...address, phone: '780-555-0101' }),
    shipping_address: JSON.stringify(address),
    paid_at: new Date().toISOString(),
    ...set,
  };
  const names = Object.keys(values);
  const { rows } = await pglite.query<{ id: number }>(
    `insert into public.orders (${names.join(', ')}) values (${names.map((_, i) => `$${i + 1}`).join(', ')}) returning id`,
    Object.values(values),
  );
  await pglite.query(
    `insert into public.order_items (order_id, square_item_id, square_variation_id, name, unit_price_cents, quantity)
     values ($1, 'PRZ1', 'PRZ1_V', 'Miku Prize Figure', 3900, 1)`,
    [rows[0].id],
  );
  return rows[0].id;
}
const get = (id: number, who = owner) =>
  http.get(`/admin/orders/${id}/shipping-label`).set('Authorization', who.auth);
const rates = (id: number, who = owner) =>
  http.post(`/admin/orders/${id}/shipping-label/rates`).set('Authorization', who.auth);
const buy = (id: number, body: object, who = owner) =>
  http.post(`/admin/orders/${id}/shipping-label/buy`).set('Authorization', who.auth).send(body);
/** Fetches the prices and returns the purchase of the cheapest. */
async function choose(id: number) {
  const { body } = await rates(id).expect(200);
  return { shipmentId: body.shipmentId, rateId: body.rates[0].id, cents: body.rates[0].cents };
}
/** As if the last attempt was made a while ago. */
const later = (id: number) =>
  pglite.query(
    "update public.order_shipping_labels set attempted_at = now() - interval '2 minutes' where order_id = $1",
    [id],
  );

beforeAll(async () => {
  await http
    .put('/admin/settings')
    .set('Authorization', owner.auth)
    .send({ ship_from_postal: 'T2P 1J9', ship_from_city: 'Calgary', ship_from_province: 'AB' })
    .expect(200);
});
beforeEach(() => {
  Object.assign(process.env, {
    EASYPOST_API_KEY: 'EZTK_fake',
    SHIPPING_LABELS: 'on',
    SHIP_FROM_STREET: '1 Shop Street',
    SHIP_FROM_PHONE: '403-555-0100',
  });
  easypost = fakeEasyPost();
});
afterEach(() => {
  easypost.restore();
  for (const name of SETTINGS) delete process.env[name];
});

describe('buying a shipping label', () => {
  it('shows the prices, buys the confirmed one and keeps what was bought', async () => {
    const id = await order();
    expect((await get(id).expect(200)).body).toMatchObject({ canBuy: true, label: null });

    const quote = await rates(id).expect(200);
    expect(quote.body).toMatchObject({
      shipmentId: 'shp_1',
      parcel: { weightG: 650, lengthCm: 30, widthCm: 20, heightCm: 15 },
      rates: [
        {
          id: 'rate_1_e',
          carrier: 'Canada Post',
          service: 'Expedited Parcel',
          cents: 1680,
          days: 3,
        },
        { id: 'rate_1_x', carrier: 'Canada Post', service: 'Xpresspost', cents: 2410, days: 1 },
      ],
    });
    expect(easypost.calls[0].body.shipment).toMatchObject({
      from_address: {
        name: 'Spin Hobby',
        street1: '1 Shop Street',
        city: 'Calgary',
        state: 'AB',
        zip: 'T2P 1J9',
        country: 'CA',
        phone: '403-555-0100',
      },
      to_address: {
        name: 'Aki Tanaka',
        street1: '10 Jasper Ave',
        city: 'Edmonton',
        state: 'AB',
        zip: 'T5J 0N3',
        country: 'CA',
        phone: '780-555-0101',
      },
    });
    expect(easypost.sold()).toBe(0);
    // prices alone are no label yet
    expect((await get(id).expect(200)).body).toMatchObject({ canBuy: true, label: null });

    const bought = await buy(id, {
      shipmentId: 'shp_1',
      rateId: 'rate_1_x',
      cents: 2410,
    }).expect(200);
    const label = {
      status: 'bought',
      carrier: 'Canada Post',
      service: 'Xpresspost',
      costCents: 2410,
      trackingNumber: 'TRACK-shp_1',
      labelUrl: LABEL_URL,
    };
    expect(bought.body).toMatchObject({ replayed: false, label });
    expect((await get(id, staff).expect(200)).body).toMatchObject({ canBuy: false, label });

    // the order waits for the Ship step, and the purchase is in its history and the admin log
    const kept = await pglite.query(
      `select o.status, o.tracking_number, e.actor_id, e.data, l.action
         from public.orders o
         join public.order_events e on e.order_id = o.id and e.event_type = 'label_bought'
         join public.admin_logs l on l.target = o.id::text and l.action = 'order.label_bought'
        where o.id = $1`,
      [id],
    );
    expect(kept.rows).toEqual([
      {
        status: 'paid',
        tracking_number: null,
        actor_id: owner.id,
        data: {
          carrier: 'Canada Post',
          service: 'Xpresspost',
          cost_cents: 2410,
          tracking_number: 'TRACK-shp_1',
        },
        action: 'order.label_bought',
      },
    ]);
  });

  it('is the owner’s: staff see the label but cannot price or buy one, and shoppers see nothing', async () => {
    const id = await order();
    await rates(id, staff).expect(403);
    await buy(id, { shipmentId: 'shp_1', rateId: 'rate_1_e', cents: 1680 }, staff).expect(403);
    await get(id, shopper).expect(403);
    expect(easypost.calls).toHaveLength(0);
  });

  it.each([
    ['the setting is off', 'SHIPPING_LABELS'],
    ['there is no key', 'EASYPOST_API_KEY'],
  ])('refuses while %s', async (_why, name) => {
    const id = await order();
    const chosen = await choose(id);
    delete process.env[name];
    expect((await get(id).expect(200)).body).toMatchObject({ canBuy: false, label: null });
    expect((await rates(id).expect(403)).body.code).toBe('SHIPPING_LABELS_OFF');
    expect((await buy(id, chosen).expect(403)).body.code).toBe('SHIPPING_LABELS_OFF');
    expect(easypost.sold()).toBe(0);
  });

  it('needs the whole return address and the whole shipping address', async () => {
    const noStreet = await order({
      shipping_address: JSON.stringify({ ...address, address1: '' }),
    });
    expect((await rates(noStreet).expect(400)).body.error).toContain('not complete');
    delete process.env.SHIP_FROM_STREET;
    expect((await rates(await order()).expect(409)).body.error).toContain('SHIP_FROM_STREET');
    expect(easypost.calls).toHaveLength(0);
  });

  it.each([
    ['a pickup', { delivery_method: 'pickup' }],
    ['an unpaid', { status: 'pending', paid_at: null }],
    ['a cancelled', { status: 'cancelled' }],
    ['a refunded', { status: 'refunded' }],
    ['a shipped', { status: 'shipped', shipped_at: new Date().toISOString() }],
    ['a US', { shipping_address: JSON.stringify({ ...address, country: 'US' }) }],
  ])('refuses %s order, also when it became one after the prices were shown', async (_w, set) => {
    const refused = await order(set);
    expect((await get(refused).expect(200)).body.canBuy).toBe(false);
    await rates(refused).expect(400);

    const id = await order();
    const chosen = await choose(id);
    for (const [column, value] of Object.entries(set))
      await pglite.query(`update public.orders set ${column} = $2 where id = $1`, [id, value]);
    await buy(id, chosen).expect(400);
    expect(easypost.sold()).toBe(0);
  });

  it('refuses an order whose full refund is still waiting for its answer', async () => {
    const id = await order();
    await pglite.query(
      "insert into public.order_refunds (order_id, seq, amount_cents, status) values ($1, 1, 4799, 'pending')",
      [id],
    );
    await rates(id).expect(400);
  });

  it('buys only at a price it gave, for the latest prices', async () => {
    const id = await order();
    const first = await choose(id);
    expect((await buy(id, { ...first, cents: 1 }).expect(409)).body.code).toBe(
      'LABEL_PRICES_CHANGED',
    );
    await buy(id, { ...first, rateId: 'rate_of_another' }).expect(409);
    const second = await choose(id);
    expect(second.shipmentId).not.toBe(first.shipmentId);
    await buy(id, first).expect(409);
    expect(easypost.sold()).toBe(0);
    await buy(id, second).expect(200);
    expect(easypost.sold()).toBe(1);
  });
});

describe('an order never gets two labels', () => {
  it('when the button is pressed twice at once, or again later', async () => {
    const id = await order();
    const chosen = await choose(id);
    const answers = await Promise.all([buy(id, chosen), buy(id, chosen)]);
    expect(answers.map((a) => a.status).sort()).toEqual([200, 409]);
    expect(answers.find((a) => a.status === 409)!.body.code).toBe('LABEL_IN_PROGRESS');

    const again = await buy(id, chosen).expect(200);
    expect(again.body).toMatchObject({
      replayed: true,
      label: { trackingNumber: `TRACK-${chosen.shipmentId}` },
    });
    expect((await rates(id).expect(409)).body.code).toBe('LABEL_EXISTS');
    expect(easypost.sold()).toBe(1);
  });

  it('when EasyPost sold the label but its answer was lost', async () => {
    const id = await order();
    const chosen = await choose(id);
    easypost.afterBuy = () => {
      throw new Error('socket hang up');
    };
    const bought = await buy(id, chosen).expect(200); // the shipment itself says it was bought
    expect(bought.body.label).toMatchObject({ status: 'bought', costCents: 1680 });
    expect(easypost.sold()).toBe(1);
  });

  it('when EasyPost cannot be reached at all afterwards: the purchase stays open until it answers', async () => {
    const id = await order();
    const chosen = await choose(id);
    const lost = () => {
      throw new Error('socket hang up');
    };
    easypost.afterBuy = lost;
    easypost.onRead = lost;
    expect((await buy(id, chosen).expect(502)).body.code).toBe('LABEL_UNCONFIRMED');
    expect((await get(id).expect(200)).body).toMatchObject({
      canBuy: false,
      label: {
        status: 'buying',
        shipmentId: chosen.shipmentId,
        rateId: chosen.rateId,
        costCents: 1680,
      },
    });
    expect((await rates(id).expect(409)).body.code).toBe('LABEL_EXISTS');
    expect((await buy(id, chosen).expect(409)).body.code).toBe('LABEL_IN_PROGRESS');

    await later(id);
    await buy(id, chosen).expect(502); // still no answer
    await later(id);
    const faster = { ...chosen, rateId: chosen.rateId.replace('_e', '_x'), cents: 2410 };
    expect((await buy(id, faster).expect(409)).body.code).toBe('LABEL_EXISTS');
    easypost.onRead = null;
    const finished = await buy(id, chosen).expect(200);
    expect(finished.body.label).toMatchObject({
      status: 'bought',
      trackingNumber: `TRACK-${chosen.shipmentId}`,
    });
    expect(easypost.sold()).toBe(1);
  });

  it('when the first request never reached EasyPost: the same shipment is bought once', async () => {
    const id = await order();
    const chosen = await choose(id);
    easypost.beforeBuy = () => refusal(500, 'Internal error');
    expect((await buy(id, chosen).expect(502)).body.code).toBe('LABEL_UNCONFIRMED');
    easypost.beforeBuy = null;
    await later(id);
    await buy(id, chosen).expect(200);
    expect(easypost.sold()).toBe(1);
  });

  it('when the order was refunded meanwhile: nothing more is bought, and a label already sold is still kept', async () => {
    const refund = (id: number) =>
      pglite.query("update public.orders set status = 'refunded' where id = $1", [id]);
    const unsold = await order();
    const first = await choose(unsold);
    easypost.beforeBuy = () => refusal(500, 'Internal error');
    await buy(unsold, first).expect(502);
    easypost.beforeBuy = null;
    await refund(unsold);
    await later(unsold);
    expect((await buy(unsold, first).expect(400)).body.error).toContain('no label was bought');
    expect((await get(unsold).expect(200)).body.label).toBeNull();
    expect(easypost.sold()).toBe(0);

    const sold = await order();
    const second = await choose(sold);
    easypost.onRead = easypost.afterBuy = () => refusal(503, 'Unavailable');
    await buy(sold, second).expect(502);
    easypost.onRead = easypost.afterBuy = null;
    await refund(sold);
    await later(sold);
    expect((await buy(sold, second).expect(200)).body.label.status).toBe('bought');
    expect(easypost.sold()).toBe(1);
  });

  it('lets the owner choose again after a refusal, with the reason', async () => {
    const id = await order();
    const chosen = await choose(id);
    easypost.beforeBuy = () => refusal(402, 'Insufficient funds.');
    const refused = await buy(id, chosen).expect(502);
    expect(refused.body).toMatchObject({ code: 'LABEL_REFUSED' });
    expect(refused.body.error).toContain('Insufficient funds.');
    expect((await get(id).expect(200)).body).toMatchObject({ canBuy: true, label: null });
    easypost.beforeBuy = null;
    await buy(id, chosen).expect(200);
    expect(easypost.sold()).toBe(1);
  });

  it('in the database itself', async () => {
    const id = await order();
    await choose(id);
    await expect(
      pglite.query(
        "insert into public.order_shipping_labels (order_id, shipment_id, parcel, rates) values ($1, 'shp_other', '{}', '[]')",
        [id],
      ),
    ).rejects.toThrow(/duplicate key/);
  });
});
