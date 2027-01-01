import { afterAll, afterEach, beforeEach, describe, expect, it } from 'vitest';
import { mockFetch } from '../support/harness.js';
import { placeSampleOrders, startShop } from '../support/shop.js';

/* POST /admin/orders/:id/tracking: staff correct the carrier and tracking number of an order already marked shipped. */
const shop = await startShop();
afterAll(shop.close);
const { http, pglite, staff, shopper } = shop;
await placeSampleOrders(shop);

const orderId = (
  await pglite.query<{ id: number }>("select id from public.orders where status = 'paid'")
).rows[0].id;

let mail: ReturnType<typeof mockFetch>;
beforeEach(() => {
  mail = mockFetch({ 'api.resend.com': () => ({ id: 'e' }) });
});
afterEach(() => mail.restore());
const sent = () =>
  mail.calls.map((c) => ({
    to: c.body.to[0] as string,
    subject: c.body.subject as string,
    html: c.body.html as string,
  }));

const correct = (body: Record<string, unknown>, who = staff) =>
  http.post(`/admin/orders/${orderId}/tracking`).set('Authorization', who.auth).send(body);
const row = async () =>
  (
    await pglite.query<Record<string, unknown>>(
      'select status, tracking_number, carrier, shipped_at, review_request_at from public.orders where id = $1',
      [orderId],
    )
  ).rows[0];
const corrections = async () =>
  (
    await pglite.query<{ actor_id: string; data: unknown }>(
      "select actor_id, data from public.order_events where order_id = $1 and event_type = 'tracking_corrected' order by id",
      [orderId],
    )
  ).rows;
const logged = async () =>
  (
    await pglite.query<{ target: string; data: unknown }>(
      "select target, data from public.admin_logs where action = 'order.tracking_corrected'",
    )
  ).rows;
const lookup = async () =>
  (await http.get('/orders/lookup').query({ order: orderId, email: 'fan@example.com' }).expect(200))
    .body.order as { trackingNumber: string; events: { type: string }[] };

const NOT_SHIPPED = 'Only the tracking of a shipped order can be corrected.';

const SHIPPED = `Your Spin Hobby order #${orderId} has shipped`;
const UPDATED = `Updated tracking for your Spin Hobby order #${orderId}`;

describe('correcting the tracking of a shipped order', () => {
  it('is refused before the order has shipped, and for a shopper', async () => {
    const res = await correct({ trackingNumber: 'CP2' }).expect(400);
    expect(res.body.error).toBe(NOT_SHIPPED);
    await correct({ trackingNumber: 'CP2' }, shopper).expect(403);
    await http
      .post('/admin/orders/999999/tracking')
      .set('Authorization', staff.auth)
      .send({ trackingNumber: 'CP2' })
      .expect(404);
    expect(sent()).toHaveLength(0);
  });

  it('changes the number and carrier alone, records it, and emails the buyer the new number', async () => {
    await http
      .post(`/admin/orders/${orderId}/ship`)
      .set('Authorization', staff.auth)
      .send({ trackingNumber: 'WRONG1', carrier: 'UPS' })
      .expect(200);
    const before = await row();
    const clock = async () =>
      (await pglite.query('select * from public.reward_entries order by id')).rows;
    const rewards = await clock();

    // sent again before any correction, and after one of the carrier alone, it is still the shipping email
    mail.calls.length = 0;
    await correct({ trackingNumber: 'WRONG1', emailCustomer: true }).expect(200);
    await correct({ trackingNumber: 'WRONG1', carrier: 'FedEx', emailCustomer: true }).expect(200);
    await correct({ trackingNumber: 'WRONG1', carrier: 'UPS' }).expect(200);
    expect(sent().map((e) => e.subject)).toEqual([SHIPPED, SHIPPED]);
    expect(await corrections()).toHaveLength(2);
    await pglite.query("delete from public.order_events where event_type = 'tracking_corrected'");
    await pglite.query("delete from public.admin_logs where action = 'order.tracking_corrected'");
    mail.calls.length = 0;

    await correct({}).expect(400, { success: false, error: 'trackingNumber is required.' });
    const res = await correct({
      trackingNumber: ' RIGHT2 ',
      carrier: 'Canada Post',
      emailCustomer: true,
    }).expect(200);
    expect(res.body).toEqual({ success: true, changed: true, customerEmailed: true });

    expect(await row()).toEqual({
      ...before,
      tracking_number: 'RIGHT2',
      carrier: 'Canada Post',
    });
    expect(await clock()).toEqual(rewards);
    const change = {
      from: { tracking_number: 'WRONG1', carrier: 'UPS' },
      to: { tracking_number: 'RIGHT2', carrier: 'Canada Post' },
    };
    expect(await corrections()).toEqual([{ actor_id: staff.id, data: change }]);
    expect(await logged()).toEqual([{ target: String(orderId), data: change }]);

    expect(sent()).toHaveLength(1);
    expect(sent()[0]).toMatchObject({
      to: 'fan@example.com',
      subject: UPDATED,
    });
    expect(sent()[0].html).toContain('RIGHT2');
    expect(sent()[0].html).not.toContain('WRONG1');

    // the buyer reads the right number, and nothing of the correction
    const order = await lookup();
    expect(order.trackingNumber).toBe('RIGHT2');
    expect(order.events.map((e) => e.type)).not.toContain('tracking_corrected');
  });

  it('sends the corrected number again when asked, and records no change', async () => {
    const before = await row();
    const res = await correct({ trackingNumber: 'RIGHT2', emailCustomer: true }).expect(200);
    expect(res.body).toEqual({ success: true, changed: false, customerEmailed: true });
    expect(sent().map((e) => e.subject)).toEqual([UPDATED]);
    expect(await row()).toEqual(before); // the carrier, left out, is kept
    expect(await corrections()).toHaveLength(1);
    expect(await logged()).toHaveLength(1);
  });

  it('emails nobody unless asked, and says so when the email could not go', async () => {
    const quiet = await correct({ trackingNumber: 'RIGHT3' }).expect(200);
    expect(quiet.body).toEqual({ success: true, changed: true, customerEmailed: false });
    expect(sent()).toHaveLength(0);

    mail.restore();
    mail = mockFetch({ 'api.resend.com': () => new Response('nope', { status: 422 }) });
    const failed = await correct({ trackingNumber: 'RIGHT4', emailCustomer: true }).expect(200);
    expect(failed.body).toEqual({ success: true, changed: true, customerEmailed: false });
    expect((await row()).tracking_number).toBe('RIGHT4');

    // saved again once mail works: the buyer is still told that the number was updated
    mail.restore();
    mail = mockFetch({ 'api.resend.com': () => ({ id: 'e' }) });
    const again = await correct({ trackingNumber: 'RIGHT4', emailCustomer: true }).expect(200);
    expect(again.body).toEqual({ success: true, changed: false, customerEmailed: true });
    expect(sent()).toHaveLength(1);
    expect(sent()[0].subject).toBe(UPDATED);
    expect(sent()[0].html).toContain('RIGHT4');
  });

  it('keeps the email for later while the mail service is down', async () => {
    mail.restore();
    mail = mockFetch({ 'api.resend.com': () => new Response('down', { status: 500 }) });
    const res = await correct({ trackingNumber: 'RIGHT4', emailCustomer: true }).expect(200);
    expect(res.body).toEqual({ success: true, changed: false, customerEmailed: true });
    const { rows } = await pglite.query<{ html: string }>(
      'select html from public.email_queue where subject = $1 and sent_at is null',
      [UPDATED],
    );
    expect(rows).toHaveLength(1);
    expect(rows[0].html).toContain('RIGHT4');
  });

  it('is refused for an order picked up in Calgary and for a refunded one', async () => {
    await pglite.query("update public.orders set delivery_method = 'pickup' where id = $1", [
      orderId,
    ]);
    const pickup = await correct({ trackingNumber: 'X9' }).expect(400);
    expect(pickup.body.error).toBe(
      'This order is picked up in Calgary, so it has no tracking to correct.',
    );
    await pglite.query(
      "update public.orders set delivery_method = 'ship', status = 'refunded' where id = $1",
      [orderId],
    );
    expect((await correct({ trackingNumber: 'X9' }).expect(400)).body.error).toBe(NOT_SHIPPED);
    expect((await row()).tracking_number).toBe('RIGHT4');
  });
});
