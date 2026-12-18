import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { Db } from '../../database/db.service.js';
import { EmailService } from '../../integrations/email/email.service.js';
import { orderAlertEmails } from '../../config/email.config.js';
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

/** A database with one paid order; `stock` is what the stock query answers, `fail` makes every query throw. */
function fakeDb(options: { stock?: unknown[]; fail?: boolean } = {}) {
  const writes: { sql: string; params: unknown[] }[] = [];
  const check = () => {
    if (options.fail) throw new Error('database down');
  };
  const db = {
    one: async () => (check(), ORDER),
    many: async (sql: string) => (
      check(),
      sql.includes('inventory_snapshots') ? (options.stock ?? []) : ITEMS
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
      { square_variation_id: 'V1', name: 'Rem', quantity: 1, in_stock: 0, sold_since: 1 },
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
      { square_variation_id: 'V1', name: 'Rem <Figure>', quantity: 1, in_stock: 0, sold_since: 1 },
      { square_variation_id: 'V2', name: 'Emilia', quantity: 1, in_stock: 3, sold_since: 2 },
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
