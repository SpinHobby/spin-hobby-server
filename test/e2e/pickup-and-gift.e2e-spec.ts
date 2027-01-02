import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { OrderAlertsService } from '../../src/modules/orders/order-alerts.service.js';
import { mockFetch } from '../support/harness.js';
import { address, startShop } from '../support/shop.js';

/*
 * Local pickup in Calgary and the gift note (migration 20261218120000_order_pickup_and_gift.sql): priced on the server (no shipping,
 * Alberta tax), refused unless the server's switch is on and the owner's instructions are set, carried into the order, the emails,
 * the admin's order and packing slip, and the staff's ready / picked-up steps.
 */
const shop = await startShop();
afterAll(shop.close);
const { http, pglite, owner, staff, shopper } = shop;

const BUYER = 'fan@example.com';
const INSTRUCTIONS =
  'Spin Hobby, 123 Example St NW, Calgary.\nWeekdays 4-7 pm. Bring your order number.';
const saved = {
  LOCAL_PICKUP: process.env.LOCAL_PICKUP,
  LOCAL_PICKUP_INSTRUCTIONS: process.env.LOCAL_PICKUP_INSTRUCTIONS,
  STAFF_EMAILS: process.env.STAFF_EMAILS,
};
const pickupOn = () => {
  process.env.LOCAL_PICKUP = 'on';
  process.env.LOCAL_PICKUP_INSTRUCTIONS = INSTRUCTIONS;
};
beforeEach(() => {
  delete process.env.STAFF_EMAILS; // the shop's alert goes to the owner alone
});
afterEach(() => {
  for (const [key, value] of Object.entries(saved))
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
});

beforeAll(async () => {
  await http
    .put('/admin/settings')
    .set('Authorization', owner.auth)
    .send({ payment_provider: 'square' })
    .expect(200);
});

const unique = () => Math.random().toString(36).slice(2);
/** Square and Resend, faked. */
const providers = () =>
  mockFetch({
    '/v2/orders': () => ({ order: { id: `SQ-${unique()}` } }),
    '/v2/payments': () => ({
      payment: { id: `PAY-${unique()}`, status: 'COMPLETED', receipt_url: 'https://sq/r' },
    }),
    'api.resend.com': () => ({ id: `e-${unique()}` }),
  });
const sent = (m: ReturnType<typeof mockFetch>) =>
  m.calls
    .filter((c) => c.url.includes('api.resend.com'))
    .map((c) => ({
      to: c.body.to[0] as string,
      subject: c.body.subject as string,
      html: c.body.html as string,
    }));

/** A cart going to Toronto: Ontario's 13% tax and a courier charge if it were shipped. */
const toronto = {
  firstName: 'Hana',
  lastName: 'Sato',
  address1: '1 Yonge St',
  city: 'Toronto',
  province: 'ON',
  postalCode: 'M5E 1W7',
  country: 'CA',
  phone: '+1 403-555-0100',
};
const cart = (delivery?: 'ship' | 'pickup', variationId = 'PRZ1_V') => ({
  items: [{ variationId, quantity: 1 }],
  shippingMethod: 'standard',
  country: 'CA',
  province: 'ON',
  postalCode: 'M5E 1W7',
  city: 'Toronto',
  ...(delivery ? { delivery } : {}),
});
const quote = (delivery?: 'ship' | 'pickup', variationId?: string) =>
  http.post('/cart/quote').send(cart(delivery, variationId));
const intent = (body: Record<string, unknown> = {}, delivery: 'ship' | 'pickup' = 'pickup') =>
  http.post('/checkout/intent').send({
    quote: cart(delivery),
    email: BUYER,
    billing: toronto,
    shipping: toronto,
    ...body,
  });
const pay = (orderId: number) =>
  http.post('/square/payments').send({ orderId, email: BUYER, sourceId: 'cnon:ok' });
const orderRow = async (orderId: number) =>
  (
    await pglite.query<{
      status: string;
      delivery_method: string;
      gift_message: string | null;
      gift_hide_prices: boolean;
      shipping_cents: number;
      tax_cents: number;
      total_cents: number;
      shipping_address: Record<string, unknown>;
    }>('select * from public.orders where id = $1', [orderId])
  ).rows[0];
const events = async (orderId: number) =>
  (
    await pglite.query<{ event_type: string }>(
      'select event_type from public.order_events where order_id = $1 order by id',
      [orderId],
    )
  ).rows.map((e) => e.event_type);
/** A paid pickup order (mail faked), its id. */
const paidPickup = async (body: Record<string, unknown> = {}) => {
  pickupOn();
  const mail = providers();
  try {
    const orderId = (await intent(body).expect(200)).body.orderId as number;
    await pay(orderId).expect(200);
    await shop.app.get(OrderAlertsService).idle();
    return { orderId, mail: sent(mail) };
  } finally {
    mail.restore();
  }
};

describe('pickup is offered only while the switch is on and the instructions are set', () => {
  it('is off by default: no instructions in the checkout config, and a pickup quote or order is refused', async () => {
    delete process.env.LOCAL_PICKUP;
    delete process.env.LOCAL_PICKUP_INSTRUCTIONS;
    expect((await http.get('/checkout/config').expect(200)).body.pickupInstructions).toBeNull();
    const refused = await quote('pickup').expect(400);
    expect(refused.body).toMatchObject({
      code: 'PICKUP_UNAVAILABLE',
      error: "Pickup in Calgary isn't offered right now. Please choose a shipping option.",
    });
    expect((await intent().expect(400)).body.code).toBe('PICKUP_UNAVAILABLE');
    // a shipped cart is priced as before
    expect((await quote().expect(200)).body).toMatchObject({
      delivery: 'ship',
      pickupInstructions: null,
    });
  });

  it('is refused with the switch on but no instructions, and with instructions but the switch off', async () => {
    process.env.LOCAL_PICKUP = 'on';
    process.env.LOCAL_PICKUP_INSTRUCTIONS = '   ';
    expect((await quote('pickup').expect(400)).body.code).toBe('PICKUP_UNAVAILABLE');
    expect((await intent().expect(400)).body.code).toBe('PICKUP_UNAVAILABLE');
    expect((await http.get('/checkout/config')).body.pickupInstructions).toBeNull();

    process.env.LOCAL_PICKUP = 'off';
    process.env.LOCAL_PICKUP_INSTRUCTIONS = INSTRUCTIONS;
    expect((await quote('pickup').expect(400)).body.code).toBe('PICKUP_UNAVAILABLE');
    expect((await intent().expect(400)).body.code).toBe('PICKUP_UNAVAILABLE');
    expect((await http.get('/checkout/config')).body.pickupInstructions).toBeNull();
  });

  it('shows the instructions in the checkout config once both are set', async () => {
    pickupOn();
    expect((await http.get('/checkout/config').expect(200)).body.pickupInstructions).toBe(
      INSTRUCTIONS,
    );
  });
});

describe('a pickup quote and order are priced on the server', () => {
  it('has no shipping and Alberta tax, whatever province and postal code the cart was sent with', async () => {
    pickupOn();
    const shipped = (await quote('ship').expect(200)).body;
    expect(shipped.shippingCents).toBeGreaterThan(0); // under the free-shipping threshold
    expect(shipped.taxCents).toBe(Math.round((3900 + shipped.shippingCents) * 0.13)); // Ontario

    const picked = (await quote('pickup').expect(200)).body;
    expect(picked).toMatchObject({
      delivery: 'pickup',
      pickupInstructions: INSTRUCTIONS,
      subtotalCents: 3900,
      shippingCents: 0,
      taxCents: 195, // 5% GST: a sale in Alberta
      totalCents: 4095,
      shippingOptions: [],
      shippingOption: null,
    });
  });

  it('an order cannot claim pickup and a shipping address at once: it is taxed in Alberta and keeps no street', async () => {
    pickupOn();
    const res = await intent({ shippingOption: 'flat-express' }).expect(200);
    const order = await orderRow(res.body.orderId);
    expect(order).toMatchObject({
      status: 'pending',
      delivery_method: 'pickup',
      shipping_cents: 0,
      tax_cents: 195,
      total_cents: 4095,
    });
    expect(order.shipping_address).toEqual({
      firstName: 'Hana',
      lastName: 'Sato',
      phone: '+1 403-555-0100',
      city: 'Calgary',
      province: 'AB',
      country: 'CA',
    });
    expect(res.body.amountCents).toBe(4095);
    // the billing address the buyer typed is kept
    const billing = (
      await pglite.query<{ billing_address: Record<string, unknown> }>(
        'select billing_address from public.orders where id = $1',
        [res.body.orderId],
      )
    ).rows[0].billing_address;
    expect(billing).toMatchObject({ address1: '1 Yonge St', city: 'Toronto' });
    // with none (the pickup form asks for none), the collector stands for it
    const bare = await intent({
      shipping: { firstName: 'Hana', lastName: 'Sato', phone: '+1 403-555-0100' },
      billing: { firstName: 'Hana', lastName: 'Sato', phone: '+1 403-555-0100' },
    }).expect(200);
    const bareRow = (
      await pglite.query<{ billing_address: Record<string, unknown> }>(
        'select billing_address from public.orders where id = $1',
        [bare.body.orderId],
      )
    ).rows[0];
    expect(bareRow.billing_address).toEqual(order.shipping_address);
  });

  it('needs the name and phone of whoever collects it', async () => {
    pickupOn();
    const res = await intent({
      shipping: { firstName: 'Hana', lastName: 'Sato' },
      billing: {},
    }).expect(400);
    expect(res.body.error).toBe('Add a phone number so we can reach you about your pickup.');
  });

  it('refuses a cart with a pre-order: those ship on release', async () => {
    pickupOn();
    const res = await quote('pickup', 'FIG1_V').expect(400);
    expect(res.body).toMatchObject({
      code: 'PICKUP_UNAVAILABLE',
      error:
        'Pre-order items ship when they are released, so they cannot be picked up. Please choose a shipping option.',
    });
    // shipped, the same pre-order is fine
    expect((await quote('ship', 'FIG1_V').expect(200)).body.lines).toHaveLength(1);
  });

  it('a shipped order is stored as before: ship, no gift', async () => {
    const mail = providers();
    try {
      const res = await http
        .post('/checkout/intent')
        .send({
          quote: {
            items: [{ variationId: 'PRZ1_V', quantity: 1 }],
            shippingMethod: 'standard',
            country: 'CA',
            province: 'AB',
          },
          email: BUYER,
          billing: address,
          shipping: address,
        })
        .expect(200);
      const order = await orderRow(res.body.orderId);
      expect(order).toMatchObject({
        delivery_method: 'ship',
        gift_message: null,
        gift_hide_prices: false,
      });
      expect(order.shipping_address).toMatchObject({ address1: '10 Jasper Ave', city: 'Edmonton' });
    } finally {
      mail.restore();
    }
  });
});

describe('a code that leaves nothing to pay', () => {
  const code = (body: Record<string, unknown>) =>
    http.post('/admin/discounts').set('Authorization', owner.auth).send(body).expect(200);
  const orders = async () =>
    (await pglite.query<{ n: number }>('select count(*)::int as n from public.orders')).rows[0].n;
  const withCode = (discountCode: string, delivery: 'ship' | 'pickup') => ({
    quote: { ...cart(delivery), discountCode },
  });
  const settings = (body: Record<string, unknown>) =>
    http.put('/admin/settings').set('Authorization', owner.auth).send(body).expect(200);

  it('is not taken on a pickup order: the quote says why, and no order is made', async () => {
    pickupOn();
    await code({ code: 'POINTS50', kind: 'amount', value: 5000, maxUses: 1 });
    const message =
      "This code covers the whole order, and an order of $0.00 can't be placed online yet. Add another item, or contact us and we'll set it up for you.";
    const priced = (
      await http.post('/cart/quote').send(withCode('POINTS50', 'pickup').quote).expect(200)
    ).body;
    expect(priced).toMatchObject({ discount: null, discountMessage: message, totalCents: 4095 });

    const before = await orders();
    const refused = await intent(withCode('POINTS50', 'pickup')).expect(409);
    expect(refused.body).toMatchObject({
      code: 'CART_CHANGED',
      quote: { discount: null, discountMessage: message, totalCents: 4095 },
    });
    expect(await orders()).toBe(before);
    const uses = await pglite.query<{ uses: number }>(
      "select uses from public.discount_codes where code = 'POINTS50'",
    );
    expect(uses.rows).toEqual([{ uses: 0 }]);

    // shipped, there is still shipping to pay, so it works as before
    const shipped = (
      await http.post('/cart/quote').send(withCode('POINTS50', 'ship').quote).expect(200)
    ).body;
    expect(shipped).toMatchObject({ discountCents: 3900, discountMessage: null });
    expect(shipped.totalCents).toBeGreaterThan(0);
  });

  it('makes no order of $0.00 on a shipped cart either, when shipping is free', async () => {
    await code({ code: 'ALLFREE', kind: 'percent', value: 100 });
    const { shipping_standard_cents } = (
      await pglite.query<{ shipping_standard_cents: number }>(
        'select shipping_standard_cents from public.store_settings',
      )
    ).rows[0];
    await settings({ shipping_standard_cents: 0 });
    try {
      const before = await orders();
      const refused = await intent(withCode('ALLFREE', 'ship'), 'ship').expect(400);
      expect(refused.body.error).toBe(
        "An order of $0.00 can't be placed online yet. Please contact us and we'll set it up for you.",
      );
      expect(await orders()).toBe(before);
    } finally {
      await settings({ shipping_standard_cents });
    }
  });
});

describe('the emails say pickup', () => {
  it("the buyer's receipt says pickup and repeats the instructions; the shop's alert says pickup", async () => {
    const { orderId, mail } = await paidPickup();
    const receipt = mail.filter((e) => e.to === BUYER);
    expect(receipt).toHaveLength(1);
    expect(receipt[0].html).toContain("You're picking this up in Calgary.");
    expect(receipt[0].html).toContain(
      'Spin Hobby, 123 Example St NW, Calgary.<br>Weekdays 4-7 pm.',
    );
    expect(receipt[0].html).toContain('Pickup in Calgary');
    expect(receipt[0].html).not.toContain('Shipping to');
    expect(receipt[0].html).not.toContain('email you tracking');

    const alert = mail.filter((e) => e.to === 'boss@spinhobby.com');
    expect(alert).toHaveLength(1);
    expect(alert[0].subject).toBe(`New order #${orderId}, $40.95`);
    expect(alert[0].html).toContain('<strong>Pickup in Calgary:</strong> the buyer collects it.');
    expect(alert[0].html).not.toContain('<strong>Shipping:</strong>');
    expect(alert[0].html).not.toContain('Ships to');
  });
});

describe('staff mark a pickup order ready, then picked up', () => {
  it('ready emails the buyer once; picked up makes it shipped with no tracking, without another email', async () => {
    const { orderId } = await paidPickup();
    const mail = providers();
    try {
      const ready = await http
        .post(`/admin/orders/${orderId}/pickup-ready`)
        .set('Authorization', staff.auth)
        .expect(200);
      expect(ready.body).toMatchObject({
        success: true,
        alreadyReady: false,
        customerEmailed: true,
      });
      const again = await http
        .post(`/admin/orders/${orderId}/pickup-ready`)
        .set('Authorization', staff.auth)
        .expect(200);
      expect(again.body).toMatchObject({ alreadyReady: true, customerEmailed: false });
      const emails = sent(mail);
      expect(emails).toHaveLength(1);
      expect(emails[0]).toMatchObject({
        to: BUYER,
        subject: `Your Spin Hobby order #${orderId} is ready to pick up`,
      });
      expect(emails[0].html).toContain('Weekdays 4-7 pm.');
      expect((await orderRow(orderId)).status).toBe('paid');

      const picked = await http
        .post(`/admin/orders/${orderId}/picked-up`)
        .set('Authorization', staff.auth)
        .expect(200);
      expect(picked.body).toEqual({ success: true, status: 'shipped' });
      const collected = (
        await pglite.query<{
          status: string;
          carrier: string;
          tracking_number: string | null;
          shipped_at: string;
        }>('select status, carrier, tracking_number, shipped_at from public.orders where id = $1', [
          orderId,
        ])
      ).rows[0];
      expect(collected).toMatchObject({
        status: 'shipped',
        carrier: 'Picked up in Calgary',
        tracking_number: null,
      });
      expect(collected.shipped_at).toBeTruthy();
      expect(sent(mail)).toHaveLength(1); // no email for the handover
      expect(await events(orderId)).toEqual(
        expect.arrayContaining(['paid', 'pickup_ready', 'picked_up']),
      );
      // once collected, neither step can run again
      await http
        .post(`/admin/orders/${orderId}/picked-up`)
        .set('Authorization', staff.auth)
        .expect(400);
      await http
        .post(`/admin/orders/${orderId}/pickup-ready`)
        .set('Authorization', staff.auth)
        .expect(400);
    } finally {
      mail.restore();
    }
  });

  it('refuses a shipped order, an unpaid one, and anyone who is not staff', async () => {
    pickupOn();
    const unpaid = (await intent().expect(200)).body.orderId as number;
    const res = await http
      .post(`/admin/orders/${unpaid}/pickup-ready`)
      .set('Authorization', staff.auth)
      .expect(400);
    expect(res.body.error).toBe(
      'Only a paid pickup order that is not collected yet can be marked ready.',
    );
    const shipped = (await intent({}, 'ship').expect(200)).body.orderId as number;
    expect(
      (
        await http
          .post(`/admin/orders/${shipped}/pickup-ready`)
          .set('Authorization', staff.auth)
          .expect(400)
      ).body.error,
    ).toBe('This order is shipped, not picked up.');
    await http
      .post(`/admin/orders/${unpaid}/pickup-ready`)
      .set('Authorization', shopper.auth)
      .expect(403);
    await http.post(`/admin/orders/${unpaid}/picked-up`).expect(401);
    await http.post('/admin/orders/999999/picked-up').set('Authorization', staff.auth).expect(404);
  });

  it('a refused ready email can be sent again, and once it is out a press sends nothing', async () => {
    const { orderId } = await paidPickup();
    const press = () =>
      http
        .post(`/admin/orders/${orderId}/pickup-ready`)
        .set('Authorization', staff.auth)
        .expect(200);
    const refusing = mockFetch({
      'api.resend.com': () => new Response('{"message":"refused"}', { status: 422 }),
    });
    try {
      expect((await press()).body).toMatchObject({
        alreadyReady: false,
        customerEmailed: false,
        buyerHasEmail: false,
      });
    } finally {
      refusing.restore();
    }
    const mail = providers();
    try {
      // the order was marked ready, but the buyer has no email yet: this press sends it
      expect((await press()).body).toMatchObject({
        alreadyReady: true,
        customerEmailed: true,
        buyerHasEmail: true,
      });
      expect((await press()).body).toMatchObject({
        alreadyReady: true,
        customerEmailed: false,
        buyerHasEmail: true,
      });
      expect(sent(mail).map((e) => e.subject)).toEqual([
        `Your Spin Hobby order #${orderId} is ready to pick up`,
      ]);
    } finally {
      mail.restore();
    }
    // one ready step in the history, which the order drawer reads: emailed
    const detail = await http
      .get(`/admin/orders/${orderId}`)
      .set('Authorization', staff.auth)
      .expect(200);
    const ready = (detail.body.order.order_events as { event_type: string; data: any }[]).filter(
      (e) => e.event_type === 'pickup_ready',
    );
    expect(ready).toHaveLength(1);
    expect(ready[0].data).toMatchObject({ emailed: true });
  });

  it('the ship step refuses a pickup order, and the dashboard does not list it to ship', async () => {
    const { orderId } = await paidPickup();
    const mail = providers();
    try {
      const res = await http
        .post(`/admin/orders/${orderId}/ship`)
        .set('Authorization', staff.auth)
        .send({ trackingNumber: '1Z999', carrier: 'UPS' })
        .expect(400);
      expect(res.body.error).toBe(
        'This order is picked up in Calgary: use Ready for pickup, then Picked up.',
      );
      expect(sent(mail)).toHaveLength(0);
    } finally {
      mail.restore();
    }
    const row = (
      await pglite.query<{ status: string; carrier: string | null }>(
        'select status, carrier from public.orders where id = $1',
        [orderId],
      )
    ).rows[0];
    expect(row).toEqual({ status: 'paid', carrier: null });
    const dash = await http.get('/admin/dashboard').set('Authorization', staff.auth).expect(200);
    expect((dash.body.toShipList as { id: number }[]).map((o) => o.id)).not.toContain(orderId);
  });

  it("the guest's order status says pickup and shows the handover", async () => {
    const { orderId } = await paidPickup();
    await http
      .post(`/admin/orders/${orderId}/picked-up`)
      .set('Authorization', staff.auth)
      .expect(200);
    const lookup = await http
      .get('/orders/lookup')
      .query({ order: orderId, email: BUYER })
      .expect(200);
    expect(lookup.body.order).toMatchObject({
      delivery: 'pickup',
      status: 'shipped',
      trackingNumber: null,
    });
    expect((lookup.body.order.events as { type: string }[]).map((e) => e.type)).toEqual(
      expect.arrayContaining(['paid', 'picked_up']),
    );
  });
});

describe('the gift note and tick', () => {
  const NOTE = '<script>alert("x")</script> Merry Christmas & <b>enjoy</b>!\nFrom Aki';

  it('are stored, shown to staff, printed escaped on the packing slip, and kept from the guest lookup', async () => {
    const { orderId, mail } = await paidPickup({ giftMessage: NOTE, giftHidePrices: true });
    const order = await orderRow(orderId);
    expect(order.gift_message).toBe(NOTE);
    expect(order.gift_hide_prices).toBe(true);

    const detail = await http
      .get(`/admin/orders/${orderId}`)
      .set('Authorization', staff.auth)
      .expect(200);
    expect(detail.body.order).toMatchObject({
      delivery_method: 'pickup',
      gift_message: NOTE,
      gift_hide_prices: true,
    });

    const slip = (
      await http
        .get(`/admin/orders/${orderId}/packing-slip`)
        .set('Authorization', staff.auth)
        .expect(200)
    ).body.html as string;
    expect(slip).toContain(
      '<strong>Gift order:</strong> leave the receipt and anything priced out of the box.',
    );
    expect(slip).toContain(
      '&lt;script&gt;alert(&quot;x&quot;)&lt;/script&gt; Merry Christmas &amp; &lt;b&gt;enjoy&lt;/b&gt;!<br>From Aki',
    );
    expect(slip).not.toContain('<script>');
    expect(slip).not.toContain('$'); // no prices on the slip
    expect(slip).toContain('<strong>Pickup in Calgary</strong>');

    // the shop's alert and the buyer's receipt carry it escaped too
    for (const email of mail) {
      expect(email.html).not.toContain('<script>alert');
      expect(email.html).toContain('&lt;script&gt;');
    }
    expect(mail.find((e) => e.to === 'boss@spinhobby.com')!.html).toContain(
      '<strong>Gift:</strong> leave prices and the receipt out of the box.',
    );

    // a guest looking the order up (order number and email) never sees it
    const lookup = await http
      .get('/orders/lookup')
      .query({ order: orderId, email: BUYER })
      .expect(200);
    expect(JSON.stringify(lookup.body)).not.toContain('Merry Christmas');
  });

  it('refuses a note over 200 characters', async () => {
    pickupOn();
    const res = await intent({ giftMessage: 'x'.repeat(201) }).expect(400);
    expect(res.body.error).toBe('Keep the gift message to 200 characters.');
  });
});

describe('the confirmation page says pickup (GET /orders/confirmation)', () => {
  it('a pickup order placed as the website sends it (the collector, no address) answers pickup, with the instructions', async () => {
    const collector = { firstName: 'Hana', lastName: 'Sato', phone: '+1 403-555-0100' };
    const { orderId } = await paidPickup({ shipping: collector, billing: collector });
    const res = await http
      .get('/orders/confirmation')
      .query({ order: orderId, email: BUYER })
      .expect(200);
    expect(res.body.order).toMatchObject({
      id: orderId,
      status: 'paid',
      delivery: { method: 'pickup', carrier: null, service: null, days: null },
      shipTo: null,
      shippingCents: 0,
      pickup: { firstName: 'Hana', lastName: 'Sato', instructions: INSTRUCTIONS },
    });
    // no street, and no courier words, for an order handed over in Calgary
    expect(JSON.stringify(res.body.order)).not.toMatch(/Yonge|Standard/);
  });
});
