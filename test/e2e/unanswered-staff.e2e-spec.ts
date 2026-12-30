import { createHmac } from 'node:crypto';
import { Logger } from '@nestjs/common';
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { OrderAlertsService } from '../../src/modules/orders/order-alerts.service.js';
import { OrdersService } from '../../src/modules/orders/orders.service.js';
import { PaymentRecoveryService } from '../../src/modules/payments/payment-recovery.service.js';
import { mockFetch, seedProduct } from '../support/harness.js';
import { address, startShop } from '../support/shop.js';
import { squarePayments } from '../support/square-payments.js';

/*
 * What staff are told about an unanswered payment, and about one that arrives after a cancel (admin/orders/payment-facts.ts,
 * orders/paid-after-cancel.ts, OrderAlertsService's money alerts), and the payment check's edges around them: a failed lookup, a
 * cancel of an old order, alerts that reached nobody, the stuck count, a retry long after the hold, and the reworded warning.
 * Square, PayPal and Resend are faked; each product is used by one test only.
 */
process.env.PAYMENT_PROVIDER_TIMEOUT_SECONDS = '0.2';
process.env.PAYMENT_RECOVERY_INTERVAL_MINUTES = '0'; // the payment check is run by hand here
const shop = await startShop();
afterAll(() => shop.close());
const { http, pglite, owner, staff } = shop;
const orders = shop.app.get(OrdersService);
const recovery = shop.app.get(PaymentRecoveryService);
const alertsDone = () => shop.app.get(OrderAlertsService).idle();

const STAFF = 'helper@spinhobby.com';
const OWNER = 'boss@spinhobby.com';
const BUYER = 'buyer@example.com';
const saved = { ...process.env };
beforeEach(async () => {
  process.env.STAFF_EMAILS = STAFF;
  await http
    .put('/admin/settings')
    .set('Authorization', owner.auth)
    .send({ payment_provider: 'square' })
    .expect(200);
});
afterEach(() => {
  vi.restoreAllMocks();
  for (const key of Object.keys(process.env)) if (!(key in saved)) delete process.env[key];
  Object.assign(process.env, saved);
});

const unique = () => Math.random().toString(36).slice(2);
let n = 0;
/** A product with `stock` units: entered by hand (`manual`, a recorded sale lowers its stock here) or stocked in Square. */
const product = async (stock = 1, manual = true) => {
  const id = `UST${++n}`;
  await seedProduct(pglite, {
    id,
    name: `Staff side ${id}`,
    category: 'Figures',
    priceCents: 5000,
    stock,
  });
  if (manual)
    await pglite.query(
      "update public.catalog_products set source = 'manual' where square_item_id = $1",
      [id],
    );
  else
    await pglite.query(
      'update public.inventory_snapshots set synced_at = now() where square_variation_id = $1',
      [`${id}_V`],
    );
  return { variationId: `${id}_V`, name: `Staff side ${id}` };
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
    .send({ quote: cart(variationId, quantity), email, billing: address, shipping: address })
    .expect(200);
const pay = (orderId: number, email = BUYER) =>
  http.post('/square/payments').send({ orderId, email, sourceId: 'cnon:card' });
const row = async (id: number) =>
  (
    await pglite.query<any>(
      'select status, total_cents, square_order_id, provider_metadata from public.orders where id = $1',
      [id],
    )
  ).rows[0];
const events = async (id: number) =>
  (
    await pglite.query<{ event_type: string; data: any }>(
      'select event_type, data from public.order_events where order_id = $1 order by id',
      [id],
    )
  ).rows;
const types = async (id: number) => (await events(id)).map((e) => e.event_type);

/** A provider that never answers: the request ends only when its time limit aborts it. */
const hang = (init: RequestInit | undefined) =>
  new Promise((_, reject) =>
    init!.signal!.addEventListener('abort', () => reject(init!.signal!.reason as Error)),
  );
const atSquare = squarePayments();
/** Square and Resend: `charge` answers a payment, `list` what the payment check lists, `resend` each email. */
const square = (
  o: {
    charge?: (init: RequestInit | undefined) => unknown;
    list?: () => unknown;
    resend?: (to: string) => unknown;
  } = {},
) => {
  const mock = mockFetch({
    '/v2/orders': () => ({ order: { id: `SQ-${unique()}` } }),
    '/v2/payments/': atSquare.lookup,
    '/v2/payments': (init) =>
      init?.method === 'GET'
        ? (o.list?.() ?? { payments: [] })
        : atSquare.charge(init, (o.charge ?? hang)(init)),
    'api.resend.com': (init) =>
      o.resend?.((JSON.parse(String(init?.body)) as { to: string[] }).to[0]) ?? {
        id: `e-${unique()}`,
      },
  });
  return {
    ...mock,
    charges: () => mock.calls.filter((c) => c.url.endsWith('/v2/payments')).length,
    mail: () =>
      mock.calls
        .filter((c) => c.url.includes('api.resend.com'))
        .map((c) => ({
          to: c.body.to[0] as string,
          subject: c.body.subject as string,
          html: c.body.html as string,
        })),
  };
};
const completed = () => ({
  payment: { id: `SQ-PAY-${unique()}`, status: 'COMPLETED', receipt_url: 'https://sq/r' },
});
/** What Square lists for the order: its payment, completed unless `status` says otherwise. */
const listed = async (orderId: number, status = 'COMPLETED') => {
  const r = await row(orderId);
  return {
    payments: [
      atSquare.hold({
        id: `PAY-${unique()}`,
        status,
        order_id: r.square_order_id,
        amount_money: { amount: Number(r.total_cents), currency: 'CAD' },
        receipt_url: 'https://sq/r',
      }),
    ],
  };
};
/** The order's latest charge attempt (and so its earliest unsure one) was `minutes` ago. */
const chargedAgo = (id: number, minutes: number) =>
  pglite.query(
    `update public.orders set provider_metadata = jsonb_set(provider_metadata, '{capture_started_at}',
       to_jsonb(now() - make_interval(mins => $2::int))) where id = $1`,
    [id, minutes],
  );
/** A checkout whose Square charge got no answer (a timeout): pending, its charge asked for. */
const unsure = async (variationId: string, email = BUYER, quantity = 1) => {
  const mock = square();
  try {
    const { orderId, holdToken } = (await intent(variationId, email, quantity)).body;
    expect((await pay(orderId, email).expect(504)).body.code).toBe('PAYMENT_UNCONFIRMED');
    return { orderId: orderId as number, holdToken: holdToken as string };
  } finally {
    mock.restore();
  }
};
const squareWebhook = (payment: unknown) => {
  const raw = JSON.stringify({
    event_id: `evt-${unique()}`,
    type: 'payment.updated',
    created_at: new Date().toISOString(),
    data: { type: 'payment', object: { payment } },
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
const detail = async (id: number, auth = staff.auth) =>
  (await http.get(`/admin/orders/${id}`).set('Authorization', auth).expect(200)).body.order;
const listRow = async (id: number, auth = staff.auth) => {
  const body = (
    await http.get(`/admin/orders?view=all&q=${id}`).set('Authorization', auth).expect(200)
  ).body;
  expect(JSON.stringify(body)).not.toContain('hold_token_hash');
  return (body.items as any[]).find((o) => o.id === id);
};
const cancel = (id: number) =>
  http.post(`/admin/orders/${id}/cancel`).set('Authorization', staff.auth).send({});
const health = async () => (await http.get('/health')).body.checks.payments;
/** The shop's alert pass, as its timer runs it; returns the emails it sent. */
const alertPass = async (o: Parameters<typeof square>[0] = {}) => {
  const mock = square(o);
  try {
    await orders.flagUnanswered();
    await alertsDone();
    return mock.mail();
  } finally {
    mock.restore();
  }
};
/** The order's undelivered alerts were last tried long ago: the next pass tries them again (each failure waits longer). */
const retryDue = (orderId: number) =>
  pglite.query(
    `update public.order_events set data = data || jsonb_build_object('tried_at', now() - interval '1 day')
      where order_id = $1 and data ? 'tried_at'`,
    [orderId],
  );
/** Moves the order's first unanswered-payment alert, and when its email first reached someone, `minutes` back. */
const firstSentAgo = (orderId: number, minutes: number) =>
  pglite.query(
    `update public.order_events set created_at = now() - make_interval(mins => $2::int),
            data = data || jsonb_build_object('first_sent_at', now() - make_interval(mins => $2::int))
      where order_id = $1 and event_type = 'charge_unanswered_alert' and data ->> 'stage' = 'stuck'`,
    [orderId, minutes],
  );
const noHash = (body: unknown) => expect(JSON.stringify(body)).not.toContain('hold_token_hash');

describe("the admin's order answers say what is known of an unanswered payment", () => {
  it('marks an unsure charge in the list and the drawer, never an ordinary checkout or a paid order, and its staff cancel', async () => {
    const unsureItem = await product();
    const { orderId } = await unsure(unsureItem.variationId);
    // an ordinary unpaid checkout (its charge never asked for) and a paid order
    const plain = (await intent((await product()).variationId)).body.orderId as number;
    const paidItem = await product();
    const mock = square({ charge: completed });
    let paid: number;
    try {
      paid = (await intent(paidItem.variationId)).body.orderId;
      await pay(paid).expect(200);
      await alertsDone();
    } finally {
      mock.restore();
    }

    for (const auth of [staff.auth, owner.auth]) {
      for (const o of [await listRow(orderId, auth), await detail(orderId, auth)]) {
        noHash(o);
        expect(o.stage).toBe('pending');
        expect(o.payment_unanswered).toMatchObject({
          provider: 'square',
          in_progress: false,
          reason: null,
          alerted: false,
          payment_check_on: false, // this test runs the check by hand (PAYMENT_RECOVERY_INTERVAL_MINUTES=0)
        });
        expect(Date.parse(o.payment_unanswered.since)).toBeGreaterThan(Date.now() - 60_000);
        expect(
          Date.parse(o.payment_unanswered.cancel_from) - Date.parse(o.payment_unanswered.since),
        ).toBe(15 * 60_000);
        expect(o.cancelled_unanswered).toBeNull();
        expect(o.paid_after_cancel).toBeNull();
      }
      for (const id of [plain, paid!]) {
        for (const o of [await listRow(id, auth), await detail(id, auth)]) {
          noHash(o);
          expect(o.payment_unanswered).toBeNull();
          expect(o.cancelled_unanswered).toBeNull();
          expect(o.paid_after_cancel).toBeNull();
        }
      }
    }

    // too early to cancel: refused, saying why and when to try again
    const early = (await cancel(orderId).expect(409)).body;
    expect(early.code).toBe('PAYMENT_IN_PROGRESS');
    expect(early.error).toMatch(
      /^A payment for this order is in progress: its charge was asked for less than a minute ago and Square may still answer it, so the order can't be cancelled yet\. Try again at \d{1,2}:\d\d [ap]\.m\. \(in 15 minutes\), after looking the order up in Square: if the money is there, don't cancel\.$/,
    );
    await chargedAgo(orderId, 6);
    expect((await cancel(orderId).expect(409)).body.error).toContain(
      'asked for 6 minutes ago and Square may still answer it',
    );
    expect((await cancel(orderId).expect(409)).body.error).toContain('(in 9 minutes)');

    // the payment check says Square still has it in progress: the answers say so, with its reason
    await chargedAgo(orderId, 16);
    const approved = await listed(orderId, 'APPROVED');
    let check = square({ list: () => approved });
    try {
      await recovery.run();
    } finally {
      check.restore();
    }
    expect((await detail(orderId)).payment_unanswered).toMatchObject({
      in_progress: true,
      reason: 'the Square payment is still in progress',
    });
    expect((await detail(orderId)).payment_unanswered.last_checked_at).toBeTruthy();
    expect((await alertPass()).map((m) => m.subject)).toEqual([
      `Payment unanswered: order #${orderId}, items held`,
      `Payment unanswered: order #${orderId}, items held`,
    ]);
    expect((await listRow(orderId)).payment_unanswered.alerted).toBe(true);
    expect((await cancel(orderId).expect(409)).body.error).toContain('still in progress');

    // Square then lists a payment for another amount: still no definite answer, but no longer in progress, so staff may cancel it
    const odd = await listed(orderId, 'COMPLETED');
    odd.payments[0].amount_money.amount += 1;
    check = square({ list: () => odd });
    try {
      await recovery.run();
    } finally {
      check.restore();
    }
    expect((await cancel(orderId).expect(200)).body.status).toBe('cancelled');
    const after = await detail(orderId);
    noHash(after);
    expect(after.stage).toBe('cancelled');
    expect(after.payment_unanswered).toBeNull();
    expect(Date.parse(after.cancelled_unanswered.at)).toBeGreaterThan(Date.now() - 60_000);
    expect(after.paid_after_cancel).toBeNull();
    expect((await listRow(orderId)).cancelled_unanswered).not.toBeNull();
    const byStaff = (await events(orderId)).find((e) => e.event_type === 'cancelled');
    expect(byStaff?.data).toMatchObject({ charge_unanswered: true });
    expect((await row(orderId)).provider_metadata.cancelled_at).toBeTruthy();
  });
});

describe('a payment that arrives after its order was cancelled', () => {
  type Case = {
    name: string;
    cancelledBy: 'staff' | 'hold';
    via: 'payment_check' | 'square_webhook';
    resold: false | 'manual' | 'square';
  };
  const cases: Case[] = [
    {
      name: 'staff cancel, then the payment check',
      cancelledBy: 'staff',
      via: 'payment_check',
      resold: false,
    },
    {
      name: 'the old hold cancelled it, then the webhook',
      cancelledBy: 'hold',
      via: 'square_webhook',
      resold: false,
    },
    {
      name: 'staff cancel, the unit sold again (by hand), then the payment check',
      cancelledBy: 'staff',
      via: 'payment_check',
      resold: 'manual',
    },
    {
      name: 'staff cancel, the unit sold again (in Square), then the webhook',
      cancelledBy: 'staff',
      via: 'square_webhook',
      resold: 'square',
    },
    {
      name: 'the old hold cancelled it, the unit sold again (by hand), then the webhook',
      cancelledBy: 'hold',
      via: 'square_webhook',
      resold: 'manual',
    },
  ];

  it.each(cases)(
    '$name: one event, one email to the owner and staff, the stock warning, the admin marks it',
    async (c) => {
      const item = await product(1, c.resold !== 'square');
      const { orderId } = await unsure(item.variationId);
      await chargedAgo(orderId, 16);
      if (c.cancelledBy === 'staff') await cancel(orderId).expect(200);
      else {
        // what the 30-minute hold did to an unsure order before the unsure-charge rule
        await pglite.query("update public.orders set status = 'cancelled' where id = $1", [
          orderId,
        ]);
        await pglite.query(
          "insert into public.order_events (order_id, event_type, data) values ($1, 'expired', '{}')",
          [orderId],
        );
      }
      let second: number | null = null;
      if (c.resold) {
        // another buyer takes the unit that the cancel freed, and pays at once
        const m = square({ charge: completed });
        try {
          second = (await intent(item.variationId, 'second@example.com')).body.orderId;
          await pay(second!, 'second@example.com').expect(200);
          await alertsDone();
        } finally {
          m.restore();
        }
      }

      const payment = (await listed(orderId)).payments[0];
      const warn = vi.spyOn(Logger.prototype, 'warn');
      const m = square({ list: () => ({ payments: [payment] }) });
      try {
        if (c.via === 'payment_check') expect((await recovery.run()).recovered).toBe(1);
        else expect((await squareWebhook(payment)).body).toEqual({ success: true });
        await alertsDone();
        expect((await row(orderId)).status).toBe('paid');
        const mail = m.mail();
        const toShop = mail.filter((e) => e.to !== BUYER);
        expect(toShop.map((e) => [e.to, e.subject])).toEqual([
          [OWNER, `Paid after it was cancelled: order #${orderId} needs a decision`],
          [STAFF, `Paid after it was cancelled: order #${orderId} needs a decision`],
        ]);
        expect(toShop[0].html).toContain(
          c.cancelledBy === 'staff'
            ? 'already been cancelled by staff while its payment had no answer'
            : 'already been cancelled when its checkout ran out of time',
        );
        expect(toShop[0].html.includes('Check stock first.')).toBe(!!c.resold);
        // the buyer's receipt promises no packing date, only an email either way
        const receipt = mail.filter((e) => e.to === BUYER);
        expect(receipt).toHaveLength(1);
        expect(receipt[0].html).toContain(
          'Your payment reached us after this order had been cancelled',
        );
        expect(receipt[0].html).not.toContain("We'll pack your order");
      } finally {
        m.restore();
      }
      const history = await events(orderId);
      const late = history.filter((e) => e.event_type === 'paid_after_cancel');
      expect(late).toHaveLength(1);
      expect(late[0].data).toMatchObject({
        payment_id: payment.id,
        via: c.via,
        cancelled_by: c.cancelledBy,
        delivered: true,
        sent_to: [OWNER, STAFF],
      });
      expect(history.some((e) => e.event_type === 'check_stock')).toBe(!!c.resold);
      if (c.resold)
        expect(warn.mock.calls.map((x) => String(x[0])).join('\n')).toMatch(
          new RegExp(
            `Order #${orderId} (may have bought units that are already gone|was paid after it was cancelled, and some of its units may no longer be in stock)`,
          ),
        );

      for (const o of [await listRow(orderId), await detail(orderId)]) {
        noHash(o);
        expect(o.stage).toBe('to_ship');
        expect(o.paid_after_cancel).toMatchObject({
          cancelled_by: c.cancelledBy,
          stock_short: !!c.resold,
          also_paid: [],
          open: true,
        });
        expect(o.cancelled_unanswered !== null).toBe(c.cancelledBy === 'staff');
      }
      if (second) expect((await detail(second)).paid_after_cancel).toBeNull();
      // the next alert passes send nothing more
      expect(await alertPass()).toEqual([]);
      // staff act: once shipped, the order no longer waits for a decision
      await http
        .post(`/admin/orders/${orderId}/ship`)
        .set('Authorization', staff.auth)
        .send({ trackingNumber: 'TRACK1', carrier: 'Canada Post' })
        .expect(200);
      expect((await detail(orderId)).paid_after_cancel.open).toBe(false);
    },
  );

  it('names the other order when the buyer paid again after the cancel (the walk, case F2)', async () => {
    const item = await product(2);
    const { orderId } = await unsure(item.variationId, BUYER, 2);
    await chargedAgo(orderId, 16);
    await cancel(orderId).expect(200);
    const m1 = square({ charge: completed });
    let again: number;
    try {
      again = (await intent(item.variationId, BUYER, 2)).body.orderId;
      await pay(again).expect(200);
      await alertsDone();
    } finally {
      m1.restore();
    }
    const payment = await listed(orderId);
    const m = square({ list: () => payment });
    try {
      await recovery.run();
      await alertsDone();
      const toShop = m.mail().filter((e) => e.to !== BUYER);
      expect(toShop).toHaveLength(2);
      expect(toShop[0].html).toContain(`The same buyer also paid</strong> order #${again!}`);
      expect(toShop[0].html).toContain('Check stock first.');
    } finally {
      m.restore();
    }
    expect((await detail(orderId)).paid_after_cancel).toMatchObject({
      also_paid: [again!],
      stock_short: true,
      open: true,
    });
  });
});

describe('the payment check around a staff cancel', () => {
  it('keeps watching an order cancelled when its last attempt is 8 days old, for a week from the cancel', async () => {
    for (const via of ['payment_check', 'square_webhook'] as const) {
      const { orderId } = await unsure((await product()).variationId);
      await chargedAgo(orderId, 8 * 24 * 60);
      await cancel(orderId).expect(200);
      const payment = (await listed(orderId)).payments[0];
      const m = square({ list: () => ({ payments: [payment] }) });
      try {
        if (via === 'payment_check') expect((await recovery.run()).recovered).toBe(1);
        else await squareWebhook(payment);
        await alertsDone();
      } finally {
        m.restore();
      }
      expect((await row(orderId)).status).toBe('paid');
      expect(await types(orderId)).toContain('paid_after_cancel');
    }
    // more than a week after the cancel, it has left the check; only Square's own word that it was paid still records it
    const { orderId } = await unsure((await product()).variationId);
    await chargedAgo(orderId, 16);
    await cancel(orderId).expect(200);
    await pglite.query(
      `update public.orders set provider_metadata = provider_metadata
         || jsonb_build_object('cancelled_at', now() - interval '8 days') where id = $1`,
      [orderId],
    );
    const payment = (await listed(orderId)).payments[0];
    const m = square({ list: () => ({ payments: [payment] }) });
    try {
      await recovery.run();
      expect((await row(orderId)).status).toBe('cancelled');
      await squareWebhook(payment);
      await alertsDone();
    } finally {
      m.restore();
    }
    expect((await row(orderId)).status).toBe('paid');
  });

  it('takes a staff-cancelled order off the stuck count at once, while still recording a late payment', async () => {
    const { orderId } = await unsure((await product()).variationId);
    await chargedAgo(orderId, 16);
    const before = await health();
    expect(before.ok).toBe(false);
    await cancel(orderId).expect(200);
    expect((await health()).stuck).toBe(before.stuck - 1);
    const payment = await listed(orderId);
    const m = square({ list: () => payment });
    try {
      expect((await recovery.run()).recovered).toBe(1);
      await alertsDone();
    } finally {
      m.restore();
    }
    expect((await row(orderId)).status).toBe('paid');
  });
});

describe('who is told, and when', () => {
  it('emails the unanswered alert to the owner and staff with ORDER_ALERT_EMAILS=off, while "New order" stays off', async () => {
    process.env.ORDER_ALERT_EMAILS = 'off';
    const { orderId } = await unsure((await product()).variationId);
    await chargedAgo(orderId, 20);
    const sent = (await alertPass()).filter((e) => e.subject.includes(`#${orderId},`));
    expect(sent.map((e) => [e.to, e.subject])).toEqual([
      [OWNER, `Payment unanswered: order #${orderId}, items held`],
      [STAFF, `Payment unanswered: order #${orderId}, items held`],
    ]);
    const m = square({ charge: completed });
    try {
      const paid = (await intent((await product()).variationId)).body.orderId;
      await pay(paid).expect(200);
      await alertsDone();
      expect(m.mail().filter((e) => e.to !== BUYER)).toEqual([]);
    } finally {
      m.restore();
    }
    // ORDER_ALERT_EMAILS naming addresses still replaces the owner and staff
    process.env.ORDER_ALERT_EMAILS = 'packer@spinhobby.com';
    const other = await unsure((await product()).variationId);
    await chargedAgo(other.orderId, 20);
    expect(
      (await alertPass()).filter((e) => e.subject.includes(`#${other.orderId},`)).map((e) => e.to),
    ).toEqual(['packer@spinhobby.com']);
  });

  it('tries an alert that reached nobody again later, never sending anyone the same email twice, and logs it once', async () => {
    const { orderId } = await unsure((await product()).variationId);
    await chargedAgo(orderId, 20);
    const warn = vi.spyOn(Logger.prototype, 'warn');
    // Resend refuses every email for two tries, then only the staff address once
    const subject = `Payment unanswered: order #${orderId}, items held`;
    const mine = (mail: { subject: string; to: string }[]) =>
      mail.filter((e) => e.subject === subject).map((e) => e.to);
    const down = () => new Response('{}', { status: 500 });
    expect(mine(await alertPass({ resend: down }))).toEqual([OWNER, STAFF]);
    // a failed alert waits before it is tried again (10 minutes after its first failure, longer after each), so the next pass leaves it
    expect(mine(await alertPass({ resend: down }))).toEqual([]);
    await retryDue(orderId);
    expect(mine(await alertPass({ resend: down }))).toEqual([OWNER, STAFF]);
    await retryDue(orderId);
    expect(mine(await alertPass({ resend: (to) => (to === STAFF ? down() : undefined) }))).toEqual([
      OWNER,
      STAFF,
    ]);
    // the owner was reached: only the staff address is tried again, and then nobody
    await retryDue(orderId);
    expect(mine(await alertPass())).toEqual([STAFF]);
    await retryDue(orderId);
    expect(mine(await alertPass())).toEqual([]);
    const lines = warn.mock.calls
      .map((c) => String(c[0]))
      .filter((l) => l.startsWith(`Payment-unanswered email for order #${orderId} did not reach`));
    expect(lines).toHaveLength(1);
    const alert = (await events(orderId)).find((e) => e.event_type === 'charge_unanswered_alert');
    expect(alert?.data).toMatchObject({ stage: 'stuck', delivered: true, sent_to: [OWNER, STAFF] });
  });

  it('with nobody to email, logs it once and emails them once someone is named', async () => {
    delete process.env.STAFF_EMAILS;
    process.env.OWNER_EMAILS = '';
    const { orderId } = await unsure((await product()).variationId);
    await chargedAgo(orderId, 20);
    const warn = vi.spyOn(Logger.prototype, 'warn');
    expect(await alertPass()).toEqual([]);
    await retryDue(orderId);
    expect(await alertPass()).toEqual([]);
    expect(
      warn.mock.calls.filter((c) =>
        String(c[0]).startsWith(`Order #${orderId}: no one could be emailed`),
      ),
    ).toHaveLength(1);
    process.env.OWNER_EMAILS = OWNER;
    await retryDue(orderId);
    expect(
      (await alertPass()).filter((e) => e.subject.includes(`#${orderId},`)).map((e) => e.to),
    ).toEqual([OWNER]);
  });

  it('gives an order first seen after a day one email, and the reminder a day after it', async () => {
    const { orderId } = await unsure((await product()).variationId);
    await chargedAgo(orderId, 25 * 60);
    const mine = (mail: { subject: string }[]) =>
      mail.filter((e) => e.subject.includes(`#${orderId},`)).map((e) => e.subject);
    expect(mine(await alertPass())).toEqual([
      `Payment unanswered: order #${orderId}, items held`,
      `Payment unanswered: order #${orderId}, items held`,
    ]);
    expect(mine(await alertPass())).toEqual([]);
    await firstSentAgo(orderId, 24 * 60 + 1);
    expect(mine(await alertPass())).toEqual([
      `Still unanswered: order #${orderId}, items held`,
      `Still unanswered: order #${orderId}, items held`,
    ]);
    expect(mine(await alertPass())).toEqual([]);
  });

  it("counts the reminder's day from when the first email reached someone, so a held-up first email is not followed at once", async () => {
    delete process.env.STAFF_EMAILS;
    process.env.OWNER_EMAILS = '';
    const { orderId } = await unsure((await product()).variationId);
    await chargedAgo(orderId, 25 * 60);
    const mine = (mail: { subject: string }[]) =>
      mail.filter((e) => e.subject.includes(`#${orderId},`)).map((e) => e.subject);
    expect(mine(await alertPass())).toEqual([]);
    // a day passes with nobody to email, then the owner is named
    await pglite.query(
      `update public.order_events set created_at = now() - interval '25 hours'
        where order_id = $1 and event_type = 'charge_unanswered_alert'`,
      [orderId],
    );
    process.env.OWNER_EMAILS = OWNER;
    await retryDue(orderId);
    expect(mine(await alertPass())).toEqual([`Payment unanswered: order #${orderId}, items held`]);
    expect(mine(await alertPass())).toEqual([]);
    // the reminder comes a day after that first email reached the owner
    await firstSentAgo(orderId, 24 * 60 + 1);
    expect(mine(await alertPass())).toEqual([`Still unanswered: order #${orderId}, items held`]);
    expect(mine(await alertPass())).toEqual([]);
  });
});

describe('a refused cancel is worded from the order as it is after the refusal', () => {
  it('counts the wait from a retry that started meanwhile, and says so when the order was paid meanwhile', async () => {
    const { orderId } = await unsure((await product()).variationId);
    await chargedAgo(orderId, 20);
    const real = OrdersService.prototype.cancelUnpaid;
    // the buyer's retry starts between the admin's read and cancelUnpaid's lock
    const spy = vi
      .spyOn(OrdersService.prototype, 'cancelUnpaid')
      .mockImplementationOnce(async function (this: OrdersService, id: number, adminId: string) {
        await chargedAgo(id, 0);
        return real.call(this, id, adminId);
      });
    const raced = (await cancel(orderId).expect(409)).body;
    expect(raced.code).toBe('PAYMENT_IN_PROGRESS');
    expect(raced.error).toContain('asked for less than a minute ago');
    expect(raced.error).toContain('(in 15 minutes)');
    // the order is paid between the read and the lock: never "try again"
    await chargedAgo(orderId, 20);
    spy.mockImplementationOnce(async (id: number) => {
      await pglite.query(
        "update public.orders set status = 'paid', paid_at = now() where id = $1",
        [id],
      );
      return { cancelled: false };
    });
    const paid = (await cancel(orderId).expect(409)).body;
    expect(paid.code).toBe('ORDER_PAID');
    expect(paid.error).toBe(
      'This order was paid a moment ago, so it was not cancelled. Open it again: cancelling a paid order refunds it.',
    );
    expect((await row(orderId)).status).toBe('paid');
  });
});

describe('a new attempt to charge an order unsure for longer than the hold', () => {
  it('is refused with 504 PAYMENT_UNCONFIRMED and never reaches Square; inside the hold it goes on as before', async () => {
    const { orderId } = await unsure((await product()).variationId);
    await chargedAgo(orderId, 31);
    let m = square({ charge: completed });
    try {
      const refused = (await pay(orderId).expect(504)).body;
      expect(refused.code).toBe('PAYMENT_UNCONFIRMED');
      expect(refused.error).toMatch(
        /^We're still checking whether your earlier payment for this order went through/,
      );
      expect(m.charges()).toBe(0);
    } finally {
      m.restore();
    }
    expect((await row(orderId)).status).toBe('pending');
    // inside the hold: the retry goes to Square with the same key, as before
    const inside = await unsure((await product()).variationId);
    await chargedAgo(inside.orderId, 10);
    m = square({ charge: completed });
    try {
      expect((await pay(inside.orderId).expect(200)).body.status).toBe('paid');
      expect(m.charges()).toBe(1);
      await alertsDone();
    } finally {
      m.restore();
    }
  });

  it('is refused for PayPal too, without asking PayPal to capture', async () => {
    await http
      .put('/admin/settings')
      .set('Authorization', owner.auth)
      .send({ payment_provider: 'paypal' })
      .expect(200);
    const captures: string[] = [];
    const paypal = (capture: (init: RequestInit | undefined) => unknown) =>
      mockFetch({
        '/v1/oauth2/token': () => ({ access_token: 'tok' }),
        '/capture': (init, url) => (captures.push(url), capture(init)),
        '/v2/checkout/orders': (init) =>
          init?.method === 'GET' ? { status: 'APPROVED' } : { id: `PP-${unique()}` },
        'api.resend.com': () => ({ id: `e-${unique()}` }),
      });
    let m = paypal(hang);
    let paypalOrderId: string;
    try {
      paypalOrderId = (await intent((await product()).variationId)).body.paypalOrderId;
      const first = await http.post('/paypal/capture').send({ paypalOrderId }).expect(504);
      expect(first.body.code).toBe('PAYMENT_UNCONFIRMED');
    } finally {
      m.restore();
    }
    expect(captures).toHaveLength(1);
    const { rows } = await pglite.query<{ id: number }>(
      "select id from public.orders where provider_metadata ->> 'paypal_order_id' = $1",
      [paypalOrderId!],
    );
    await chargedAgo(rows[0].id, 31);
    m = paypal(() => ({ status: 'COMPLETED' }));
    try {
      const again = await http.post('/paypal/capture').send({ paypalOrderId: paypalOrderId! });
      expect(again.status).toBe(504);
      expect(again.body.code).toBe('PAYMENT_UNCONFIRMED');
    } finally {
      m.restore();
    }
    expect(captures).toHaveLength(1);
  });
});

describe("the buyer's own reworded warning", () => {
  it('says "You bought" only when their paid order holds what the cart asks for, never in place of a cut quantity', async () => {
    const item = await product(3, false);
    const { orderId, holdToken } = await unsure(item.variationId);
    await chargedAgo(orderId, 6);
    const payment = await listed(orderId);
    const m = square({ list: () => payment });
    try {
      expect((await recovery.run()).recovered).toBe(1);
      await alertsDone();
    } finally {
      m.restore();
    }
    const quote = async (quantity: number) =>
      (
        await http
          .post('/cart/quote')
          .send({ ...cart(item.variationId, quantity), holdToken })
          .expect(200)
      ).body;
    // 1 bought, 2 left: asking for 3 is cut to 2, and says so
    const more = await quote(3);
    expect(more.paymentSettled).toMatchObject({ orderId, paid: true });
    expect(more.warnings).toEqual([
      {
        variationId: item.variationId,
        code: 'QTY_REDUCED',
        message: `Only 2 of ${item.name} can be added.`,
      },
    ]);
    noHash(more);
    // the other two sell in the shop and Square counts all three: asking for the one they bought reads as theirs
    await pglite.query(
      'update public.inventory_snapshots set quantity = 0, synced_at = now() where square_variation_id = $1',
      [item.variationId],
    );
    const same = await quote(1);
    expect(same.warnings).toEqual([
      {
        variationId: item.variationId,
        code: 'OUT_OF_STOCK',
        message: `You bought ${item.name}: it's in your order #${orderId}.`,
      },
    ]);
  });
});
