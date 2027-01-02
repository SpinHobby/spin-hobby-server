import { createHmac } from 'node:crypto';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { OrderAlertsService } from '../../src/modules/orders/order-alerts.service.js';
import { OrdersService } from '../../src/modules/orders/orders.service.js';
import { mockFetch, seedProduct } from '../support/harness.js';
import { address, future, startShop } from '../support/shop.js';

/*
 * The shop's side of a paid web order: the "New order #N" email to the owner and staff (ORDER_ALERT_EMAILS), the stock check against
 * the snapshot Square keeps fresh.
 */
const shop = await startShop();
afterAll(shop.close);
const { http, pglite, owner, staff } = shop;

const BUYER = 'fan@example.com';
const saved = {
  ORDER_ALERT_EMAILS: process.env.ORDER_ALERT_EMAILS,
  STAFF_EMAILS: process.env.STAFF_EMAILS,
};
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
/** Square and Resend, faked. `onPayment` runs while Square takes the payment (e.g. a sale at the booth lands meanwhile). */
const providers = (
  options: { onPayment?: () => Promise<unknown>; resend?: (to: string) => unknown } = {},
) =>
  mockFetch({
    '/v2/orders': () => ({ order: { id: `SQ-${unique()}` } }),
    '/v2/payments': async () => {
      await options.onPayment?.();
      return {
        payment: { id: `PAY-${unique()}`, status: 'COMPLETED', receipt_url: 'https://sq/r' },
      };
    },
    'api.resend.com': (init) => {
      const to = (JSON.parse(String(init?.body)) as { to: string[] }).to[0];
      return options.resend ? options.resend(to) : { id: `e-${unique()}` };
    },
  });
const sent = (m: ReturnType<typeof mockFetch>) =>
  m.calls
    .filter((c) => c.url.includes('api.resend.com'))
    .map((c) => ({
      to: c.body.to[0] as string,
      subject: c.body.subject as string,
      html: c.body.html as string,
    }));
const toShop = (m: ReturnType<typeof mockFetch>) => sent(m).filter((e) => e.to !== BUYER);

const checkout = async (variationId: string, quantity = 1) =>
  (
    await http
      .post('/checkout/intent')
      .send({
        quote: {
          items: [{ variationId, quantity }],
          shippingMethod: 'standard',
          country: 'CA',
          province: 'AB',
        },
        email: BUYER,
        billing: address,
        shipping: address,
      })
      .expect(200)
  ).body.orderId as number;
const pay = (orderId: number) =>
  http.post('/square/payments').send({ orderId, email: BUYER, sourceId: 'cnon:ok' });
/** Every shop alert started so far has finished (a payment waits for one at most two seconds). */
const alertsDone = () => shop.app.get(OrderAlertsService).idle();
/** A signed Square inventory.count.updated delivery setting a variation's count. */
const squareCount = (variationId: string, quantity: string) => {
  const raw = JSON.stringify({
    event_id: `evt-${unique()}`,
    type: 'inventory.count.updated',
    created_at: new Date().toISOString(),
    data: {
      object: {
        inventory_counts: [{ catalog_object_id: variationId, state: 'IN_STOCK', quantity }],
      },
    },
  });
  const signature = createHmac('sha256', 'whsec')
    .update('https://api.spinhobby.com/webhooks/square' + raw)
    .digest('base64');
  return http
    .post('/webhooks/square')
    .set('Content-Type', 'application/json')
    .set('x-square-hmacsha256-signature', signature)
    .send(raw)
    .expect(200);
};
const events = async (orderId: number) =>
  (
    await pglite.query<{ event_type: string; data: any }>(
      'select event_type, data from public.order_events where order_id = $1 order by id',
      [orderId],
    )
  ).rows;
const orderRow = async (orderId: number) =>
  (
    await pglite.query<{ status: string; provider_payment_id: string; total_cents: number }>(
      'select status, provider_payment_id, total_cents from public.orders where id = $1',
      [orderId],
    )
  ).rows[0];

describe('the new-order email to the shop', () => {
  it('sends exactly one, with the order number, total, items, shipping method and destination; a replay sends none', async () => {
    delete process.env.STAFF_EMAILS; // the owner (OWNER_EMAILS) alone
    const mail = providers();
    try {
      const orderId = await checkout('PRZ1_V', 2);
      await pay(orderId).expect(200);
      const total = (await orderRow(orderId)).total_cents;
      const alerts = toShop(mail);
      expect(alerts).toHaveLength(1);
      expect(alerts[0].to).toBe('boss@spinhobby.com');
      expect(alerts[0].subject).toBe(`New order #${orderId}, $${(total / 100).toFixed(2)}`);
      const html = alerts[0].html;
      expect(html).toContain(`#${orderId}`);
      expect(html).toContain(`$${(total / 100).toFixed(2)} CAD`);
      expect(html).toContain('Miku Prize Figure');
      expect(html).toContain('× 2');
      expect(html).toContain('<strong>Shipping:</strong> Spin Hobby Standard'); // the courier option picked at checkout
      expect(html).toContain('Edmonton, AB, Canada');
      expect(html).not.toContain('10 Jasper Ave'); // the street stays in the admin
      // the button opens this order in the admin; the email layout's last pass tags website links (attribution), so the link
      // carries ?utm_... before #Orders/<id>
      expect(html).toMatch(new RegExp(`/admin(\\?[^"#]*)?#Orders/${orderId}"`));
      expect(html).toContain(`Open order #${orderId} in Admin`);
      expect(html).not.toContain('Check stock');
      // the buyer's receipt still goes, once
      expect(sent(mail).filter((e) => e.to === BUYER)).toHaveLength(1);
      expect((await events(orderId)).map((e) => e.event_type)).toEqual([
        'created',
        'paid',
        'confirmation_emailed',
      ]);

      // the shopper presses Pay again, and a late provider confirmation replays the paid transition: no second email
      await pay(orderId).expect(200);
      expect(await shop.app.get(OrdersService).markPaid(orderId, 'PAY-REPLAY', null, {})).toEqual({
        status: 'paid',
        first: false,
      });
      expect(toShop(mail)).toHaveLength(1);
      expect(sent(mail)).toHaveLength(2);
    } finally {
      mail.restore();
    }
  });

  it('never fails the payment or changes the order when the shop email cannot be sent', async () => {
    delete process.env.STAFF_EMAILS;
    const mail = providers({
      resend: (to) => {
        if (to === BUYER) return { id: 'receipt' };
        throw new Error('Resend is down');
      },
    });
    try {
      const orderId = await checkout('PRZ1_V');
      const res = await pay(orderId).expect(200);
      expect(res.body).toMatchObject({ success: true, orderId, status: 'paid' });
      expect(toShop(mail)).toHaveLength(1); // it was tried
      expect(await orderRow(orderId)).toMatchObject({ status: 'paid' });
      expect((await events(orderId)).map((e) => e.event_type)).toEqual([
        'created',
        'paid',
        'confirmation_emailed',
      ]);
    } finally {
      mail.restore();
    }
  });

  it('does not hold the buyer back when the shop email is slow', async () => {
    delete process.env.STAFF_EMAILS;
    const mail = providers({
      resend: async (to) => {
        if (to !== BUYER) await new Promise((resolve) => setTimeout(resolve, 6000)); // Resend hangs for the shop
        return { id: `e-${unique()}` };
      },
    });
    try {
      const orderId = await checkout('PRZ1_V');
      const started = Date.now();
      const res = await pay(orderId).expect(200);
      expect(Date.now() - started).toBeLessThan(4500); // at most ALERT_WAIT_MS (2 s) for the alert
      expect(res.body).toMatchObject({ success: true, orderId, status: 'paid' });
      await alertsDone(); // and the email still goes, in the background
      expect(toShop(mail)).toHaveLength(1);
    } finally {
      mail.restore();
    }
  });

  it('goes to the owner and staff by default, only to the named addresses when set, and to nobody when off', async () => {
    process.env.STAFF_EMAILS = 'helper@spinhobby.com';
    let mail = providers();
    try {
      await pay(await checkout('PRZ1_V')).expect(200);
      expect(
        toShop(mail)
          .map((e) => e.to)
          .sort(),
      ).toEqual(['boss@spinhobby.com', 'helper@spinhobby.com']);
    } finally {
      mail.restore();
    }

    process.env.ORDER_ALERT_EMAILS = 'Packer@SpinHobby.com, packer@spinhobby.com';
    mail = providers();
    try {
      await pay(await checkout('PRZ1_V')).expect(200);
      expect(toShop(mail).map((e) => e.to)).toEqual(['packer@spinhobby.com']);
    } finally {
      mail.restore();
    }

    process.env.ORDER_ALERT_EMAILS = 'off';
    mail = providers();
    try {
      await pay(await checkout('PRZ1_V')).expect(200);
      expect(toShop(mail)).toEqual([]);
      expect(sent(mail).map((e) => e.to)).toEqual([BUYER]); // the receipt is not affected
    } finally {
      mail.restore();
    }
  });
});

describe('the stock check after payment', () => {
  it('flags the order and warns the shop when the unit it bought was sold in person meanwhile', async () => {
    delete process.env.STAFF_EMAILS;
    await pglite.query(
      "update public.inventory_snapshots set quantity = 1, synced_at = now() - interval '1 hour' where square_variation_id = 'CHB1_V'",
    );
    // the Chibi Figure sells at the booth while this buyer's card is being charged: Square's webhook sets the count to 0
    const mail = providers({
      onPayment: () =>
        pglite.query(
          "update public.inventory_snapshots set quantity = 0, synced_at = now() - interval '1 second' where square_variation_id = 'CHB1_V'",
        ),
    });
    try {
      const orderId = await checkout('CHB1_V');
      await pay(orderId).expect(200); // the money moved: the order stands
      expect(await orderRow(orderId)).toMatchObject({ status: 'paid' });
      const check = (await events(orderId)).filter((e) => e.event_type === 'check_stock');
      expect(check).toHaveLength(1);
      expect(check[0].data).toEqual({
        items: [
          {
            variation_id: 'CHB1_V',
            name: 'Chibi Figure',
            quantity: 1,
            in_stock: 0,
            sold_online_since: 1,
          },
        ],
      });
      const alerts = toShop(mail);
      expect(alerts).toHaveLength(1);
      expect(alerts[0].subject).toMatch(/^Check stock: New order #\d+/);
      const html = alerts[0].html;
      expect(html).toContain('Check stock before packing.');
      expect(html).toContain('Chibi Figure: bought 1, the stock count shows 0 left.');
      expect(html.indexOf('Check stock before packing.')).toBeLessThan(
        html.indexOf('New web order'),
      );
      // the staff see it in the order's history
      const detail = await http
        .get(`/admin/orders/${orderId}`)
        .set('Authorization', staff.auth)
        .expect(200);
      expect(JSON.stringify(detail.body)).toContain('check_stock');
    } finally {
      mail.restore();
    }
  });

  it('flags a late payment for a unit a second buyer has already paid for', async () => {
    delete process.env.STAFF_EMAILS;
    await pglite.query(
      "update public.inventory_snapshots set quantity = 1, synced_at = now() where square_variation_id = 'CHB1_V'",
    );
    const mail = providers();
    try {
      const first = await checkout('CHB1_V');
      // the first checkout's hold runs out before its payment lands, so a second buyer takes the unit
      await pglite.query("update public.orders set status = 'cancelled' where id = $1", [first]);
      const second = await checkout('CHB1_V');
      await pay(second).expect(200);
      expect((await events(second)).map((e) => e.event_type)).not.toContain('check_stock');
      await shop.app.get(OrdersService).markPaid(first, 'PAY-LATE', null, { late_test: true });
      expect((await events(first)).map((e) => e.event_type)).toContain('check_stock');
      // a payment after the order was cancelled asks for a decision, with the stock warning, instead of a plain "New order"
      expect(toShop(mail).map((e) => e.subject)).toEqual([
        `New order #${second}, $${((await orderRow(second)).total_cents / 100).toFixed(2)}`,
        `Paid after it was cancelled: order #${first} needs a decision`,
      ]);
      expect(toShop(mail)[1].html).toContain('Check stock first.');
    } finally {
      mail.restore();
    }
  });

  it('flags the order later when Square reports the unit oversold after the buyer paid', async () => {
    delete process.env.STAFF_EMAILS;
    // Square has counted the earlier tests' Chibi Figure orders (one unit left), and those are packed and gone
    await pglite.query(
      "update public.inventory_snapshots set quantity = 1, synced_at = now() where square_variation_id = 'CHB1_V'",
    );
    await pglite.query(
      "update public.orders set status = 'shipped' where status = 'paid' and id in (select order_id from public.order_items where square_variation_id = 'CHB1_V')",
    );
    const mail = providers();
    try {
      // the booth sale has not reached us yet: at payment time the snapshot still says 1, so nothing is flagged
      const orderId = await checkout('CHB1_V');
      await pay(orderId).expect(200);
      await alertsDone();
      expect((await events(orderId)).map((e) => e.event_type)).not.toContain('check_stock');
      expect(toShop(mail).map((e) => e.subject)).toEqual([
        expect.stringMatching(/^New order #\d+/),
      ]);

      // then Square's webhook arrives: both sales counted, -1 left
      await squareCount('CHB1_V', '-1');
      await alertsDone();
      const check = (await events(orderId)).filter((e) => e.event_type === 'check_stock');
      expect(check).toHaveLength(1);
      expect(check[0].data).toEqual({
        items: [
          {
            variation_id: 'CHB1_V',
            name: 'Chibi Figure',
            quantity: 1,
            square_count: -1,
            source: 'square_webhook',
          },
        ],
      });
      const total = ((await orderRow(orderId)).total_cents / 100).toFixed(2);
      const alerts = toShop(mail);
      expect(alerts).toHaveLength(2);
      expect(alerts[1].subject).toBe(`Check stock: order #${orderId}, $${total}`);
      expect(alerts[1].html).toContain('Check stock before packing.');
      expect(alerts[1].html).toContain('Chibi Figure: bought 1, and Square now counts -1');
      expect(alerts[1].html).toContain(`Web order <strong>#${orderId}</strong>, paid earlier`);
      const snapshot = await pglite.query<{ quantity: number }>(
        "select quantity from public.inventory_snapshots where square_variation_id = 'CHB1_V'",
      );
      expect(snapshot.rows[0].quantity).toBe(0); // the website still shows it sold out

      // Square says -1 again (another delivery about the same shortfall): nobody new is flagged or emailed
      await squareCount('CHB1_V', '-1');
      await alertsDone();
      expect((await events(orderId)).filter((e) => e.event_type === 'check_stock')).toHaveLength(1);
      expect(toShop(mail)).toHaveLength(2);

      // and once it is shipped, a negative count no longer points at it
      await pglite.query("update public.orders set status = 'shipped' where id = $1", [orderId]);
      await squareCount('CHB1_V', '-2');
      await alertsDone();
      expect((await events(orderId)).filter((e) => e.event_type === 'check_stock')).toHaveLength(1);
      expect(toShop(mail)).toHaveLength(2);
    } finally {
      mail.restore();
    }
  });

  it('leaves an order alone when Square counts below zero at another location', async () => {
    await pglite.query(
      "update public.inventory_snapshots set quantity = 1, synced_at = now() where square_variation_id = 'CHB1_V'",
    );
    const counts = (location_id: string) =>
      JSON.stringify({
        data: {
          object: {
            inventory_counts: [{ catalog_object_id: 'CHB1_V', quantity: '-1', location_id }],
          },
        },
      });
    const buy = async (location: string) => {
      // the shop's count already takes this very payment off, and a count at `location` came in right after it
      const mail = providers({
        onPayment: async () => {
          await pglite.query(
            "update public.inventory_snapshots set quantity = 0, synced_at = now() + interval '1 minute' where square_variation_id = 'CHB1_V'",
          );
          await pglite.query(
            `insert into public.webhook_events (id, provider, event_type, payload, received_at)
             values ($1, 'square', 'inventory.count.updated', $2, now() + interval '1 minute')`,
            [`evt-${unique()}`, counts(location)],
          );
        },
      });
      try {
        await pglite.query(
          "update public.inventory_snapshots set quantity = 1, synced_at = now() where square_variation_id = 'CHB1_V'",
        );
        const orderId = await checkout('CHB1_V');
        await pay(orderId).expect(200);
        await alertsDone();
        return (await events(orderId)).map((e) => e.event_type);
      } finally {
        mail.restore();
        await pglite.query(
          "delete from public.webhook_events where received_at > now() and provider = 'square'",
        );
      }
    };
    expect(await buy('BOOTH')).not.toContain('check_stock');
    await pglite.query(
      "update public.orders set status = 'shipped' where status = 'paid' and id in (select order_id from public.order_items where square_variation_id = 'CHB1_V')",
    );
    expect(await buy('LOC1')).toContain('check_stock'); // the shop's own is still heeded
  });

  it('leaves an order alone when Square has already counted its own sale', async () => {
    await pglite.query(
      "update public.inventory_snapshots set quantity = 1, synced_at = now() where square_variation_id = 'CHB1_V'",
    );
    // Square's count already takes this very payment off (set after the payment was recorded): nothing is missing
    const mail = providers({
      onPayment: () =>
        pglite.query(
          "update public.inventory_snapshots set quantity = 0, synced_at = now() + interval '1 minute' where square_variation_id = 'CHB1_V'",
        ),
    });
    try {
      const orderId = await checkout('CHB1_V');
      await pay(orderId).expect(200);
      expect((await events(orderId)).map((e) => e.event_type)).not.toContain('check_stock');
    } finally {
      mail.restore();
    }
  });
});

describe('an order with an in-stock unit beside a pre-order', () => {
  let n = 0;
  /** A mixed order paid through this provider, with `stock` units of the in-stock one in the shop; its alerts have gone out. */
  const buyMixed = async (through: 'square' | 'paypal', stock: number, onPayment?: string) => {
    const id = `MIX${++n}`;
    const item = await seedProduct(pglite, {
      id,
      name: `Mixed ${id}`,
      category: 'Figures',
      priceCents: 5000,
      stock,
    });
    const preorder = await seedProduct(pglite, {
      id: `${id}PRE`,
      name: 'Coming figure',
      category: 'Figures',
      priceCents: 5000,
      stock: 0,
      availability: 'preorder',
      orderBy: future(20),
      releaseMonth: '2099-06-01',
    });
    await http
      .put('/admin/settings')
      .set('Authorization', owner.auth)
      .send({ payment_provider: through })
      .expect(200);
    const started = await http
      .post('/checkout/intent')
      .send({
        quote: {
          items: [
            { variationId: item, quantity: 1 },
            { variationId: preorder, quantity: 1 },
          ],
          shippingMethod: 'standard',
          country: 'CA',
          province: 'AB',
        },
        email: BUYER,
        billing: address,
        shipping: address,
      })
      .expect(200);
    const { orderId, paypalOrderId } = started.body as { orderId: number; paypalOrderId: string };
    if (onPayment) await pglite.query(onPayment, [item]);
    await (
      through === 'paypal' ? http.post('/paypal/capture').send({ paypalOrderId }) : pay(orderId)
    ).expect(200);
    await alertsDone();
    expect((await orderRow(orderId)).status).toBe('preorder_reserved');
    return { orderId, item };
  };
  const providersWithPaypal = () =>
    mockFetch({
      '/v2/payments/captures': () => ({ id: `REF-${unique()}`, status: 'COMPLETED' }),
      '/v2/refunds': () => ({ refund: { id: `REF-${unique()}`, status: 'COMPLETED' } }),
      '/v2/orders': () => ({ order: { id: `SQ-${unique()}` } }),
      '/v2/payments': () => ({ payment: { id: `PAY-${unique()}`, status: 'COMPLETED' } }),
      '/v1/oauth2/token': () => ({ access_token: 'tok' }),
      '/capture': () => ({
        status: 'COMPLETED',
        purchase_units: [
          { payments: { captures: [{ id: `CAP-${unique()}`, status: 'COMPLETED' }] } },
        ],
      }),
      '/v2/checkout/orders': () => ({ id: `PP-${unique()}` }),
      'api.resend.com': () => ({ id: `e-${unique()}` }),
    });
  const checks = async (orderId: number) =>
    (await events(orderId)).filter((e) => e.event_type === 'check_stock');
  const checkMails = (m: ReturnType<typeof mockFetch>, orderId: number) =>
    toShop(m).filter((e) => e.subject.startsWith(`Check stock: order #${orderId}`));

  it.each([
    ['paypal', '1', '0', undefined],
    ['paypal', '1', '0', 'on'],
    ['square', '0', '-1', undefined],
  ] as const)(
    'paid through %s gets its "Check stock" alert once (Square counts %s, then %s; the hold setting %s)',
    async (through, enough, short, setting) => {
      delete process.env.STAFF_EMAILS;
      if (setting) process.env.HOLD_PAYPAL_UNITS = setting;
      const mail = providersWithPaypal();
      try {
        const { orderId, item } = await buyMixed(through, 1);
        await squareCount(item, enough);
        await alertsDone();
        expect(await checks(orderId)).toEqual([]);

        for (let i = 0; i < 2; i++) {
          await squareCount(item, short);
          await alertsDone();
        }
        const found = await checks(orderId);
        expect(found).toHaveLength(1);
        // the in-stock unit alone, never the pre-order
        expect(found[0].data.items).toMatchObject([{ variation_id: item, quantity: 1 }]);
        expect(checkMails(mail, orderId)).toHaveLength(1);

        // refunded in full: a later shortfall no longer points at it
        await http
          .post(`/admin/orders/${orderId}/refund`)
          .set('Authorization', owner.auth)
          .send({ restock: false })
          .expect(200);
        await squareCount(item, '-3');
        await alertsDone();
        expect(await checks(orderId)).toHaveLength(1);
      } finally {
        mail.restore();
        delete process.env.HOLD_PAYPAL_UNITS;
      }
    },
  );

  it('flagged right after its payment is not flagged or emailed again by a later count', async () => {
    delete process.env.STAFF_EMAILS;
    const mail = providersWithPaypal();
    try {
      const { orderId, item } = await buyMixed(
        'paypal',
        1,
        // another order paid for the same unit before Square's last count, outside Square and beside a pre-order as well
        `with other as (
           insert into public.orders (status, provider, subtotal_cents, shipping_cents, total_cents, shipping_method, billing_email,
                                      billing_address, shipping_address, paid_at)
           values ('preorder_reserved', 'paypal', 1, 0, 1, 'standard', 'earlier@example.com', '{}', '{}', now() - interval '2 days')
           returning id)
         insert into public.order_items (order_id, square_item_id, square_variation_id, name, unit_price_cents, quantity, is_preorder)
         select id, left($1::text, -2), $1, 'Same unit', 1, 1, false from other
         union all select id, 'GONE', 'GONE_V', 'Pre-order', 1, 1, true from other`,
      );
      expect(await checks(orderId)).toHaveLength(1);
      await squareCount(item, '1');
      await alertsDone();
      expect(await checks(orderId)).toHaveLength(1);
      expect(checkMails(mail, orderId)).toEqual([]);
    } finally {
      mail.restore();
    }
  });
});
