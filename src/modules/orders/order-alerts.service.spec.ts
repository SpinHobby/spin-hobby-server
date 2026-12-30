import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Db } from '../../database/db.service.js';
import { EmailService } from '../../integrations/email/email.service.js';
import { orderAlertEmails, paymentAlertEmails } from '../../config/email.config.js';
import { OrderAlertsService } from './order-alerts.service.js';

const saved = { ...process.env };
beforeEach(() => {
  process.env.MAIL_TRANSPORT = 'mailpit';
  process.env.OWNER_EMAILS = 'boss@spinhobby.com';
  process.env.STAFF_EMAILS = 'helper@spinhobby.com, Boss@SpinHobby.com';
  delete process.env.ORDER_ALERT_EMAILS;
});
afterEach(() => {
  for (const key of Object.keys(process.env)) if (!(key in saved)) delete process.env[key];
  Object.assign(process.env, saved);
});

const ORDER = {
  id: 42,
  total_cents: 12345,
  shipping_method: 'express',
  shipping_carrier: null,
  shipping_service: null,
  shipping_address: { city: 'Calgary <b>', province: 'AB', country: 'CA', address1: '1 Secret St' },
};
const ITEMS = [{ name: 'Rem <Figure>', quantity: 1, is_preorder: false }];

/**
 * A database with one paid order (`order` changes its columns); `stock` is what the stock query answers, `unshipped` what the
 * query for a variation's unshipped orders answers, `fail` makes every query throw.
 */
function fakeDb(
  options: {
    stock?: unknown[];
    unshipped?: unknown[];
    order?: Record<string, unknown>;
    fail?: boolean;
  } = {},
) {
  const writes: { sql: string; params: unknown[] }[] = [];
  const check = () => {
    if (options.fail) throw new Error('database down');
  };
  const db = {
    one: async () => (check(), { ...ORDER, ...options.order }),
    many: async (sql: string) => (
      check(),
      sql.includes('inventory_snapshots')
        ? (options.stock ?? [])
        : sql.includes('order_events')
          ? (options.unshipped ?? [])
          : ITEMS
    ),
    exec: async (sql: string, params: unknown[]) => (check(), writes.push({ sql, params })),
  } as unknown as Db;
  return { db, writes };
}

/** An EmailService whose send() is replaced; the templates are the real ones. */
function fakeEmail(send: (to: string, subject: string, html: string) => Promise<boolean>) {
  const email = new EmailService();
  const calls: { to: string; subject: string; html: string; kind: string }[] = [];
  email.send = async (to, subject, html, kind = 'order') => {
    calls.push({ to, subject, html, kind });
    return send(to, subject, html);
  };
  return { email, calls };
}

describe('paymentAlertEmails', () => {
  it('is the owner and staff by default, and still when ORDER_ALERT_EMAILS is off', () => {
    expect(paymentAlertEmails()).toEqual(['boss@spinhobby.com', 'helper@spinhobby.com']);
    process.env.ORDER_ALERT_EMAILS = 'off';
    expect(orderAlertEmails()).toEqual([]);
    expect(paymentAlertEmails()).toEqual(['boss@spinhobby.com', 'helper@spinhobby.com']);
  });
  it('is only the named addresses when ORDER_ALERT_EMAILS lists some', () => {
    process.env.ORDER_ALERT_EMAILS = 'Packer@spinhobby.com, not-an-address';
    expect(paymentAlertEmails()).toEqual(['packer@spinhobby.com']);
    process.env.ORDER_ALERT_EMAILS = 'not-an-address';
    expect(paymentAlertEmails()).toEqual(['boss@spinhobby.com', 'helper@spinhobby.com']);
  });
});

describe('orderAlertEmails', () => {
  it('is the owner and staff by default, without duplicates', () => {
    expect(orderAlertEmails()).toEqual(['boss@spinhobby.com', 'helper@spinhobby.com']);
  });
  it('is only the named addresses when ORDER_ALERT_EMAILS is set', () => {
    process.env.ORDER_ALERT_EMAILS = 'Packer@spinhobby.com, not-an-address';
    expect(orderAlertEmails()).toEqual(['packer@spinhobby.com']);
  });
  it.each(['off', 'OFF', 'false', '0', 'none'])('is nobody when set to %s', (value) => {
    process.env.ORDER_ALERT_EMAILS = value;
    expect(orderAlertEmails()).toEqual([]);
  });
});

describe('OrderAlertsService', () => {
  it('emails each alert address once (kind order), with the city but not the street, escaped', async () => {
    const { db } = fakeDb();
    const { email, calls } = fakeEmail(async () => true);
    await new OrderAlertsService(db, email).afterPaid(42);
    expect(calls.map((c) => [c.to, c.subject, c.kind])).toEqual([
      ['boss@spinhobby.com', 'New order #42, $123.45', 'order'],
      ['helper@spinhobby.com', 'New order #42, $123.45', 'order'],
    ]);
    const html = calls[0].html;
    expect(html).toContain('Rem &lt;Figure&gt;');
    expect(html).toContain('Calgary &lt;b&gt;, AB, Canada');
    expect(html).toContain('<strong>Shipping:</strong> Express');
    expect(html).not.toContain('1 Secret St');
    expect(html).not.toContain('Not a real order');
    // the footer is true whoever gets it, and names no setting
    expect(html).toContain('You get this for every paid web order.');
    expect(html).not.toContain('ORDER_ALERT_EMAILS');
  });

  it('words "Payment unanswered" with the items held, the last check and what to do; a reminder says so', async () => {
    const { db } = fakeDb({
      order: {
        provider: 'square',
        provider_metadata: { payment_unknown_reason: 'the Square payment is still in progress' },
      },
    });
    const { email } = fakeEmail(async () => true);
    const alerts = new OrderAlertsService(db, email);
    const first = await alerts.compose({
      order_id: 42,
      event_type: 'charge_unanswered_alert',
      data: { stage: 'stuck' },
    });
    expect(first?.subject).toBe('Payment unanswered: order #42, items held');
    expect(first?.html).toContain('Rem &lt;Figure&gt;');
    expect(first?.html).toContain('no answer from Square');
    expect(first?.html).toContain('stay held and off sale');
    expect(first?.html).toContain('the Square payment is still in progress');
    expect(first?.html).toContain('Cancel order');
    const reminder = await alerts.compose({
      order_id: 42,
      event_type: 'charge_unanswered_alert',
      data: { stage: 'reminder' },
    });
    expect(reminder?.subject).toBe('Still unanswered: order #42, items held');
    expect(reminder?.html).toContain('for a day now');
  });

  describe('what "Payment unanswered" says about the held items, with or without a Cancel order button', () => {
    const FREES_ITSELF = 'the shop puts the items back on sale by itself';
    const html = async (metadata: Record<string, unknown>, provider = 'square') => {
      const { db } = fakeDb({ order: { provider, provider_metadata: metadata } });
      const { email } = fakeEmail(async () => true);
      const message = await new OrderAlertsService(db, email).compose({
        order_id: 42,
        event_type: 'charge_unanswered_alert',
        data: { stage: 'stuck' },
      });
      return message?.html ?? '';
    };

    it.each([
      ['square', 'Square'],
      ['paypal', 'PayPal'],
    ])('says the items free themselves once %s holds no payment', async (provider, name) => {
      process.env.PAYMENT_RECOVERY_INTERVAL_MINUTES = '2';
      const words = await html({}, provider);
      expect(words).toContain(`${FREES_ITSELF} once ${name} says so`);
      expect(words).toContain('If the order in the admin shows a Cancel order button');
      expect(words).toContain(`only press it once you have seen that ${name} holds no payment`);
      expect(words).not.toContain('switched off');
    });

    it('does not promise that while the payment check is off, and says to switch it back on', async () => {
      process.env.PAYMENT_RECOVERY_INTERVAL_MINUTES = '0';
      const words = await html({});
      expect(words).not.toContain(FREES_ITSELF);
      expect(words).not.toContain('records it on its own');
      expect(words).toContain('payment check is switched off');
      expect(words).toContain('Switch the check back on');
      expect(words).toContain('the order in the admin shows a Cancel order button');
    });

    it('does not promise that when a person must settle the payment: the items stay held', async () => {
      process.env.PAYMENT_RECOVERY_INTERVAL_MINUTES = '2';
      const words = await html({
        payment_needs_person: true,
        payment_unknown_reason: 'the Square payment was refunded in Square',
      });
      expect(words).not.toContain(FREES_ITSELF);
      expect(words).toContain('does not record it by itself');
      expect(words).toContain('if the order in the admin shows a Cancel order button');
      expect(words).toContain('Without that button the items stay held.');
    });
  });

  it('words "Paid after it was cancelled" as a decision, with the stock warning and an earlier order of the same buyer', async () => {
    const db = {
      one: async (sql: string) =>
        sql.includes(' as ids ') ? { ids: [43] } : { ...ORDER, provider: 'square' },
      many: async (sql: string) =>
        sql.includes('check_stock') ? [{ items: [{ name: 'Rem <Figure>' }] }] : ITEMS,
      exec: async () => undefined,
    } as unknown as Db;
    const { email } = fakeEmail(async () => true);
    const late = await new OrderAlertsService(db, email).compose({
      order_id: 42,
      event_type: 'paid_after_cancel',
      data: { cancelled_by: 'staff', charge_unanswered: true },
    });
    expect(late?.subject).toBe('Paid after it was cancelled: order #42 needs a decision');
    expect(late?.html).toContain('Check stock first.');
    expect(late?.html).toContain('by staff while its payment had no answer');
    expect(late?.html).toContain('The same buyer also paid</strong> order #43');
    expect(late?.html).toContain('refund it in the admin');
  });

  it('marks a test payment, and any order on the staging server, as not real', async () => {
    const test = fakeEmail(async () => true);
    await new OrderAlertsService(
      fakeDb({ order: { provider_payment_id: 'test-42' } }).db,
      test.email,
    ).afterPaid(42);
    expect(test.calls[0].subject).toBe('[Test] New order #42, $123.45');
    expect(test.calls[0].html).toContain(
      '<strong>Not a real order.</strong> It was paid with a test',
    );

    process.env.APP_ENV = 'staging';
    const staging = fakeEmail(async () => true);
    await new OrderAlertsService(
      fakeDb({ order: { provider_payment_id: 'PAY-1' } }).db,
      staging.email,
    ).afterPaid(42);
    expect(staging.calls[0].subject).toBe('[Staging] New order #42, $123.45');
    expect(staging.calls[0].html).toContain('staging (test) server');
  });

  it('warns once in the log when alerts are on but nobody is named to get them', async () => {
    delete process.env.OWNER_EMAILS;
    delete process.env.STAFF_EMAILS;
    const { email, calls } = fakeEmail(async () => true);
    const service = new OrderAlertsService(fakeDb().db, email);
    const warn = vi.spyOn(
      (service as unknown as { logger: { warn: (message: string) => void } }).logger,
      'warn',
    );
    await service.afterPaid(42);
    await service.afterPaid(42);
    expect(calls).toEqual([]);
    expect(warn.mock.calls.map((c) => c[0])).toEqual([
      expect.stringContaining('New-order alerts go to nobody'),
    ]);
  });

  it('never throws when sending fails or throws', async () => {
    const { db } = fakeDb();
    const rejecting = fakeEmail(async () => {
      throw new Error('Resend is down');
    });
    await expect(
      new OrderAlertsService(db, rejecting.email).afterPaid(42),
    ).resolves.toBeUndefined();
    expect(rejecting.calls).toHaveLength(2);
    const refusing = fakeEmail(async () => false);
    await expect(new OrderAlertsService(db, refusing.email).afterPaid(42)).resolves.toBeUndefined();
  });

  it('never throws when the database fails', async () => {
    const { db } = fakeDb({ fail: true });
    const { email, calls } = fakeEmail(async () => true);
    await expect(new OrderAlertsService(db, email).afterPaid(42)).resolves.toBeUndefined();
    expect(calls).toEqual([]);
  });

  it('sends nothing when alerts are off or email is not set up, but still checks the stock', async () => {
    process.env.ORDER_ALERT_EMAILS = 'off';
    const stock = [
      {
        square_variation_id: 'V1',
        name: 'Rem',
        quantity: 1,
        in_stock: 0,
        sold_since: 1,
        square_count: null,
        unsure: 0,
      },
    ];
    const off = fakeDb({ stock });
    const { email, calls } = fakeEmail(async () => true);
    await new OrderAlertsService(off.db, email).afterPaid(42);
    expect(calls).toEqual([]);
    expect(off.writes.map((w) => w.params[0])).toEqual([42]);

    delete process.env.ORDER_ALERT_EMAILS;
    process.env.MAIL_TRANSPORT = 'off';
    await new OrderAlertsService(fakeDb().db, email).afterPaid(42);
    expect(calls).toEqual([]);
  });

  it('flags only the lines the paid orders outnumber, and puts the warning first', async () => {
    const stock = [
      {
        square_variation_id: 'V1',
        name: 'Rem <Figure>',
        quantity: 1,
        in_stock: 0,
        sold_since: 1,
        square_count: null,
        unsure: 0,
      },
      {
        square_variation_id: 'V2',
        name: 'Emilia',
        quantity: 1,
        in_stock: 3,
        sold_since: 2,
        square_count: null,
        unsure: 0,
      },
    ];
    const { db, writes } = fakeDb({ stock });
    const { email, calls } = fakeEmail(async () => true);
    await new OrderAlertsService(db, email).afterPaid(42);
    expect(writes).toHaveLength(1);
    expect(writes[0].sql).toContain("'check_stock'");
    expect(JSON.parse(String(writes[0].params[1]))).toEqual({
      items: [
        {
          variation_id: 'V1',
          name: 'Rem <Figure>',
          quantity: 1,
          in_stock: 0,
          sold_online_since: 1,
        },
      ],
    });
    expect(calls[0].subject).toBe('Check stock: New order #42, $123.45');
    expect(calls[0].html.indexOf('Check stock before packing.')).toBeLessThan(
      calls[0].html.indexOf('New web order'),
    );
    expect(calls[0].html).toContain('Rem &lt;Figure&gt;: bought 1, the stock count shows 0 left.');
    expect(calls[0].html).not.toContain('Emilia: bought');
  });
});

describe('OrderAlertsService.flagOversold (Square counts below zero after payment)', () => {
  const order = (id: number, flagged = false) => ({ id, name: 'Rem', quantity: 1, flagged });

  it('flags the newest unshipped order, one per unit short, and emails the shop', async () => {
    const { db, writes } = fakeDb({ unshipped: [order(9), order(8), order(7)] });
    const { email, calls } = fakeEmail(async () => true);
    expect(await new OrderAlertsService(db, email).flagOversold('V1', -2)).toEqual([9, 8]);
    expect(writes.map((w) => w.params[0])).toEqual([9, 8]);
    expect(JSON.parse(String(writes[0].params[1]))).toEqual({
      items: [
        {
          variation_id: 'V1',
          name: 'Rem',
          quantity: 1,
          square_count: -2,
          source: 'square_webhook',
        },
      ],
    });
    expect(calls[0].subject).toBe('Check stock: order #9, $123.45');
    expect(calls[0].html).toContain('Rem: bought 1, and Square now counts -2');
    expect(calls[0].html).toContain('paid earlier');
  });

  it('does not flag an order twice for the same shortfall', async () => {
    const { db, writes } = fakeDb({ unshipped: [order(9, true), order(8)] });
    const { email, calls } = fakeEmail(async () => true);
    expect(await new OrderAlertsService(db, email).flagOversold('V1', -1)).toEqual([]);
    expect(writes).toEqual([]);
    expect(calls).toEqual([]);
  });

  it('does nothing for a count of zero or more, and never throws', async () => {
    const { db, writes } = fakeDb({ unshipped: [order(9)] });
    const { email } = fakeEmail(async () => true);
    expect(await new OrderAlertsService(db, email).flagOversold('V1', 0)).toEqual([]);
    expect(writes).toEqual([]);
    const broken = new OrderAlertsService(fakeDb({ fail: true }).db, email);
    await expect(broken.flagOversold('V1', -1)).resolves.toEqual([]);
  });
});

describe('OrderAlertsService.countsToCheck (which counts of a Square webhook can show a shortfall)', () => {
  const counts = [
    { variationId: 'NEG', quantity: -1 },
    { variationId: 'PAYPAL', quantity: 0 },
    { variationId: 'PLAIN', quantity: 3 },
  ];

  it('keeps counts below zero and those an unshipped PayPal order holds, with one query for the whole webhook', async () => {
    const queries: unknown[][] = [];
    const db = {
      many: async (_sql: string, params: unknown[]) => (
        queries.push(params),
        [{ square_variation_id: 'PAYPAL' }]
      ),
    } as unknown as Db;
    const service = new OrderAlertsService(db, fakeEmail(async () => true).email);
    expect(await service.countsToCheck(counts)).toEqual([counts[0], counts[1]]);
    expect(queries).toEqual([[['PAYPAL', 'PLAIN']]]);
  });

  it('asks nothing when every count is below zero, and checks every count when the query fails', async () => {
    let asked = 0;
    const quiet = { many: async () => (asked++, []) } as unknown as Db;
    const email = fakeEmail(async () => true).email;
    expect(await new OrderAlertsService(quiet, email).countsToCheck([counts[0]])).toEqual([
      counts[0],
    ]);
    expect(asked).toBe(0);
    const broken = new OrderAlertsService(fakeDb({ fail: true }).db, email);
    expect(await broken.countsToCheck(counts)).toEqual(counts);
  });
});
