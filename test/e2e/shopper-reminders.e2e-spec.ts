import { afterAll, describe, expect, it } from 'vitest';
import { RemindersScheduler } from '../../src/modules/reminders/reminders.scheduler.js';
import { mockFetch, seedProduct } from '../support/harness.js';
import { address, startShop } from '../support/shop.js';

const shop = await startShop();
afterAll(shop.close);
const { http, pglite, app } = shop;
const scheduler = app.get(RemindersScheduler);

await seedProduct(pglite, {
  id: 'NIP1',
  name: 'Hobby Nipper',
  category: 'Tools',
  priceCents: 2500,
  stock: 30,
});
await seedProduct(pglite, {
  id: 'STD1',
  name: 'Display Stand',
  category: 'Goods',
  priceCents: 1200,
  stock: 30,
});
await seedProduct(pglite, {
  id: 'BIG1',
  name: 'Big Diorama',
  category: 'Goods',
  priceCents: 9900,
  stock: 5,
});

/** A paid order straight in the database: the items' ids, paid `hoursAgo` hours ago. */
async function paidOrder(itemIds: string[], email = 'buyer@example.com', hoursAgo = 24) {
  const paid = new Date(Date.now() - hoursAgo * 3_600_000).toISOString();
  const { rows } = await pglite.query<{ id: number }>(
    `insert into public.orders (status, provider, subtotal_cents, shipping_cents, total_cents, shipping_method, billing_email,
       billing_address, shipping_address, paid_at)
     values ('paid', 'square', 1000, 0, 1000, 'standard', $1, $2, $2, $3) returning id`,
    [email, JSON.stringify(address), paid],
  );
  for (const id of itemIds)
    await pglite.query(
      `insert into public.order_items (order_id, square_item_id, square_variation_id, name, unit_price_cents, quantity)
       values ($1, $2, $3, $2, 1000, 1)`,
      [rows[0].id, id, `${id}_V`],
    );
}

const ids = (body: { items: { id: string }[] }) => body.items.map((i) => i.id);
const resend = () => mockFetch({ 'api.resend.com': () => ({ id: 'mail' }) });
const sent = (m: ReturnType<typeof mockFetch>) =>
  m.calls
    .filter((c) => c.url.includes('api.resend.com'))
    .map((c) => c.body as { to: string[]; subject: string; html: string });

describe('frequently bought together and add-ons', () => {
  it('come from paid orders only, most often bought first, never sold out', async () => {
    expect(ids((await http.get('/products/PRZ1/bought-together').expect(200)).body)).toEqual([]);
    await paidOrder(['PRZ1', 'NIP1', 'STD1']);
    await paidOrder(['PRZ1', 'NIP1']);
    await paidOrder(['PRZ1', 'BDG1']); // the badge set is sold out
    await pglite.query(
      `insert into public.orders (status, provider, subtotal_cents, shipping_cents, total_cents, shipping_method, billing_email,
         billing_address, shipping_address) values ('pending', 'square', 1, 0, 1, 'standard', 'x@example.com', '{}', '{}')`,
    );
    expect(ids((await http.get('/products/PRZ1/bought-together').expect(200)).body)).toEqual([
      'NIP1',
      'STD1',
    ]);
  });

  it('suggests cheap add-ons for a cart: bought with it first, then best sellers, not what is in the cart', async () => {
    const body = (await http.get('/products/add-ons?ids=PRZ1,STD1').expect(200)).body;
    expect(ids(body)[0]).toBe('NIP1');
    expect(ids(body)).not.toContain('PRZ1');
    expect(ids(body)).not.toContain('STD1');
    expect(ids(body)).not.toContain('BIG1'); // over $30
    expect(ids(body)).not.toContain('BDG1'); // sold out
    expect(body.items.length).toBeLessThanOrEqual(3);
    // an empty cart still gets the cheap best sellers
    expect((await http.get('/products/add-ons').expect(200)).body.items.length).toBeGreaterThan(0);
  });
});

describe('cart reminders (opt-in at checkout)', () => {
  const save = (email: string, lines: unknown[]) =>
    http.post('/checkout/cart-reminder').send({ email, lines });
  const age = (email: string, hours: number) =>
    pglite.query(
      `update public.cart_reminders set updated_at = now() - make_interval(hours => $2) where email = $1`,
      [email, hours],
    );

  it('sends one reminder after a few hours, with a link that opens the same cart', async () => {
    await save('Late@Example.com', [
      { variationId: 'NIP1_V', quantity: 2 },
      { variationId: 'BDG1_V', quantity: 1 }, // sold out: left out of the email and the cart
    ]).expect(200);
    const mail = resend();
    try {
      expect((await scheduler.run()).carts).toBe(0); // not yet: it was just saved
      await age('late@example.com', 4);
      expect((await scheduler.run()).carts).toBe(1);
      expect((await scheduler.run()).carts).toBe(0); // only once
    } finally {
      mail.restore();
    }
    const [email] = sent(mail);
    expect(email.to).toEqual(['late@example.com']);
    expect(email.html).toContain('Hobby Nipper');
    expect(email.html).not.toContain('Can Badge Set');
    const token = /restore=([0-9a-f-]{36})/.exec(email.html)![1];
    expect(email.html).toContain(`/reminders/stop?token=${token}`);

    const cart = (await http.get(`/checkout/cart-reminder/${token}`).expect(200)).body;
    expect(cart.items).toEqual([
      { product: expect.objectContaining({ id: 'NIP1', variationId: 'NIP1_V' }), quantity: 2 },
    ]);
  });

  it('sends nothing once the same email has paid, or after the box is unticked', async () => {
    await save('paid@example.com', [{ variationId: 'NIP1_V', quantity: 1 }]).expect(200);
    await age('paid@example.com', 4);
    await paidOrder(['NIP1'], 'paid@example.com', 1);
    await save('unticked@example.com', [{ variationId: 'NIP1_V', quantity: 1 }]).expect(200);
    await save('unticked@example.com', []).expect(200);
    const mail = resend();
    try {
      expect((await scheduler.run()).carts).toBe(0);
    } finally {
      mail.restore();
    }
  });

  it('stops for good from the email link, after a confirm button', async () => {
    await save('stop@example.com', [{ variationId: 'NIP1_V', quantity: 1 }]).expect(200);
    const { rows } = await pglite.query<{ token: string }>(
      "select token from public.cart_reminders where email = 'stop@example.com'",
    );
    const token = rows[0].token;
    const ask = await http.get(`/reminders/stop?token=${token}`).expect(200);
    expect(ask.text).toContain('confirm=1');
    expect(
      (await pglite.query("select 1 from public.cart_reminders where email = 'stop@example.com'"))
        .rows,
    ).toHaveLength(1);
    await http.get(`/reminders/stop?token=${token}&confirm=1`).expect(200);
    expect(
      (await pglite.query("select 1 from public.cart_reminders where email = 'stop@example.com'"))
        .rows,
    ).toHaveLength(0);
    expect(
      (await pglite.query("select 1 from public.email_opt_outs where email = 'stop@example.com'"))
        .rows,
    ).toHaveLength(1);
    await http.get(`/checkout/cart-reminder/${token}`).expect(404);
    await http.get('/reminders/stop?token=nope').expect(400);
  });

  it("stops in one click from the mail app's own Unsubscribe button, with nothing to confirm", async () => {
    await save('oneclick@example.com', [{ variationId: 'NIP1_V', quantity: 1 }]).expect(200);
    const { rows } = await pglite.query<{ token: string }>(
      "select token from public.cart_reminders where email = 'oneclick@example.com'",
    );
    await http.post(`/reminders/stop?token=${rows[0].token}`).expect(200, { success: true });
    expect(
      (
        await pglite.query(
          "select 1 from public.email_opt_outs where email = 'oneclick@example.com'",
        )
      ).rows,
    ).toHaveLength(1);
    // a second click is not an error, and a made-up link is refused
    await http.post(`/reminders/stop?token=${rows[0].token}`).expect(200);
    await http.post('/reminders/stop?token=nope').expect(400);
    await http.post('/follows/stop?token=nope').expect(400);
  });

  it('forgets saved carts after 7 days, reminded or not', async () => {
    await save('old@example.com', [{ variationId: 'NIP1_V', quantity: 1 }]).expect(200);
    await age('old@example.com', 8 * 24);
    const mail = resend();
    try {
      expect((await scheduler.run()).carts).toBe(0);
    } finally {
      mail.restore();
    }
    expect(
      (await pglite.query("select 1 from public.cart_reminders where email = 'old@example.com'"))
        .rows,
    ).toHaveLength(0);
  });

  it('checks what it is sent', async () => {
    await save('not-an-email', [{ variationId: 'NIP1_V', quantity: 1 }]).expect(400);
    await save('a@example.com', [{ variationId: 'NIP1_V', quantity: 0 }]).expect(400);
    await save('a@example.com', 'nope' as never).expect(400);
  });
});

describe('following a series or maker for new pre-orders', () => {
  it('only follows what the shop has; the first run records current pre-orders without emailing', async () => {
    await http
      .post('/follows')
      .send({ email: 'fan@example.com', kind: 'series', name: 'Made Up Series' })
      .expect(400);
    const ok = await http
      .post('/follows')
      .send({ email: 'Fan@Example.com', kind: 'series', name: 're:zero' })
      .expect(200);
    expect(ok.body).toMatchObject({ kind: 'series', name: 'Re:Zero' });
    await http
      .post('/follows')
      .send({ email: 'fan@example.com', kind: 'series', name: 'Re:Zero' })
      .expect(200); // again: fine
    const mail = resend();
    try {
      expect((await scheduler.run()).news).toBe(0); // FIG1 was already a pre-order
    } finally {
      mail.restore();
    }
    expect(sent(mail)).toHaveLength(0);
  });

  it('emails each follower once about a new pre-order from what they follow', async () => {
    await seedProduct(pglite, {
      id: 'FIG2',
      name: 'Emilia 1/7 Scale Figure',
      category: 'Scale Figures',
      priceCents: 24900,
      availability: 'preorder',
      orderBy: new Date(Date.now() + 20 * 86_400_000).toISOString(),
      series: 'Re:Zero',
    });
    await pglite.query(
      "update public.product_metadata set manufacturer = 'Good Smile Company' where square_item_id = 'FIG2'",
    );
    await http
      .post('/follows')
      .send({ email: 'maker@example.com', kind: 'maker', name: 'good smile company' })
      .expect(200);
    await http
      .post('/follows')
      .send({ email: 'fan@example.com', kind: 'maker', name: 'Good Smile Company' })
      .expect(200);
    const mail = resend();
    try {
      expect((await scheduler.run()).news).toBe(2);
      expect((await scheduler.run()).news).toBe(0); // once
    } finally {
      mail.restore();
    }
    const emails = sent(mail);
    const fan = emails.find((e) => e.to[0] === 'fan@example.com')!;
    expect(fan.subject).toBe('New pre-order: Emilia 1/7 Scale Figure');
    expect(fan.html.match(/Emilia 1\/7 Scale Figure<\/a>/g)).toHaveLength(1); // one email, one row, though two follows match
    expect(fan.html).toContain('Stop news about Re:Zero');
    expect(fan.html).toContain('Stop news about Good Smile Company');

    const token = /follows\/stop\?token=([0-9a-f-]{36})/.exec(fan.html)![1];
    await http.get(`/follows/stop?token=${token}&confirm=1`).expect(200);
    const left = await pglite.query<{ name: string }>(
      "select name from public.follows where email = 'fan@example.com'",
    );
    expect(left.rows).toHaveLength(1);
  });
});

describe('weekly digest of every new pre-order', () => {
  it('sends what was announced since sign-up, once a week, and nothing in between', async () => {
    const ok = await http
      .post('/follows')
      .send({ email: 'Digest@Example.com', kind: 'all' })
      .expect(200);
    expect(ok.body).toMatchObject({ kind: 'all', name: 'every new pre-order' });
    await seedProduct(pglite, {
      id: 'FIG3',
      name: 'Ram 1/7 Scale Figure',
      category: 'Scale Figures',
      priceCents: 23900,
      availability: 'preorder',
      orderBy: new Date(Date.now() + 30 * 86_400_000).toISOString(),
    });
    const later = (days: number) => new Date(Date.now() + days * 86_400_000);
    const mail = resend();
    try {
      expect((await scheduler.run()).digests).toBe(0); // FIG3 announced now; the digest isn't due for a week
      expect((await scheduler.run(later(8))).digests).toBe(1);
      expect((await scheduler.run(later(9))).digests).toBe(0); // sent this week already
    } finally {
      mail.restore();
    }
    const digest = sent(mail).find((e) => e.to[0] === 'digest@example.com')!;
    expect(digest.subject).toBe('New pre-order at Spin Hobby: Ram 1/7 Scale Figure');
    expect(digest.html).toContain('New pre-order at Spin Hobby:');
    expect(digest.html).not.toContain('Emilia'); // announced before they signed up
    expect(digest.html).toContain('Stop news about every new pre-order');
  });
});

describe('asking for a review after an order shipped', () => {
  /** An order that shipped `daysAgo` days ago, straight in the database. Returns its id and its stop token. */
  async function shippedOrder(email: string, itemIds: string[], daysAgo: number) {
    const when = new Date(Date.now() - daysAgo * 86_400_000).toISOString();
    const { rows } = await pglite.query<{ id: number; review_token: string }>(
      `insert into public.orders (status, provider, subtotal_cents, shipping_cents, total_cents, shipping_method, billing_email,
         billing_address, shipping_address, paid_at, shipped_at)
       values ('shipped', 'square', 1000, 0, 1000, 'standard', $1, $2, $2, $3, $3) returning id, review_token`,
      [email, JSON.stringify(address), when],
    );
    for (const id of itemIds)
      await pglite.query(
        `insert into public.order_items (order_id, square_item_id, square_variation_id, name, unit_price_cents, quantity)
         values ($1, $2, $3, $4, 1000, 1)`,
        [rows[0].id, id, `${id}_V`, id === 'NIP1' ? 'Hobby Nipper' : 'Display Stand'],
      );
    return rows[0];
  }
  const withAddress = async <T>(run: () => Promise<T>) => {
    const before = process.env.SHOP_MAILING_ADDRESS;
    process.env.SHOP_MAILING_ADDRESS = 'PO Box 1, Calgary, AB T2P 0A0';
    try {
      return await run();
    } finally {
      if (before === undefined) delete process.env.SHOP_MAILING_ADDRESS;
      else process.env.SHOP_MAILING_ADDRESS = before;
    }
  };

  it('sends nothing until the shop has a mailing address to put on it', async () => {
    await shippedOrder('noaddress@example.com', ['NIP1'], 12);
    const mail = resend();
    try {
      delete process.env.SHOP_MAILING_ADDRESS;
      expect((await scheduler.run()).reviews).toBe(0);
      expect(sent(mail).filter((m) => m.to[0] === 'noaddress@example.com')).toHaveLength(0);
    } finally {
      mail.restore();
    }
  });

  it('asks once, ten days after it shipped, with the order number, the items and a stop link', async () => {
    const order = await shippedOrder('happy@example.com', ['NIP1', 'STD1'], 12);
    await shippedOrder('justshipped@example.com', ['NIP1'], 3); // too soon
    await shippedOrder('longago@example.com', ['NIP1'], 80); // too late to ask
    const mail = resend();
    try {
      await withAddress(async () => {
        await scheduler.run();
        const all = sent(mail);
        const mine = all.filter((m) => m.to[0] === 'happy@example.com');
        expect(mine).toHaveLength(1);
        expect(mine[0].subject).toBe('How is your Spin Hobby order?');
        expect(mine[0].html).toContain(`order #${order.id}`);
        expect(mine[0].html).toContain('Hobby Nipper');
        expect(mine[0].html).toContain('Display Stand');
        expect(mine[0].html).toContain(
          '/product/nip1/hobby-nipper?utm_source=email&amp;utm_medium=review#reviews',
        );
        expect(mine[0].html).toContain(`/reviews/stop?token=${order.review_token}`);
        expect(mine[0].html).toContain('PO Box 1, Calgary, AB T2P 0A0');
        expect(all.some((m) => m.to[0] === 'justshipped@example.com')).toBe(false);
        expect(all.some((m) => m.to[0] === 'longago@example.com')).toBe(false);
        // never twice
        await scheduler.run();
        expect(sent(mail).filter((m) => m.to[0] === 'happy@example.com')).toHaveLength(1);
      });
    } finally {
      mail.restore();
    }
  });

  it('leaves out what was already reviewed, and anyone who said stop', async () => {
    const reviewed = await shippedOrder('reviewed@example.com', ['NIP1'], 12);
    await pglite.query(
      `insert into public.product_reviews (square_item_id, order_id, author_name, rating, title, body)
       values ('NIP1', $1, 'R', 5, 'Great', 'Cuts cleanly.')`,
      [reviewed.id],
    );
    const stopped = await shippedOrder('quiet@example.com', ['NIP1'], 12);
    // the page asks first; the mail app's own button stops in one click
    const ask = await http.get(`/reviews/stop?token=${stopped.review_token}`).expect(200);
    expect(ask.text).toContain('confirm=1');
    await http.post(`/reviews/stop?token=${stopped.review_token}`).expect(200, { success: true });
    await http.get('/reviews/stop?token=nope').expect(400);
    const mail = resend();
    try {
      await withAddress(async () => {
        await scheduler.run();
        const to = sent(mail).map((m) => m.to[0]);
        expect(to).not.toContain('reviewed@example.com');
        expect(to).not.toContain('quiet@example.com');
      });
    } finally {
      mail.restore();
    }
  });
});
