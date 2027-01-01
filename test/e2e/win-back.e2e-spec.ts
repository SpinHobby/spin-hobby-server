import { afterAll, describe, expect, it, vi } from 'vitest';
import { EmailService } from '../../src/integrations/email/email.service.js';
import { RemindersScheduler } from '../../src/modules/reminders/reminders.scheduler.js';
import { WinBackService } from '../../src/modules/reminders/win-back.service.js';
import { mockFetch, seedProduct, signUp } from '../support/harness.js';
import { address, future, past, startShop } from '../support/shop.js';

const shop = await startShop();
afterAll(shop.close);
const { http, pglite, app } = shop;
const scheduler = app.get(RemindersScheduler);
const winBack = app.get(WinBackService);
const emailService = app.get(EmailService);

/** A product added `daysAgo` days ago (in stock unless `stock` is 0). */
async function product(
  id: string,
  name: string,
  daysAgo: number,
  stock = 1,
  more: { series?: string; availability?: 'preorder' | 'hidden'; priceCents?: number } = {},
) {
  await seedProduct(pglite, {
    id,
    name,
    category: 'Goods',
    priceCents: more.priceCents ?? 2000,
    stock,
    series: more.series,
    availability: more.availability,
    orderBy: more.availability === 'preorder' ? future(30) : undefined,
  });
  await pglite.query(
    'update public.catalog_products set created_at = $2 where square_item_id = $1',
    [id, past(daysAgo)],
  );
}

// the shop's sample products came in long ago, so only the ones below are new
await pglite.query('update public.catalog_products set created_at = $1, square_created_at = null', [
  past(1000),
]);
await product('WBOLD', 'Frieren Acrylic Stand', 300, 0, { series: 'Frieren' }); // what the lapsed shopper bought
await product('WBBEFORE', 'Tote Bag', 200); // in stock, but came in before their order
await product('WBFRN', 'Frieren Keychain', 40, 1, { series: 'Frieren' });
await product('WBNEW1', 'Paint Brush Set', 5);
await product('WBNEW2', 'Display Case', 10);
// new, but never shown: sold out, hidden, no longer listed, a pre-order, no price
await product('WBGONE', 'Sold Out Badge', 3, 0);
await product('WBHIDE', 'Hidden Poster', 3, 5, { availability: 'hidden' });
await product('WBOFF', 'Retired Mug', 3, 5);
await pglite.query(
  "update public.catalog_products set is_active = false where square_item_id = 'WBOFF'",
);
await product('WBPRE', 'Upcoming Plush', 3, 0, { availability: 'preorder' });
await product('WBFREE', 'Free Sticker', 3, 5, { priceCents: 0 });

/** An order placed (and paid, unless it is still `pending`) `daysAgo` days ago, straight in the database. */
async function order(
  email: string,
  daysAgo: number,
  status = 'shipped',
  userId: string | null = null,
  items = ['WBOLD'],
) {
  const { rows } = await pglite.query<{ id: number }>(
    `insert into public.orders (status, provider, subtotal_cents, shipping_cents, total_cents, shipping_method, billing_email,
       billing_address, shipping_address, paid_at, user_id, created_at)
     values ($1, 'square', 2000, 0, 2000, 'standard', $2, $3, $3, $4, $5, $6) returning id`,
    [
      status,
      email,
      JSON.stringify(address),
      status === 'pending' ? null : past(daysAgo),
      userId,
      past(daysAgo),
    ],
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
/** The products an email shows, in order (their ids, from the product links). */
const productsIn = (html: string) => [...html.matchAll(/\/product\/([a-z0-9]+)/g)].map((m) => m[1]);
const rows = async (sql: string, params: unknown[] = []) => (await pglite.query(sql, params)).rows;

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
    for (const status of ['pending', 'paid', 'preorder_reserved', 'fulfilled']) {
      // an order still open, whatever stage it is at
      await order(`open-${status}@example.com`, 120);
      await order(`open-${status}@example.com`, 150, status);
    }
    await order('quiet@example.com', 120);
    await pglite.query("insert into public.email_opt_outs (email) values ('quiet@example.com')");
    await order('onlyrefund@example.com', 120, 'refunded'); // never kept a purchase
    await order('refunded@example.com', 400);
    await order('refunded@example.com', 100, 'refunded'); // the last order, but refunded: still lapsed since then

    const { result, emails } = await round(ON);
    expect(to(emails).sort()).toEqual(['lapsed@example.com', 'refunded@example.com']);
    expect(result.winBack).toBe(2);

    const email = emails.find((e) => e.to[0] === 'lapsed@example.com')!;
    expect(email.subject).toBe('New at Spin Hobby since your last order');
    // exactly these: the series they bought from first, then the newest. Not the tote bag (came in before their order), nothing
    // sold out, hidden, retired, on pre-order or without a price, and none of the shop's older products
    expect(productsIn(email.html)).toEqual(['wbfrn', 'wbnew1', 'wbnew2']);
    expect(email.html).toContain('/new-arrivals');
    expect(email.html).toContain('PO Box 1, Calgary, AB T2P 0A0');
    // nothing promised: no discount, no points
    expect(email.html).not.toMatch(/discount|% off|points|coupon/i);
    const [{ token }] = (await rows(
      "select token from public.win_back_emails where email = 'lapsed@example.com'",
    )) as { token: string }[];
    expect(email.html).toContain(`/win-back/stop?token=${token}`);
    expect(email.headers?.['List-Unsubscribe']).toContain(`/win-back/stop?token=${token}`);
    expect(email.headers?.['List-Unsubscribe-Post']).toBe('List-Unsubscribe=One-Click');

    // never twice
    expect((await round(ON)).emails).toHaveLength(0);
  });

  it("treats a signed-in customer's addresses as one person", async () => {
    const open = await signUp(pglite, 'acct-open@example.com');
    await order('old-open@example.com', 120, 'shipped', open.id);
    await order('new-open@example.com', 150, 'paid', open.id); // open under another address
    const lately = await signUp(pglite, 'acct-lately@example.com');
    await order('old-lately@example.com', 120, 'shipped', lately.id);
    await order('new-lately@example.com', 20, 'shipped', lately.id); // ordered lately under another address
    const two = await signUp(pglite, 'acct-two@example.com');
    await order('one-of-two@example.com', 120, 'shipped', two.id);
    await order('two-of-two@example.com', 130, 'shipped', two.id);

    const got = to((await round(ON)).emails);
    expect(got).not.toContain('old-open@example.com');
    expect(got).not.toContain('old-lately@example.com');
    // one email for the person, not one per address
    expect(got.filter((e) => e.endsWith('-of-two@example.com'))).toEqual([
      'one-of-two@example.com',
    ]);
    expect(to((await round(ON)).emails)).not.toContain('two-of-two@example.com');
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

  it('its stop link asks first, stops in one click, and stops them for good, cart box or not', async () => {
    const [{ token }] = (await rows(
      "select token from public.win_back_emails where email = 'lapsed@example.com'",
    )) as { token: string }[];
    const ask = await http.get(`/win-back/stop?token=${token}`).expect(200);
    expect(ask.text).toContain('confirm=1');
    // opening the link alone stops nothing
    expect(
      await rows("select 1 from public.email_opt_outs where email = 'lapsed@example.com'"),
    ).toHaveLength(0);
    await http.post(`/win-back/stop?token=${token}`).expect(200, { success: true });
    await http.get('/win-back/stop?token=nope').expect(400);

    // later, signed in, they tick "remind me of my cart" at checkout: a yes to cart reminders, not to this email
    const lapsed = await signUp(pglite, 'lapsed@example.com');
    await http
      .post('/checkout/cart-reminder')
      .set('Authorization', lapsed.auth)
      .send({ email: 'lapsed@example.com', lines: [{ variationId: 'WBNEW1_V', quantity: 1 }] })
      .expect(200);
    expect(
      await rows("select 1 from public.email_opt_outs where email = 'lapsed@example.com'"),
    ).toHaveLength(0);
    // a year later, still nothing
    await pglite.query(
      "update public.win_back_emails set sent_at = $1 where email = 'lapsed@example.com'",
      [past(400)],
    );
    expect(to((await round(ON)).emails)).not.toContain('lapsed@example.com');

    // the stop page's own button stops too
    await pglite.query(
      "update public.win_back_emails set sent_at = $1 where email = 'refunded@example.com'",
      [past(400)],
    );
    const [{ token: other }] = (await rows(
      "select token from public.win_back_emails where email = 'refunded@example.com'",
    )) as { token: string }[];
    const done = await http.get(`/win-back/stop?token=${other}&confirm=1`).expect(200);
    expect(done.text).toContain('Emails stopped');
    expect(to((await round(ON)).emails)).not.toContain('refunded@example.com');
  });

  it('never sends twice when two rounds run at once (two servers during a deploy)', async () => {
    await order('race@example.com', 110);
    const mail = resend();
    Object.assign(process.env, ON);
    try {
      await Promise.all([winBack.sendDue(), winBack.sendDue(), winBack.sendDue()]);
    } finally {
      delete process.env.WIN_BACK;
      delete process.env.SHOP_MAILING_ADDRESS;
      mail.restore();
    }
    expect(to(sent(mail)).filter((e) => e === 'race@example.com')).toHaveLength(1);
    expect(
      await rows("select 1 from public.win_back_emails where email = 'race@example.com'"),
    ).toHaveLength(1);
  });

  it("stops for the round when the day's email limit is near, rather than queueing", async () => {
    await order('limit@example.com', 115);
    const { result, emails } = await round({ ...ON, RESEND_DAILY_LIMIT: '1' });
    expect(result.winBack).toBe(0);
    expect(to(emails)).not.toContain('limit@example.com');
    expect(
      await rows("select 1 from public.win_back_emails where email = 'limit@example.com'"),
    ).toHaveLength(0);
    expect(
      await rows("select 1 from public.email_queue where to_email = 'limit@example.com'"),
    ).toHaveLength(0);
    // once there is room again, it goes
    expect(to((await round({ ...ON, RESEND_DAILY_LIMIT: '0' })).emails)).toContain(
      'limit@example.com',
    );
  });

  it('sends at most 20 a round', async () => {
    for (let i = 0; i < 25; i++) await order(`many-${i}@example.com`, 95);
    const first = await round({ ...ON, RESEND_DAILY_LIMIT: '0' });
    expect(first.result.winBack).toBe(20);
    expect(
      to((await round({ ...ON, RESEND_DAILY_LIMIT: '0' })).emails).filter((e) =>
        e.startsWith('many-'),
      ),
    ).toHaveLength(5);
  });

  /** Says stop through the review-request link of a shipped order of this address. */
  const stopReviews = async (email: string) => {
    const [{ review_token }] = (await rows(
      'select review_token from public.orders where billing_email = $1 and review_token is not null limit 1',
      [email],
    )) as { review_token: string }[];
    await http.post(`/reviews/stop?token=${review_token}`).expect(200, { success: true });
  };
  const tickCartBox = (email: string) =>
    http
      .post('/checkout/cart-reminder')
      .send({ email, lines: [{ variationId: 'WBNEW1_V', quantity: 1 }] })
      .expect(200);

  it("a stop through any stop link keeps it off for good, cart box or not, for all of a customer's addresses", async () => {
    // the review-request link
    await order('revstop@example.com', 120);
    await stopReviews('revstop@example.com');
    await tickCartBox('revstop@example.com');
    // the cart-reminder link
    await order('cartstop@example.com', 120);
    await tickCartBox('cartstop@example.com');
    const [{ token }] = (await rows(
      "select token from public.cart_reminders where email = 'cartstop@example.com'",
    )) as { token: string }[];
    await http.post(`/reminders/stop?token=${token}`).expect(200, { success: true });
    await tickCartBox('cartstop@example.com');
    // a stop under one address of a signed-in customer covers the others
    const both = await signUp(pglite, 'acct-stop@example.com');
    await order('first-addr@example.com', 120, 'shipped', both.id);
    await order('second-addr@example.com', 130, 'shipped', both.id);
    await stopReviews('second-addr@example.com');
    await tickCartBox('second-addr@example.com');

    // ticked by a guest, the cart box does not undo a stop either
    expect(
      await rows(
        "select 1 from public.email_opt_outs where email in ('revstop@example.com', 'cartstop@example.com', 'second-addr@example.com')",
      ),
    ).toHaveLength(3);
    const got = to((await round({ ...ON, RESEND_DAILY_LIMIT: '0' })).emails);
    for (const email of ['revstop', 'cartstop', 'first-addr', 'second-addr'])
      expect(got).not.toContain(`${email}@example.com`);
  });

  it('never ends up in the queue: no room or "wait" from the mail provider leaves it for a later round', async () => {
    await order('noroom@example.com', 100);
    const due = () =>
      rows("select 1 from public.win_back_emails where email = 'noroom@example.com'");
    const queued = () =>
      rows("select 1 from public.email_queue where to_email = 'noroom@example.com'");
    // the last slot goes to another email between the check and the send
    const spy = vi.spyOn(emailService, 'willQueue').mockResolvedValue(false);
    try {
      const { emails } = await round({ ...ON, RESEND_DAILY_LIMIT: '1' });
      expect(to(emails)).not.toContain('noroom@example.com');
    } finally {
      spy.mockRestore();
    }
    expect(await due()).toHaveLength(0);
    expect(await queued()).toHaveLength(0);
    // the mail provider says wait (429)
    const busy = mockFetch({
      'api.resend.com': () => new Response('{}', { status: 429 }),
    });
    Object.assign(process.env, ON, { RESEND_DAILY_LIMIT: '0' });
    try {
      expect(await winBack.sendDue()).toBe(0);
    } finally {
      delete process.env.WIN_BACK;
      delete process.env.SHOP_MAILING_ADDRESS;
      delete process.env.RESEND_DAILY_LIMIT;
      busy.restore();
    }
    expect(busy.calls.some((c) => c.url.includes('api.resend.com'))).toBe(true);
    expect(await due()).toHaveLength(0);
    expect(await queued()).toHaveLength(0);
    // and once there is room, it goes
    expect(to((await round({ ...ON, RESEND_DAILY_LIMIT: '0' })).emails)).toContain(
      'noroom@example.com',
    );
  });

  it('a send that fails outright is kept as sent (no retry for a year) and logged', async () => {
    await order('refused@example.com', 105);
    const refused = mockFetch({
      'api.resend.com': () => new Response('{}', { status: 422 }),
    });
    const warn = vi.spyOn(
      (winBack as unknown as { logger: { warn: (m: string) => void } }).logger,
      'warn',
    );
    const warnings: string[] = [];
    Object.assign(process.env, ON, { RESEND_DAILY_LIMIT: '0' });
    try {
      expect(await winBack.sendDue()).toBe(0);
    } finally {
      delete process.env.WIN_BACK;
      delete process.env.SHOP_MAILING_ADDRESS;
      delete process.env.RESEND_DAILY_LIMIT;
      refused.restore();
      warnings.push(...warn.mock.calls.map((c) => String(c[0])));
      warn.mockRestore();
    }
    expect(warnings.some((w) => w.includes('the mail provider refused it'))).toBe(true);
    expect(warnings.join(' ')).not.toContain('refused@example.com');
    expect(
      await rows("select 1 from public.win_back_emails where email = 'refused@example.com'"),
    ).toHaveLength(1);
    expect(to((await round({ ...ON, RESEND_DAILY_LIMIT: '0' })).emails)).not.toContain(
      'refused@example.com',
    );
  });

  it('sends nothing when nothing new is in stock', async () => {
    await order('nothingnew@example.com', 120);
    await pglite.query(
      "update public.inventory_snapshots set quantity = 0 where square_variation_id in ('WBNEW1_V', 'WBNEW2_V', 'WBFRN_V')",
    );
    expect(to((await round(ON)).emails)).not.toContain('nothingnew@example.com');
    expect(
      await rows("select 1 from public.win_back_emails where email = 'nothingnew@example.com'"),
    ).toHaveLength(0);
  });
});
