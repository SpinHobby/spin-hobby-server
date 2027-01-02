import { afterAll, afterEach, beforeEach, describe, expect, it } from 'vitest';
import { EmailService } from '../../src/integrations/email/email.service.js';
import { RemindersScheduler } from '../../src/modules/reminders/reminders.scheduler.js';
import { mockFetch, seedProduct, signUp } from '../support/harness.js';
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

  const line = [{ variationId: 'NIP1_V', quantity: 1 }];
  const later = (days: number) => new Date(Date.now() + days * 86_400_000);
  const one = async <T extends object>(sql: string) => (await pglite.query<T>(sql)).rows[0];
  const stopped = async (email: string) =>
    (await pglite.query('select 1 from public.email_opt_outs where email = $1', [email])).rows
      .length === 1;

  it('sends one address at most one reminder a week, however often the cart is saved', async () => {
    const mail = resend();
    try {
      await save('weekly@example.com', line).expect(200);
      await age('weekly@example.com', 4);
      expect((await scheduler.run()).carts).toBe(1);
      await save('weekly@example.com', line).expect(200);
      await age('weekly@example.com', 4);
      expect((await scheduler.run()).carts).toBe(0);
      await pglite.query(
        "update public.cart_reminder_links set sent_at = now() - interval '8 days' where email = 'weekly@example.com'",
      );
      expect((await scheduler.run()).carts).toBe(1);
    } finally {
      mail.restore();
    }
  });

  it("keeps a stop until the address's own confirmed account ticks the box again", async () => {
    await pglite.query("insert into public.email_opt_outs (email) values ('kept@example.com')");
    const saved = async () =>
      (await pglite.query("select 1 from public.cart_reminders where email = 'kept@example.com'"))
        .rows.length;
    const own = await signUp(pglite, 'kept@example.com', undefined, { fresh: true });
    const other = await signUp(pglite, 'someone-else@example.com');
    for (const auth of [undefined, other.auth, own.auth]) {
      const ask = save('kept@example.com', line);
      if (auth) ask.set('Authorization', auth);
      expect((await ask.expect(200)).body).toEqual({ success: true, saved: true });
      expect(await stopped('kept@example.com')).toBe(true);
      expect(await saved()).toBe(0);
    }
    await pglite.query('update public.profiles set email_verified_at = now() where id = $1', [
      own.id,
    ]);
    await save('Kept@example.com', line).set('Authorization', own.auth).expect(200);
    expect(await stopped('kept@example.com')).toBe(false);
    expect(await saved()).toBe(1);
    await save('kept@example.com', []).expect(200);
  });

  describe('the stop link once the cart is gone', () => {
    /** Saves a cart, sends its reminder and returns the token in it. */
    const remind = async (email: string) => {
      await save(email, line).expect(200);
      await age(email, 4);
      const mail = resend();
      try {
        expect((await scheduler.run()).carts).toBe(1);
      } finally {
        mail.restore();
      }
      return /reminders\/stop\?token=([0-9a-f-]{36})/.exec(sent(mail)[0].html)![1];
    };
    const marketingStop = async (email: string) =>
      (await pglite.query('select 1 from public.marketing_stops where email = $1', [email])).rows
        .length === 1;
    const quietRound = async () => {
      const mail = resend();
      try {
        await scheduler.run();
      } finally {
        mail.restore();
      }
    };
    /** Eight days on: the next round forgets the cart. */
    const forget = async (email: string) => {
      await age(email, 8 * 24);
      await quietRound();
      expect(
        await one(`select 1 from public.cart_reminders where email = '${email}'`),
      ).toBeUndefined();
    };

    it('still records the stop, from the page and again on a second click', async () => {
      const token = await remind('day8@example.com');
      await forget('day8@example.com');
      await http.get(`/checkout/cart-reminder/${token}`).expect(404);
      for (let i = 0; i < 2; i++) {
        const done = await http.get(`/reminders/stop?token=${token}&confirm=1`).expect(200);
        expect(done.text).toContain('Done.');
      }
      expect(await stopped('day8@example.com')).toBe(true);
      expect(await marketingStop('day8@example.com')).toBe(true);
    });

    it("still records the stop from the mail app's own button", async () => {
      const token = await remind('day8click@example.com');
      await forget('day8click@example.com');
      await http.post(`/reminders/stop?token=${token}`).expect(200, { success: true });
      expect(await stopped('day8click@example.com')).toBe(true);
      expect(await marketingStop('day8click@example.com')).toBe(true);
    });

    it('still records the stop after the box was unticked', async () => {
      const token = await remind('untick@example.com');
      await save('untick@example.com', []).expect(200);
      await http.get(`/reminders/stop?token=${token}&confirm=1`).expect(200);
      expect(await stopped('untick@example.com')).toBe(true);
    });

    it('says so when it does not know the link, and records nothing', async () => {
      const before = (await pglite.query('select 1 from public.email_opt_outs')).rows.length;
      const res = await http
        .get('/reminders/stop?token=00000000-0000-4000-8000-000000000000&confirm=1')
        .expect(404);
      expect(res.text).toContain('Link not recognised');
      expect(res.text).not.toContain('Done');
      expect((await pglite.query('select 1 from public.email_opt_outs')).rows).toHaveLength(before);
    });

    it('forgets the address 90 days after the reminder', async () => {
      await pglite.query(
        `insert into public.cart_reminder_links (token, email, sent_at) values
           (gen_random_uuid(), 'd89@example.com', now() - interval '89 days'),
           (gen_random_uuid(), 'd91@example.com', now() - interval '91 days')`,
      );
      await quietRound();
      const { rows } = await pglite.query<{ email: string }>(
        "select email from public.cart_reminder_links where email in ('d89@example.com', 'd91@example.com')",
      );
      expect(rows).toEqual([{ email: 'd89@example.com' }]);
    });
  });

  it('sends at most 30 reminders a day from the whole shop', async () => {
    await pglite.query('delete from public.cart_reminder_links');
    await pglite.query(
      `insert into public.cart_reminder_links (token, email)
       select gen_random_uuid(), 'past' || n || '@example.com' from generate_series(1, 29) n`,
    );
    for (const email of ['cap1@example.com', 'cap2@example.com']) {
      await save(email, line).expect(200);
      await age(email, 4);
    }
    const mail = resend();
    try {
      expect((await scheduler.run()).carts).toBe(1);
      expect((await scheduler.run()).carts).toBe(0);
      expect((await scheduler.run(later(1.1))).carts).toBe(1);
    } finally {
      mail.restore();
      await pglite.query('delete from public.cart_reminder_links');
    }
  });

  describe('near the email limit', () => {
    const limit = async (usedToday: number) => {
      process.env.RESEND_DAILY_LIMIT = '10';
      await pglite.query(
        `insert into public.email_usage (day, sent) values ((now() at time zone 'utc')::date, $1)
         on conflict (day) do update set sent = excluded.sent`,
        [usedToday],
      );
    };
    const reminder = (email: string) =>
      one<{ reminded_at: string | null }>(
        `select reminded_at from public.cart_reminders where email = '${email}'`,
      );
    const queued = async () => (await pglite.query('select 1 from public.email_queue')).rows.length;
    afterEach(async () => {
      process.env.RESEND_DAILY_LIMIT = '0';
      await pglite.query('delete from public.email_usage');
    });

    it('waits without queueing, and checks the cart again before a later round sends it', async () => {
      for (const email of ['wait@example.com', 'waitpaid@example.com', 'waitstop@example.com']) {
        await save(email, line).expect(200);
        await age(email, 4);
      }
      await limit(8); // news stops at 80%
      const mail = resend();
      try {
        expect((await scheduler.run()).carts).toBe(0);
        expect(sent(mail)).toHaveLength(0);
        expect(await queued()).toBe(0);
        expect((await reminder('wait@example.com')).reminded_at).toBeNull();
        await paidOrder(['NIP1'], 'waitpaid@example.com', 1);
        const { token } = await one<{ token: string }>(
          "select token from public.cart_reminders where email = 'waitstop@example.com'",
        );
        await http.post(`/reminders/stop?token=${token}`).expect(200);
        await limit(0);
        expect((await scheduler.run()).carts).toBe(1);
        expect(sent(mail).map((m) => m.to[0])).toEqual(['wait@example.com']);
      } finally {
        mail.restore();
      }
    });

    it('tries again after "wait" (429) from the mail provider, and never after a failure', async () => {
      const email = 'busy@example.com';
      await save(email, line).expect(200);
      await age(email, 4);
      let answer: () => unknown = () => new Response('{}', { status: 429 });
      const mail = mockFetch({ 'api.resend.com': () => answer() });
      try {
        expect((await scheduler.run()).carts).toBe(0);
        expect((await reminder(email)).reminded_at).toBeNull();
        expect(
          await one(`select 1 from public.cart_reminder_links where email = '${email}'`),
        ).toBeUndefined();
        answer = () => {
          throw new Error('socket hang up');
        };
        expect((await scheduler.run()).carts).toBe(0);
        expect((await reminder(email)).reminded_at).not.toBeNull();
        answer = () => ({ id: 'mail' });
        expect((await scheduler.run()).carts).toBe(0);
        expect(sent(mail)).toHaveLength(2);
        expect(await queued()).toBe(0);
      } finally {
        mail.restore();
      }
    });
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

  describe('near the email limit', () => {
    const due = async (...emails: string[]) => {
      await pglite.query("delete from public.follows where kind = 'all'");
      for (const [i, email] of emails.entries())
        await pglite.query(
          `insert into public.follows (email, kind, name, created_at)
           values ($1, 'all', 'every new pre-order', now() - make_interval(days => $2))`,
          [email, 20 - i], // the first one has waited longest
        );
    };
    const usedToday = (n: number) =>
      pglite.query(
        `insert into public.email_usage (day, sent) values ((now() at time zone 'utc')::date, $1)
         on conflict (day) do update set sent = excluded.sent`,
        [n],
      );
    const lastSent = async () =>
      (
        await pglite.query<{ email: string; done: boolean }>(
          "select email, last_sent_at is not null as done from public.follows where kind = 'all' order by created_at",
        )
      ).rows.map((f) => f.done);
    const digests = (m: ReturnType<typeof mockFetch>) => sent(m).map((e) => e.to[0]);
    const queued = async () => (await pglite.query('select 1 from public.email_queue')).rows.length;

    beforeEach(() => {
      process.env.RESEND_DAILY_LIMIT = '10';
    });
    afterEach(async () => {
      process.env.RESEND_DAILY_LIMIT = '0';
      await pglite.query('delete from public.email_usage');
    });

    it('leaves the last places to order emails and goes out once there is room, longest waiting first', async () => {
      await due('first@example.com', 'second@example.com');
      await usedToday(8); // news stops at 80%
      const mail = resend();
      try {
        expect((await scheduler.run()).digests).toBe(0);
        expect(sent(mail)).toHaveLength(0);
        expect(await queued()).toBe(0);
        expect(await lastSent()).toEqual([false, false]);
        expect(
          await app.get(EmailService).deliver('buyer@example.com', 'Order', '<p>x</p>', 'order'),
        ).toBe('sent');

        await usedToday(7); // room for one
        mail.calls.length = 0;
        expect((await scheduler.run()).digests).toBe(1);
        expect(digests(mail)).toEqual(['first@example.com']);
        expect(await lastSent()).toEqual([true, false]);

        await usedToday(0);
        expect((await scheduler.run()).digests).toBe(1);
        expect(digests(mail)).toEqual(['first@example.com', 'second@example.com']);
        expect(await queued()).toBe(0);
      } finally {
        mail.restore();
      }
    });

    it('keeps the week and stops the round when Resend is down (5xx), then sends each digest once', async () => {
      await due('first@example.com', 'second@example.com', 'third@example.com');
      const keys: string[] = [];
      let down = true;
      const mail = mockFetch({
        'api.resend.com': (init) => {
          keys.push((init?.headers as Record<string, string>)['Idempotency-Key']);
          return down ? new Response('down', { status: 503 }) : { id: 'mail' };
        },
      });
      try {
        expect((await scheduler.run()).digests).toBe(0);
        expect(digests(mail)).toEqual(['first@example.com', 'second@example.com']); // two in a row: not one email's fault
        expect(await lastSent()).toEqual([false, false, false]);
        expect(await queued()).toBe(0);
        down = false;
        expect((await scheduler.run()).digests).toBe(3);
        expect((await scheduler.run()).digests).toBe(0);
        // those that met the outage go after the others
        expect(digests(mail).slice(2)).toEqual([
          'third@example.com',
          'first@example.com',
          'second@example.com',
        ]);
        // the second try is the same email to Resend, in case the first was taken after all
        expect(keys[0]).toBeTruthy();
        expect(keys.slice(3)).toEqual(keys.slice(0, 2));
        expect(new Set(keys).size).toBe(3);
      } finally {
        mail.restore();
      }
    });

    it('goes on past one follower whose email alone is answered with a 5xx, and tries them again later', async () => {
      await due('stuck@example.com', 'next@example.com', 'last@example.com');
      const mail = mockFetch({
        'api.resend.com': (init) =>
          String(init?.body).includes('stuck@')
            ? new Response('{}', { status: 500 })
            : { id: 'mail' },
      });
      try {
        expect((await scheduler.run()).digests).toBe(2);
        expect(await lastSent()).toEqual([false, true, true]);
        expect((await scheduler.run()).digests).toBe(0);
        expect(digests(mail).at(-1)).toBe('stuck@example.com');
      } finally {
        mail.restore();
      }
    });

    it('reaches everyone behind two followers whose emails are always answered with a 5xx', async () => {
      await due('stuck1@example.com', 'stuck2@example.com', 'next@example.com', 'last@example.com');
      const mail = mockFetch({
        'api.resend.com': (init) =>
          String(init?.body).includes('stuck')
            ? new Response('{}', { status: 500 })
            : { id: 'mail' },
      });
      try {
        expect((await scheduler.run()).digests).toBe(0); // it looks like an outage
        expect((await scheduler.run()).digests).toBe(2);
        expect(await lastSent()).toEqual([false, false, true, true]);
      } finally {
        mail.restore();
      }
    });

    it('goes on to the next follower when Resend refuses one address', async () => {
      await due('refused@example.com', 'next@example.com');
      const mail = mockFetch({
        'api.resend.com': (init) =>
          String(init?.body).includes('refused@')
            ? new Response('{}', { status: 422 })
            : { id: 'mail' },
      });
      try {
        expect((await scheduler.run()).digests).toBe(1);
        expect(await lastSent()).toEqual([true, true]);
      } finally {
        mail.restore();
      }
    });

    it('keeps the week when Resend says wait (429), and never repeats one whose answer was lost', async () => {
      await due('answer@example.com');
      let answer: () => unknown = () => new Response('{}', { status: 429 });
      const mail = mockFetch({ 'api.resend.com': () => answer() });
      try {
        expect((await scheduler.run()).digests).toBe(0);
        expect(await lastSent()).toEqual([false]);
        answer = () => {
          throw new Error('The operation was aborted due to timeout');
        };
        expect((await scheduler.run()).digests).toBe(0);
        expect(await lastSent()).toEqual([true]);
        answer = () => ({ id: 'mail' });
        expect((await scheduler.run()).digests).toBe(0);
        expect(sent(mail)).toHaveLength(2);
        expect(await queued()).toBe(0);
      } finally {
        mail.restore();
      }
    });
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

  it('near the email limit it waits without queueing, and checks again before it asks', async () => {
    const order = await shippedOrder('limited@example.com', ['NIP1'], 12);
    const gone = await shippedOrder('limitedstop@example.com', ['NIP1'], 12);
    const asked = async () =>
      (
        await pglite.query<{ at: string | null }>(
          'select review_request_at as at from public.orders where id = $1',
          [order.id],
        )
      ).rows[0].at;
    let answer: () => unknown = () => ({ id: 'mail' });
    const mail = mockFetch({ 'api.resend.com': () => answer() });
    const mine = () => sent(mail).filter((m) => m.to[0].startsWith('limited'));
    try {
      await withAddress(async () => {
        process.env.RESEND_DAILY_LIMIT = '10';
        await pglite.query(
          `insert into public.email_usage (day, sent) values ((now() at time zone 'utc')::date, 8)
           on conflict (day) do update set sent = excluded.sent`,
        );
        expect((await scheduler.run()).reviews).toBe(0);
        expect(mine()).toHaveLength(0);
        expect(await asked()).toBeNull();

        process.env.RESEND_DAILY_LIMIT = '0';
        answer = () => new Response('{}', { status: 429 });
        expect((await scheduler.run()).reviews).toBe(0);
        expect(await asked()).toBeNull();
        expect((await pglite.query('select 1 from public.email_queue')).rows).toHaveLength(0);

        await http.post(`/reviews/stop?token=${gone.review_token}`).expect(200);
        mail.calls.length = 0;
        answer = () => {
          throw new Error('socket hang up');
        };
        expect((await scheduler.run()).reviews).toBe(0);
        expect(await asked()).not.toBeNull(); // it may have left: not asked again
        await scheduler.run();
        expect(mine().map((m) => m.to[0])).toEqual(['limited@example.com']);
      });
    } finally {
      process.env.RESEND_DAILY_LIMIT = '0';
      await pglite.query('delete from public.email_usage');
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
