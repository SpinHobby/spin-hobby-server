import { afterAll, describe, expect, it } from 'vitest';
import { RemindersScheduler } from '../../src/modules/reminders/reminders.scheduler.js';
import { mockFetch, seedProduct } from '../support/harness.js';
import { address, past, startShop } from '../support/shop.js';

const shop = await startShop();
afterAll(shop.close);
const { http, pglite, app } = shop;
const scheduler = app.get(RemindersScheduler);

/** A product added `daysAgo` days ago (in stock unless `stock` is 0). */
async function product(id: string, name: string, daysAgo: number, stock = 1, series?: string) {
  await seedProduct(pglite, { id, name, category: 'Goods', priceCents: 2000, stock, series });
  await pglite.query(
    'update public.catalog_products set created_at = $2 where square_item_id = $1',
    [id, past(daysAgo)],
  );
}

// the shop's sample products came in long ago, so only the ones below are new
await pglite.query('update public.catalog_products set created_at = $1, square_created_at = null', [
  past(1000),
]);
await product('WBOLD', 'Frieren Acrylic Stand', 300, 0, 'Frieren'); // what the lapsed shopper bought
await product('WBFRN', 'Frieren Keychain', 40, 1, 'Frieren');
await product('WBNEW1', 'Paint Brush Set', 5);
await product('WBNEW2', 'Display Case', 10);
await product('WBGONE', 'Sold Out Badge', 3, 0);

/** An order paid `daysAgo` days ago, straight in the database. */
async function order(email: string, daysAgo: number, status = 'shipped', items = ['WBOLD']) {
  const { rows } = await pglite.query<{ id: number }>(
    `insert into public.orders (status, provider, subtotal_cents, shipping_cents, total_cents, shipping_method, billing_email,
       billing_address, shipping_address, paid_at)
     values ($1, 'square', 2000, 0, 2000, 'standard', $2, $3, $3, $4) returning id`,
    [status, email, JSON.stringify(address), past(daysAgo)],
  );
  for (const id of items)
    await pglite.query(
      `insert into public.order_items (order_id, square_item_id, square_variation_id, name, unit_price_cents, quantity)
       values ($1, $2, $3, $2, 2000, 1)`,
      [rows[0].id, id, `${id}_V`],
    );
  return rows[0].id;
}

const resend = () => mockFetch({ 'api.resend.com': () => ({ id: 'mail' }) });
const sent = (m: ReturnType<typeof mockFetch>) =>
  m.calls
    .filter((c) => c.url.includes('api.resend.com'))
    .map(
      (c) =>
        c.body as { to: string[]; subject: string; html: string; headers?: Record<string, string> },
    );

/** Runs one round with these settings (others as they were), and returns the emails it sent. */
async function round(settings: Record<string, string | undefined>) {
  const before = Object.fromEntries(Object.keys(settings).map((k) => [k, process.env[k]]));
  const mail = resend();
  try {
    for (const [k, v] of Object.entries(settings))
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    const result = await scheduler.run();
    return { result, emails: sent(mail) };
  } finally {
    mail.restore();
    for (const [k, v] of Object.entries(before))
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
  }
}
const ON = { WIN_BACK: 'on', SHOP_MAILING_ADDRESS: 'PO Box 1, Calgary, AB T2P 0A0' };
const to = (emails: { to: string[] }[]) => emails.map((e) => e.to[0]);

describe('win-back email ("new since your last order")', () => {
  it('sends nothing while the switch is off or the shop has no mailing address', async () => {
    await order('lapsed@example.com', 120);
    for (const settings of [
      { WIN_BACK: undefined, SHOP_MAILING_ADDRESS: ON.SHOP_MAILING_ADDRESS },
      { WIN_BACK: 'off', SHOP_MAILING_ADDRESS: ON.SHOP_MAILING_ADDRESS },
      { WIN_BACK: 'on', SHOP_MAILING_ADDRESS: undefined },
    ]) {
      const { result, emails } = await round(settings);
      expect(result.winBack).toBe(0);
      expect(emails).toHaveLength(0);
    }
  });

  it('writes once to a shopper whose last order was 90 days ago: new, in-stock things, their series first', async () => {
    await order('recent@example.com', 30); // too recent
    await order('ancient@example.com', 800); // bought more than two years ago: no relationship left
    await order('busy@example.com', 120);
    await order('busy@example.com', 150, 'preorder_reserved'); // an order still open
    await order('quiet@example.com', 120);
    await pglite.query("insert into public.email_opt_outs (email) values ('quiet@example.com')");
    await order('refunded@example.com', 400);
    await order('refunded@example.com', 100, 'refunded'); // the last order, but refunded: still lapsed since then

    const { result, emails } = await round(ON);
    expect(to(emails).sort()).toEqual(['lapsed@example.com', 'refunded@example.com']);
    expect(result.winBack).toBe(2);

    const email = emails.find((e) => e.to[0] === 'lapsed@example.com')!;
    expect(email.subject).toBe('New at Spin Hobby since your last order');
    // the series they bought from first, then the newest
    const shown = ['Frieren Keychain', 'Paint Brush Set', 'Display Case'].map((n) =>
      email.html.indexOf(n),
    );
    expect(shown.every((i) => i > 0)).toBe(true);
    expect(shown).toEqual([...shown].sort((a, b) => a - b));
    expect(email.html).not.toContain('Sold Out Badge'); // sold out
    expect(email.html).not.toContain('Frieren Acrylic Stand'); // came in before their order
    expect(email.html).toContain('/new-arrivals');
    expect(email.html).toContain('PO Box 1, Calgary, AB T2P 0A0');
    // nothing promised: no discount, no points
    expect(email.html).not.toMatch(/discount|% off|points|coupon/i);
    const { token } = (
      await pglite.query<{ token: string }>(
        "select token from public.win_back_emails where email = 'lapsed@example.com'",
      )
    ).rows[0];
    expect(email.html).toContain(`/win-back/stop?token=${token}`);
    expect(email.headers?.['List-Unsubscribe']).toContain(`/win-back/stop?token=${token}`);
    expect(email.headers?.['List-Unsubscribe-Post']).toBe('List-Unsubscribe=One-Click');

    // never twice
    expect((await round(ON)).emails).toHaveLength(0);
  });

  it('waits a year after the last one', async () => {
    await order('lastyear@example.com', 500);
    await order('thisyear@example.com', 300);
    await pglite.query(
      `insert into public.win_back_emails (email, sent_at) values ('lastyear@example.com', $1), ('thisyear@example.com', $2)`,
      [past(400), past(200)],
    );
    expect(to((await round(ON)).emails)).toEqual(['lastyear@example.com']);
  });

  it('its stop link asks first, stops in one click, and stops them for good', async () => {
    const { token } = (
      await pglite.query<{ token: string }>(
        "select token from public.win_back_emails where email = 'lapsed@example.com'",
      )
    ).rows[0];
    const ask = await http.get(`/win-back/stop?token=${token}`).expect(200);
    expect(ask.text).toContain('confirm=1');
    expect(
      (await pglite.query("select 1 from public.email_opt_outs where email = 'lapsed@example.com'"))
        .rows,
    ).toHaveLength(0); // opening the link alone stops nothing
    await http.post(`/win-back/stop?token=${token}`).expect(200, { success: true });
    await http.get('/win-back/stop?token=nope').expect(400);
    // a year later, still nothing
    await pglite.query(
      "update public.win_back_emails set sent_at = $1 where email = 'lapsed@example.com'",
      [past(400)],
    );
    expect(to((await round(ON)).emails)).not.toContain('lapsed@example.com');
  });

  it('sends nothing when nothing new is in stock', async () => {
    await order('nothingnew@example.com', 120);
    await pglite.query(
      "update public.inventory_snapshots set quantity = 0 where square_variation_id in ('WBNEW1_V', 'WBNEW2_V', 'WBFRN_V')",
    );
    expect(to((await round(ON)).emails)).not.toContain('nothingnew@example.com');
    expect(
      (
        await pglite.query(
          "select 1 from public.win_back_emails where email = 'nothingnew@example.com'",
        )
      ).rows,
    ).toHaveLength(0);
  });
});
