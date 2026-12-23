import { createHmac } from 'node:crypto';
import { Logger } from '@nestjs/common';
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { MANUAL_ID_PREFIX } from '../../src/modules/catalog/manual-id.js';
import { OrderAlertsService } from '../../src/modules/orders/order-alerts.service.js';
import { OrdersService } from '../../src/modules/orders/orders.service.js';
import { PaymentRecoveryService } from '../../src/modules/payments/payment-recovery.service.js';
import { CartReminderService } from '../../src/modules/reminders/cart-reminder.service.js';
import { mockFetch, seedProduct } from '../support/harness.js';
import { address, startShop } from '../support/shop.js';

/*
 * A payment recorded late tells the truth: what it took off the stock, when the provider took it, what the provider said since, and
 * who was really told. Square, PayPal and Resend are faked; each product is used by one test only.
 */
process.env.PAYPAL_WEBHOOK_ID = 'WH-1';
process.env.PAYMENT_PROVIDER_TIMEOUT_SECONDS = '0.2';
process.env.PAYMENT_RECOVERY_INTERVAL_MINUTES = '0'; // the payment check is run by hand here
const shop = await startShop();
afterAll(() => shop.close());
const { http, pglite, owner, staff } = shop;
const orders = shop.app.get(OrdersService);
const recovery = shop.app.get(PaymentRecoveryService);
const alerts = shop.app.get(OrderAlertsService);

const OWNER = 'boss@spinhobby.com';
const BUYER = 'buyer@example.com';
const saved = { ...process.env };
const provider = (name: 'square' | 'paypal') =>
  http
    .put('/admin/settings')
    .set('Authorization', owner.auth)
    .send({ payment_provider: name })
    .expect(200);
beforeEach(() => provider('square'));
afterEach(() => {
  vi.restoreAllMocks();
  for (const key of Object.keys(process.env)) if (!(key in saved)) delete process.env[key];
  Object.assign(process.env, saved);
});

const unique = () => Math.random().toString(36).slice(2);
let n = 0;
/** A product with `stock` units: entered by hand (a recorded sale lowers its stock here) or stocked in Square. */
const product = async (stock: number, source: 'manual' | 'square') => {
  const id = `${source === 'manual' ? MANUAL_ID_PREFIX : ''}LPT${++n}`;
  await seedProduct(pglite, {
    id,
    name: `Late ${id}`,
    category: 'Figures',
    priceCents: 5000,
    stock,
  });
  await pglite.query('update public.catalog_products set source = $2 where square_item_id = $1', [
    id,
    source,
  ]);
  await pglite.query(
    'update public.inventory_snapshots set synced_at = now() where square_variation_id = $1',
    [`${id}_V`],
  );
  return `${id}_V`;
};
const cart = (variationId: string, quantity = 1) => ({
  items: [{ variationId, quantity }],
  shippingMethod: 'standard',
  country: 'CA',
  province: 'AB',
});
const intent = (variationId: string, email = BUYER, quantity = 1) =>
  http
    .post('/checkout/intent')
    .send({ quote: cart(variationId, quantity), email, billing: address, shipping: address });
const quote = async (variationId: string, holdToken?: string) =>
  (
    await http
      .post('/cart/quote')
      .send({ ...cart(variationId), holdToken })
      .expect(200)
  ).body;
const pay = (orderId: number, email = BUYER) =>
  http.post('/square/payments').send({ orderId, email, sourceId: 'cnon:card' });
const row = async (id: number) =>
  (await pglite.query<any>('select * from public.orders where id = $1', [id])).rows[0];
const events = async (id: number, type: string) =>
  (
    await pglite.query<{ data: any }>(
      'select data from public.order_events where order_id = $1 and event_type = $2 order by id',
      [id, type],
    )
  ).rows.map((e) => e.data);
const stockOf = async (variationId: string) =>
  (
    await pglite.query<{ quantity: number }>(
      'select quantity from public.inventory_snapshots where square_variation_id = $1',
      [variationId],
    )
  ).rows[0].quantity;

/** A provider that never answers: the request ends only when its time limit aborts it. */
const hang = (init: RequestInit | undefined) =>
  new Promise((_, reject) =>
    init!.signal!.addEventListener('abort', () => reject(init!.signal!.reason as Error)),
  );
/** Runs `work` with Square, PayPal and Resend faked, and returns the emails sent meanwhile. */
const withProviders = async (
  o: {
    charge?: (init: RequestInit | undefined) => unknown;
    list?: unknown[];
    paypalOrder?: unknown;
    resend?: () => unknown;
  },
  work: () => Promise<unknown>,
) => {
  const mock = mockFetch({
    '/v2/orders': () => ({ order: { id: `SQ-${unique()}` } }),
    '/v2/payments': (init) =>
      init?.method === 'GET' ? { payments: o.list ?? [] } : (o.charge ?? hang)(init),
    '/v2/refunds': () => ({ refund: { id: `RF-${unique()}`, status: 'COMPLETED' } }),
    '/v1/oauth2/token': () => ({ access_token: 'tok' }),
    '/v1/notifications/verify-webhook-signature': () => ({ verification_status: 'SUCCESS' }),
    '/capture': (init) => hang(init),
    '/v2/checkout/orders': (init) =>
      init?.method === 'GET' ? (o.paypalOrder ?? { status: 'APPROVED' }) : { id: `PP-${unique()}` },
    'api.resend.com': () => o.resend?.() ?? { id: `e-${unique()}` },
  });
  try {
    await work();
    await alerts.idle();
    return mock.calls
      .filter((c) => c.url.includes('api.resend.com'))
      .map((c) => ({
        to: c.body.to[0] as string,
        subject: c.body.subject as string,
        html: c.body.html as string,
      }));
  } finally {
    mock.restore();
  }
};
const chargedAgo = (id: number, minutes: number) =>
  pglite.query(
    `update public.orders set provider_metadata = jsonb_set(provider_metadata, '{capture_started_at}',
       to_jsonb(now() - make_interval(mins => $2::int))) where id = $1`,
    [id, minutes],
  );
/** A checkout whose Square charge got no answer 16 minutes ago: staff may cancel it. */
const unsure = async (variationId: string, email = BUYER, quantity = 1) => {
  let order = { orderId: 0, holdToken: '' };
  await withProviders({}, async () => {
    order = (await intent(variationId, email, quantity).expect(200)).body;
    await pay(order.orderId, email).expect(504);
  });
  await chargedAgo(order.orderId, 16);
  return order;
};
const cancel = (id: number) =>
  http.post(`/admin/orders/${id}/cancel`).set('Authorization', staff.auth).send({}).expect(200);
/** Another buyer checks out the item and pays at once. */
const buy = async (variationId: string, email = 'second@example.com') => {
  let id = 0;
  const mail = await withProviders(
    { charge: () => ({ payment: { id: `PAY-${unique()}`, status: 'COMPLETED' } }) },
    async () => {
      id = (await intent(variationId, email).expect(200)).body.orderId;
      await pay(id, email).expect(200);
    },
  );
  return { id, mail };
};
/** The order's completed payment, as Square lists it or sends it in a webhook, taken `secondsAgo`. */
const payment = async (orderId: number, more: Record<string, unknown> = {}, secondsAgo = 5) => {
  const order = await row(orderId);
  const takenAt = new Date(Date.now() - secondsAgo * 1000).toISOString();
  return {
    id: `PAY-${unique()}`,
    status: 'COMPLETED',
    order_id: order.square_order_id,
    amount_money: { amount: Number(order.total_cents), currency: 'CAD' },
    created_at: takenAt,
    card_details: { card_payment_timeline: { captured_at: takenAt } },
    ...more,
  };
};
const squareEvent = (type: string, object: unknown) => {
  const raw = JSON.stringify({
    event_id: `evt-${unique()}`,
    type,
    created_at: new Date().toISOString(),
    data: { object },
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
const paymentWebhook = (p: unknown) => squareEvent('payment.updated', { payment: p });
const countWebhook = (variationId: string, quantity: number) =>
  squareEvent('inventory.count.updated', {
    inventory_counts: [
      { catalog_object_id: variationId, state: 'IN_STOCK', quantity: String(quantity) },
    ],
  });
const detail = async (id: number) =>
  (await http.get(`/admin/orders/${id}`).set('Authorization', staff.auth).expect(200)).body.order;
const lateSubject = (id: number) => `Paid after it was cancelled: order #${id} needs a decision`;
const toShop = (mail: { to: string; subject: string; html: string }[]) =>
  mail.filter((m) => m.to === OWNER);

describe('a refund puts back what the payment really took', () => {
  const refund = (id: number) =>
    withProviders({}, () =>
      http
        .post(`/admin/orders/${id}/refund`)
        .set('Authorization', owner.auth)
        .send({ restock: true })
        .expect(200),
    );

  it('puts nothing back when the unit had been sold again before the late payment', async () => {
    const item = await product(1, 'manual');
    const { orderId } = await unsure(item);
    await cancel(orderId);
    await buy(item);
    await withProviders({}, async () => paymentWebhook(await payment(orderId)));
    expect((await detail(orderId)).stock_short).toBe(true);
    expect(await stockOf(item)).toBe(0);
    await refund(orderId);
    expect(await stockOf(item)).toBe(0);
    expect((await events(orderId, 'restocked'))[0].items).toEqual([
      { square_variation_id: item, quantity: 0 },
    ]);
    await intent(item, 'third@example.com').expect(409);
  });

  it('puts back only the units that were left, and every unit when none was missing', async () => {
    const part = await product(2, 'manual');
    const short = await unsure(part, BUYER, 2);
    await cancel(short.orderId);
    await buy(part);
    await withProviders({}, async () => paymentWebhook(await payment(short.orderId)));
    await refund(short.orderId);
    expect(await stockOf(part)).toBe(1);

    const whole = await product(1, 'manual');
    const fine = await unsure(whole);
    await cancel(fine.orderId);
    await withProviders({}, async () => paymentWebhook(await payment(fine.orderId)));
    expect((await detail(fine.orderId)).stock_short).toBe(false);
    expect(await stockOf(whole)).toBe(0);
    await refund(fine.orderId);
    expect(await stockOf(whole)).toBe(1);
  });
});

describe('a completed payment for one of our cancelled orders is always recorded', () => {
  it.each([
    ['staff cancelled it, then Square said it held nothing', true, 0],
    ['the payment check let it go because Square held nothing', false, 0],
    ['staff cancelled it eight days ago', true, 8],
  ])('%s', async (_name, byStaff, days) => {
    const { orderId } = await unsure(await product(1, 'square'));
    if (byStaff) await cancel(orderId);
    if (days)
      await pglite.query(
        `update public.orders set provider_metadata = provider_metadata
           || jsonb_build_object('cancelled_at', now() - make_interval(days => $2::int)) where id = $1`,
        [orderId, days],
      );
    else await withProviders({}, () => recovery.run());
    expect((await row(orderId)).status).toBe('cancelled');

    const paid = await payment(orderId);
    const mail = await withProviders({}, () => paymentWebhook(paid));
    expect((await row(orderId)).status).toBe('paid');
    expect(toShop(mail).map((m) => m.subject)).toEqual([lateSubject(orderId)]);
    expect((await events(orderId, 'paid_after_cancel'))[0]).toMatchObject({
      payment_id: paid.id,
      cancelled_by: byStaff ? 'staff' : 'other',
      charge_unanswered: byStaff,
    });
  });

  it('does the same for PayPal', async () => {
    await provider('paypal');
    let orderId = 0;
    let paypalOrderId = '';
    await withProviders({}, async () => {
      ({ orderId, paypalOrderId } = (await intent(await product(1, 'manual')).expect(200)).body);
      await http.post('/paypal/capture').send({ paypalOrderId }).expect(504);
    });
    await chargedAgo(orderId, 16);
    await cancel(orderId);
    await withProviders({}, () => recovery.run());
    expect((await row(orderId)).provider_metadata.payment_checked_at).toBeTruthy();
    const total = Number((await row(orderId)).total_cents);
    const mail = await withProviders({}, () =>
      http
        .post('/webhooks/paypal')
        .send({
          id: `WH-${unique()}`,
          event_type: 'PAYMENT.CAPTURE.COMPLETED',
          resource: {
            id: 'CAP-LATE',
            status: 'COMPLETED',
            amount: { value: (total / 100).toFixed(2), currency_code: 'CAD' },
            supplementary_data: { related_ids: { order_id: paypalOrderId } },
          },
        })
        .expect(200),
    );
    expect((await row(orderId)).provider_payment_id).toBe('CAP-LATE');
    expect(toShop(mail).map((m) => m.subject)).toEqual([lateSubject(orderId)]);
  });

  it('logs a completed payment it does not record, but not a repeat or a payment that is not ours', async () => {
    const { id } = await buy(await product(1, 'manual'));
    const recorded = await row(id);
    const warn = vi.spyOn(Logger.prototype, 'warn');
    const about = () => warn.mock.calls.map((c) => String(c[0])).filter((l) => /webhook/.test(l));
    await paymentWebhook(await payment(id, { id: recorded.provider_payment_id }));
    await paymentWebhook(await payment(id, { order_id: 'a-booth-sale' }));
    expect(about()).toEqual([]);
    await paymentWebhook(await payment(id, { id: 'PAY-SECOND' }));
    expect(about()).toEqual([
      `Order #${id}: Square webhook for payment PAY-SECOND not recorded (the order already has payment ${recorded.provider_payment_id}).`,
    ]);
    expect((await row(id)).provider_payment_id).toBe(recorded.provider_payment_id);
  });
});

describe('a recovered sale does not count against itself', () => {
  it.each([true, false])(
    'when Square’s count for it arrived first (staff cancel: %s)',
    async (byStaff) => {
      const item = await product(1, 'square');
      const { orderId } = await unsure(item);
      if (byStaff) await cancel(orderId);
      const paid = await payment(orderId);
      await countWebhook(item, 0);
      const mail = await withProviders({ list: [paid] }, () => recovery.run());
      expect((await row(orderId)).status).toBe('paid');
      expect(await events(orderId, 'check_stock')).toEqual([]);
      expect((await detail(orderId)).stock_short).toBe(false);
      expect(toShop(mail)).toHaveLength(1);
      expect(toShop(mail)[0].subject + toShop(mail)[0].html).not.toContain('Check stock');
    },
  );

  it('leaves the other unit on sale', async () => {
    const item = await product(2, 'square');
    const { orderId } = await unsure(item);
    const paid = await payment(orderId);
    await countWebhook(item, 1);
    await withProviders({ list: [paid] }, () => recovery.run());
    expect((await quote(item)).warnings).toEqual([]);
  });

  it('still warns when Square counts below zero: the unit sold in person too', async () => {
    const item = await product(1, 'square');
    const { orderId } = await unsure(item);
    const paid = await payment(orderId);
    await countWebhook(item, -1);
    const mail = await withProviders({ list: [paid] }, () => recovery.run());
    expect(toShop(mail)[0].subject).toMatch(/^Check stock: New order/);
    expect(toShop(mail)[0].html).toContain('Square now counts -1');
    expect((await events(orderId, 'check_stock'))[0].items).toEqual([
      expect.objectContaining({ variation_id: item, square_count: -1 }),
    ]);
  });

  it('still counts a sale the last count was too early to include', async () => {
    const item = await product(1, 'square');
    const { orderId } = await unsure(item);
    await withProviders({ list: [await payment(orderId, {}, 0)] }, () => recovery.run());
    expect((await quote(item)).warnings).toEqual([
      expect.objectContaining({ code: 'OUT_OF_STOCK' }),
    ]);
  });

  it('is still new to the Orders badge, however long ago the money was taken', async () => {
    const newPaid = (since: string) =>
      http
        .get(`/admin/orders/new-paid?since=${encodeURIComponent(since)}`)
        .set('Authorization', staff.auth)
        .expect(200);
    const { orderId } = await unsure(await product(1, 'square'));
    const { asOf } = (await newPaid(new Date().toISOString())).body;
    const before = (await newPaid(asOf)).body.count;
    await withProviders({ list: [await payment(orderId, {}, 15 * 60)] }, () => recovery.run());
    const after = (await newPaid(asOf)).body;
    expect(after.count).toBe(before + 1);
    expect(after.recentPaid).toContain(orderId);
    const paidAt = Date.parse((await row(orderId)).paid_at);
    expect(Date.now() - paidAt).toBeGreaterThan(14 * 60_000);
  });

  it('sends no cart reminder for it, also when the cart was saved again after the money was taken', async () => {
    const item = await product(2, 'square');
    const email = 'reloaded@example.com';
    const { orderId } = await unsure(item, email);
    const paid = await payment(orderId, {}, 15 * 60);
    await http
      .post('/checkout/cart-reminder')
      .send({ email, lines: [{ variationId: item, quantity: 1 }] })
      .expect(200);
    await withProviders({ list: [paid] }, () => recovery.run());
    const mail = await withProviders({}, () =>
      shop.app.get(CartReminderService).sendDue(new Date(Date.now() + 4 * 3_600_000)),
    );
    expect(mail.filter((m) => m.to === email)).toEqual([]);
  });
});

describe('an answer that needs a person', () => {
  const needsPerson = async (more: Record<string, unknown>) => {
    const { orderId } = await unsure(await product(1, 'manual'));
    const paid = await payment(orderId, more);
    let mail = await withProviders({ list: [paid] }, () => recovery.run());
    mail = mail.concat(await withProviders({}, () => paymentWebhook(paid)));
    expect(mail).toEqual([]);
    expect((await row(orderId)).status).toBe('pending');
    return orderId;
  };

  it.each([
    ['in full', 'all'],
    ['in part', 100],
  ])('never records a Square payment already refunded %s as a paid order', async (_n, amount) => {
    const total = 5000;
    const orderId = await needsPerson({
      refunded_money: { amount: amount === 'all' ? total : amount, currency: 'CAD' },
    });
    expect((await detail(orderId)).payment_unanswered).toMatchObject({
      needs_person: true,
      in_progress: false,
      reason: 'the Square payment was refunded in Square',
    });
  });

  it('says a different amount in dollars, keeps saying it when Square cannot be asked, and after a cancel', async () => {
    const orderId = await needsPerson({ amount_money: { amount: 1234, currency: 'CAD' } });
    const total = (Number((await row(orderId)).total_cents) / 100).toFixed(2);
    const reason = `Square took $12.34 CAD for a $${total} CAD order`;
    expect((await detail(orderId)).payment_unanswered).toMatchObject({
      needs_person: true,
      reason,
    });
    const down = mockFetch({ '/v2/payments': () => new Response('{}', { status: 500 }) });
    try {
      await recovery.run();
    } finally {
      down.restore();
    }
    expect((await detail(orderId)).payment_unanswered).toMatchObject({
      needs_person: true,
      reason,
    });
    const mail = await withProviders({}, () => orders.flagUnanswered());
    const alert = mail.find((m) => m.subject.includes(`#${orderId},`));
    expect(alert?.html).toContain(reason);
    expect(alert?.html).toContain('does not record it by itself');
    expect(alert?.html).not.toContain('the shop records it on its own');
    await cancel(orderId);
    expect((await detail(orderId)).cancelled_unanswered).toMatchObject({
      needs_person: true,
      reason,
      nothing_taken_at: null,
    });
  });
});

describe('a staff cancel the provider has answered since', () => {
  it('says nothing was taken, to staff and to the buyer’s open checkout, once', async () => {
    process.env.PAYMENT_RECOVERY_INTERVAL_MINUTES = '2';
    const item = await product(1, 'square');
    const { orderId, holdToken } = await unsure(item);
    await cancel(orderId);
    expect((await detail(orderId)).cancelled_unanswered).toMatchObject({
      nothing_taken_at: null,
      watching: true,
    });
    expect((await quote(item, holdToken)).paymentSettled).toBeNull();
    await withProviders({}, () => recovery.run());
    await withProviders({}, () => recovery.run());
    const after = (await detail(orderId)).cancelled_unanswered;
    expect(after.watching).toBe(false);
    expect(Date.parse(after.nothing_taken_at)).toBeGreaterThan(Date.now() - 60_000);
    expect((await quote(item, holdToken)).paymentSettled).toMatchObject({ orderId, paid: false });
    expect(await events(orderId, 'payment_failed')).toEqual([
      { reason: 'no_payment_at_provider', by: 'payment_check', after_cancel: true },
    ]);
  });

  it('stops saying it is watched once the week is over, or while the payment check is off', async () => {
    const { orderId } = await unsure(await product(1, 'square'));
    await cancel(orderId);
    expect((await detail(orderId)).cancelled_unanswered.watching).toBe(false);
    process.env.PAYMENT_RECOVERY_INTERVAL_MINUTES = '2';
    expect((await detail(orderId)).cancelled_unanswered.watching).toBe(true);
    await pglite.query(
      `update public.orders set provider_metadata = provider_metadata
         || jsonb_build_object('cancelled_at', now() - interval '8 days') where id = $1`,
      [orderId],
    );
    expect((await detail(orderId)).cancelled_unanswered).toMatchObject({
      watching: false,
      nothing_taken_at: null,
    });
  });
});

describe('the emails about money', () => {
  const alertOf = async (id: number) => (await events(id, 'charge_unanswered_alert'))[0];
  const retryDue = (id: number) =>
    pglite.query(
      `update public.order_events set data = data || jsonb_build_object('tried_at', now() - interval '1 day')
        where order_id = $1 and data ? 'tried_at'`,
      [id],
    );

  it.each([
    ['the shop’s own limit is reached', { RESEND_DAILY_LIMIT: '1' }, undefined],
    ['Resend answers 429', {}, () => new Response('{}', { status: 429 })],
  ])('are not delivered while %s, and are sent once there is room', async (_n, env, resend) => {
    process.env.STAFF_EMAILS = '';
    const { orderId } = await unsure(await product(1, 'manual'));
    await pglite.query(
      `insert into public.email_usage (day, sent) values ((now() at time zone 'utc')::date, 5)
       on conflict (day) do update set sent = public.email_usage.sent + 5`,
    );
    Object.assign(process.env, env);
    await withProviders({ resend }, () => orders.flagUnanswered());
    const waiting = await alertOf(orderId);
    expect(waiting.delivered).toBe(false);
    expect(waiting.sent_to).toBeUndefined();
    expect(waiting.first_sent_at).toBeUndefined();
    const { rows } = await pglite.query('select 1 from public.email_queue where subject like $1', [
      `%#${orderId},%`,
    ]);
    expect(rows).toEqual([]);

    process.env.RESEND_DAILY_LIMIT = '0';
    await retryDue(orderId);
    const mail = await withProviders({}, () => orders.flagUnanswered());
    expect(mail.filter((m) => m.subject.includes(`#${orderId},`))).toHaveLength(1);
    expect(await alertOf(orderId)).toMatchObject({ delivered: true, sent_to: [OWNER] });
  });

  it('carry the stock warning also when the alert timer sends the late-payment one first', async () => {
    const item = await product(1, 'square');
    const { orderId } = await unsure(item);
    await cancel(orderId);
    await buy(item);
    // the timer's pass runs between the payment's commit and its own follow-up
    vi.spyOn(alerts, 'notifyPaidAfterCancel').mockImplementationOnce(async (id) => {
      await alerts.deliverAlerts();
      await alerts.afterPaidLate(id);
    });
    const mail = await withProviders({}, async () => paymentWebhook(await payment(orderId, {}, 0)));
    const late = toShop(mail).filter((m) => m.subject === lateSubject(orderId));
    expect(late).toHaveLength(1);
    expect(late[0].html).toContain('Check stock first.');
    expect(await events(orderId, 'check_stock')).toHaveLength(1);
  });
});

describe('one unit, two orders whose payments were both unanswered', () => {
  it.each(['manual', 'square'] as const)(
    'warns on the late payment, and on the second one (%s stock)',
    async (source) => {
      const item = await product(1, source);
      const first = await unsure(item, 'first@example.com');
      await cancel(first.orderId);
      const second = await unsure(item, 'second@example.com');
      let mail = await withProviders({}, async () =>
        paymentWebhook(await payment(first.orderId, {}, 0)),
      );
      expect(toShop(mail).map((m) => m.subject)).toEqual([lateSubject(first.orderId)]);
      expect(toShop(mail)[0].html).toContain('Check stock first.');
      expect((await detail(first.orderId)).paid_after_cancel.stock_short).toBe(true);

      mail = await withProviders({}, async () =>
        paymentWebhook(await payment(second.orderId, {}, 0)),
      );
      expect(toShop(mail)[0].subject).toMatch(/^Check stock: New order/);
      expect(await events(second.orderId, 'check_stock')).toHaveLength(1);
      expect((await detail(second.orderId)).stock_short).toBe(true);
    },
  );

  it('does not warn when there is a unit for each', async () => {
    const item = await product(2, 'manual');
    const first = await unsure(item, 'first@example.com');
    await cancel(first.orderId);
    await unsure(item, 'second@example.com');
    await withProviders({}, async () => paymentWebhook(await payment(first.orderId)));
    expect((await detail(first.orderId)).stock_short).toBe(false);
  });
});
