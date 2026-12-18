import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { OrdersService } from '../../src/modules/orders/orders.service.js';
import { mockFetch } from '../support/harness.js';
import { address, startShop } from '../support/shop.js';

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
      expect(html).toContain('/admin#Orders');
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
      expect(toShop(mail).map((e) => e.subject)).toEqual([
        `New order #${second}, $${((await orderRow(second)).total_cents / 100).toFixed(2)}`,
        `Check stock: New order #${first}, $${((await orderRow(first)).total_cents / 100).toFixed(2)}`,
      ]);
    } finally {
      mail.restore();
    }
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
