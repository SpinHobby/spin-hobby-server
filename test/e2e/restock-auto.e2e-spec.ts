import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { RemindersScheduler } from '../../src/modules/reminders/reminders.scheduler.js';
import { RestockNewsService } from '../../src/modules/reminders/restock-news.service.js';
import { mockFetch, seedProduct } from '../support/harness.js';
import { address, past, startShop } from '../support/shop.js';

const shop = await startShop();
afterAll(shop.close);
const { http, pglite, app, staff } = shop;
const scheduler = app.get(RemindersScheduler);
const restocks = app.get(RestockNewsService);

const photo = 'https://img/restock.jpg';
await seedProduct(pglite, {
  id: 'BACK1',
  name: 'Frieren Figure',
  category: 'Goods',
  priceCents: 4200,
  stock: 0,
  image: photo,
});
await seedProduct(pglite, {
  id: 'BACK2',
  name: 'Tote Bag',
  category: 'Goods',
  priceCents: 2000,
  stock: 0,
  image: photo,
});

const stock = (id: string, quantity: number | null) =>
  pglite.query(
    'update public.inventory_snapshots set quantity = $2 where square_variation_id = $1',
    [`${id}_V`, quantity],
  );
const ask = (email: string, id = 'BACK1') =>
  http.post('/alerts').send({ email, variationId: `${id}_V` });
/** `email`'s alert for a product, asked `daysAgo` days ago. */
const asked = async (email: string, id = 'BACK1', daysAgo = 1) => {
  await pglite.query(
    'insert into public.stock_alerts (email, square_variation_id, created_at) values ($1, $2, $3)',
    [email, `${id}_V`, past(daysAgo)],
  );
};
const waiting = async () =>
  (
    await pglite.query<{ email: string }>(
      'select email from public.stock_alerts where notified_at is null order by email',
    )
  ).rows.map((r) => r.email);
const press = (id = 'BACK1') =>
  http.post(`/admin/products/${id}/notify-restock`).set('Authorization', staff.auth);

/** Runs `work` with a stand-in for Resend (accepting everything unless `answer` says otherwise) and returns the emails it was given. */
async function mailsOf(
  work: () => Promise<unknown>,
  answer: (to: string) => unknown = () => ({ id: 'mail' }),
) {
  const mails: { to: string; subject: string; html: string; key?: string }[] = [];
  const resend = mockFetch({
    'api.resend.com': (init) => {
      const body = JSON.parse(init!.body as string);
      const key = (init!.headers as Record<string, string>)['Idempotency-Key'];
      mails.push({ to: body.to[0], subject: body.subject, html: body.html, key });
      return answer(mails[mails.length - 1].to);
    },
  });
  try {
    await work();
  } finally {
    resend.restore();
  }
  return mails;
}
const round = async (now?: Date, answer?: (to: string) => unknown) =>
  (await mailsOf(() => scheduler.run(now), answer)).map((m) => m.to);
const inMinutes = (minutes: number) => new Date(Date.now() + minutes * 60_000);

beforeEach(async () => {
  process.env.RESTOCK_EMAILS = 'on';
  process.env.RESEND_DAILY_LIMIT = '0';
  process.env.RESEND_MONTHLY_LIMIT = '0';
  await pglite.exec(
    'delete from public.stock_alerts; delete from public.marketing_stops; delete from public.email_queue; delete from public.email_usage;',
  );
  await stock('BACK1', 0);
  await stock('BACK2', 0);
});
afterAll(() => {
  delete process.env.RESTOCK_EMAILS;
  delete process.env.RESEND_DAILY_LIMIT;
  delete process.env.RESEND_MONTHLY_LIMIT;
});

describe('restock emails that go out by themselves', () => {
  it('are off unless RESTOCK_EMAILS is on, and the staff button works either way', async () => {
    await asked('a@gmail.com');
    await stock('BACK1', 3);
    for (const value of [undefined, '', 'off']) {
      if (value === undefined) delete process.env.RESTOCK_EMAILS;
      else process.env.RESTOCK_EMAILS = value;
      expect(await round()).toEqual([]);
    }
    const mails = await mailsOf(async () => {
      expect((await press().expect(200)).body.sent).toBe(1);
      expect((await press().expect(200)).body.sent).toBe(0);
    });
    expect(mails.map((m) => m.to)).toEqual(['a@gmail.com']);
  });

  it('send the staff email once, when the item is back', async () => {
    await ask('a@gmail.com').expect(200);
    expect(await round()).toEqual([]);
    await stock('BACK1', 3);
    const mails = await mailsOf(() => scheduler.run());
    expect(mails).toEqual([
      expect.objectContaining({
        to: 'a@gmail.com',
        subject: 'Frieren Figure is back at Spin Hobby',
        html: expect.stringContaining('/product/back1/frieren-figure'),
      }),
    ]);
    expect(await waiting()).toEqual([]);
    expect(await round(inMinutes(120))).toEqual([]);
  });

  it('never go out for a product a shopper cannot buy', async () => {
    await asked('a@gmail.com');
    await stock('BACK1', 3);
    const meta = (set: string) =>
      pglite.query(`update public.product_metadata set ${set} where square_item_id = 'BACK1'`);
    const product = (set: string) =>
      pglite.query(`update public.catalog_products set ${set} where square_item_id = 'BACK1'`);
    const price = (cents: number) =>
      pglite.query(
        "update public.catalog_variations set price_cents = $1 where square_item_id = 'BACK1'",
        [cents],
      );
    const cases: [() => Promise<unknown>, () => Promise<unknown>][] = [
      [() => meta("availability = 'hidden'"), () => meta("availability = 'auto'")],
      [
        () => meta(`availability = 'preorder', order_by_date = '${past(3)}'`), // closed
        () => meta("availability = 'auto', order_by_date = null"),
      ],
      [() => product('is_visible = false'), () => product('is_visible = true')],
      [() => product('is_active = false'), () => product('is_active = true')],
      [() => price(0), () => price(4200)],
      [() => stock('BACK1', null), () => stock('BACK1', 3)], // not counted: nobody knows it came back
    ];
    for (const [spoil, mend] of cases) {
      await spoil();
      expect(await round()).toEqual([]);
      await mend();
    }
    expect(await round()).toEqual(['a@gmail.com']);
  });

  it('wait while open checkouts hold every unit', async () => {
    await asked('a@gmail.com');
    await stock('BACK1', 1);
    const { rows } = await pglite.query<{ id: number }>(
      `insert into public.orders (status, provider, subtotal_cents, shipping_cents, total_cents, shipping_method, billing_email, billing_address, shipping_address)
       values ('pending', 'square', 4200, 0, 4200, 'standard', 'buyer@gmail.com', $1, $1) returning id`,
      [JSON.stringify(address)],
    );
    await pglite.query(
      `insert into public.order_items (order_id, square_item_id, square_variation_id, name, unit_price_cents, quantity)
       values ($1, 'BACK1', 'BACK1_V', 'Frieren Figure', 4200, 1)`,
      [rows[0].id],
    );
    expect(await round()).toEqual([]);
    // nor is asking refused: the item cannot be bought right now
    await ask('b@gmail.com').expect(200);
    await pglite.query("update public.orders set status = 'cancelled' where id = $1", [rows[0].id]);
    expect(await round()).toEqual(['a@gmail.com', 'b@gmail.com']);
  });

  it('go out at most once an hour per product, a staff press included', async () => {
    await asked('a@gmail.com');
    await stock('BACK1', 3);
    expect(await round()).toEqual(['a@gmail.com']);
    await asked('b@gmail.com');
    await asked('c@gmail.com', 'BACK2');
    await stock('BACK2', 1);
    expect(await round(inMinutes(45))).toEqual(['c@gmail.com']); // another product has its own hour
    expect(await round(inMinutes(61))).toEqual(['b@gmail.com']);

    await pglite.query('delete from public.stock_alerts');
    await asked('d@gmail.com');
    await mailsOf(() => press().expect(200));
    await asked('e@gmail.com');
    expect(await round(inMinutes(45))).toEqual([]);
    expect(await round(inMinutes(61))).toEqual(['e@gmail.com']);
  });

  it('never go out twice when rounds and a staff press run at once', async () => {
    for (const who of ['a', 'b', 'c']) await asked(`${who}@gmail.com`);
    await stock('BACK1', 3);
    const mails = await mailsOf(
      () => Promise.all([restocks.sendDue(), restocks.sendDue(), press().expect(200)]),
      () => new Promise((done) => setTimeout(() => done({ id: 'mail' }), 20)),
    );
    expect(mails.map((m) => m.to).sort()).toEqual(['a@gmail.com', 'b@gmail.com', 'c@gmail.com']);
  });

  it('are tried again after a failure, under the same key', async () => {
    await asked('refused@gmail.com', 'BACK1', 3);
    await asked('fine@gmail.com', 'BACK2', 2);
    await stock('BACK1', 3);
    await stock('BACK2', 3);
    const refuse = (to: string) =>
      to === 'refused@gmail.com' ? new Response('{}', { status: 422 }) : { id: 'mail' };
    const first = await mailsOf(() => scheduler.run(), refuse);
    // one address the provider refuses does not hold up the next
    expect(first.map((m) => m.to)).toEqual(['refused@gmail.com', 'fine@gmail.com']);
    expect(await waiting()).toEqual(['refused@gmail.com']);

    const second = await mailsOf(() => scheduler.run());
    expect(second.map((m) => m.to)).toEqual(['refused@gmail.com']);
    expect(second[0].key).toBe(first[0].key);
    expect(first[1].key).not.toBe(first[0].key);
    expect(await waiting()).toEqual([]);

    // asking again is a new email, not a repeat of the first
    await stock('BACK1', 0);
    await ask('refused@gmail.com').expect(200);
    await stock('BACK1', 3);
    const third = await mailsOf(() => scheduler.run());
    expect(third.map((m) => m.to)).toEqual(['refused@gmail.com']);
    expect(third[0].key).not.toBe(first[0].key);
  });

  it('stop for the round when the mail provider cannot be reached or says wait, and are never queued', async () => {
    await asked('a@gmail.com', 'BACK1', 3);
    await asked('b@gmail.com', 'BACK1', 2);
    await stock('BACK1', 3);
    const down = () => {
      throw new TypeError('fetch failed');
    };
    for (const answer of [down, () => new Response('{}', { status: 429 })]) {
      expect(await round(undefined, answer)).toEqual(['a@gmail.com']);
      expect(await waiting()).toEqual(['a@gmail.com', 'b@gmail.com']);
    }
    expect((await pglite.query('select 1 from public.email_queue')).rows).toHaveLength(0);
    expect(await round()).toEqual(['a@gmail.com', 'b@gmail.com']);
  });

  it("stop at the news share of the day's limit", async () => {
    for (const who of ['a', 'b', 'c']) await asked(`${who}@gmail.com`);
    await stock('BACK1', 3);
    process.env.RESEND_DAILY_LIMIT = '10';
    await pglite.query(
      "insert into public.email_usage (day, sent) values ((now() at time zone 'utc')::date, 6)",
    );
    expect(await round()).toHaveLength(2); // 8 of 10
    expect(await waiting()).toHaveLength(1);
    expect((await pglite.query('select 1 from public.email_queue')).rows).toHaveLength(0);
  });

  it('send at most 20 a round, longest waiting first', async () => {
    for (let i = 0; i < 25; i++) await asked(`many-${i}@gmail.com`, 'BACK1', 30 - i);
    await stock('BACK1', 3);
    const first = await round();
    expect(first).toEqual(Array.from({ length: 20 }, (_, i) => `many-${i}@gmail.com`));
    expect(await round(inMinutes(61))).toHaveLength(5);
  });

  it('give up for the round after 20 tries when the provider refuses everything', async () => {
    for (let i = 0; i < 25; i++) await asked(`many-${i}@gmail.com`);
    await stock('BACK1', 3);
    expect(await round(undefined, () => new Response('{}', { status: 500 }))).toHaveLength(20);
    expect(await waiting()).toHaveLength(25);
  });

  it('reach the others although 20 longer-waiting addresses are refused every round', async () => {
    for (let i = 0; i < 20; i++) await asked(`refused-${i}@gmail.com`, 'BACK1', 30);
    await asked('fine@gmail.com', 'BACK1', 2);
    await stock('BACK1', 3);
    const refuse = (to: string) =>
      to.startsWith('refused') ? new Response('{}', { status: 422 }) : { id: 'mail' };
    expect(await round(undefined, refuse)).not.toContain('fine@gmail.com');
    const second = await round(inMinutes(15), refuse);
    expect(second[0]).toBe('fine@gmail.com');
    expect(second).toHaveLength(20); // the refused ones are still tried with the tries left

    // someone who asks later goes before them too, once the product's hour is over
    await asked('later@gmail.com');
    expect((await round(inMinutes(80), refuse))[0]).toBe('later@gmail.com');
    expect(await waiting()).toHaveLength(20);
  });

  it('leave out alerts from long ago', async () => {
    await asked('old@gmail.com', 'BACK1', 181);
    await asked('newer@gmail.com', 'BACK1', 179);
    await stock('BACK1', 3);
    expect(await round()).toEqual(['newer@gmail.com']);
    // asking again counts from today
    await stock('BACK1', 0);
    await ask('old@gmail.com').expect(200);
    await stock('BACK1', 3);
    expect(await round(inMinutes(61))).toEqual(['old@gmail.com']);
  });

  it('respect a stop made after asking, also a repeated one, until the shopper asks again', async () => {
    await http
      .post('/checkout/cart-reminder')
      .send({ email: 'stop@gmail.com', lines: [{ variationId: 'PRZ1_V', quantity: 1 }] })
      .expect(200);
    const { rows } = await pglite.query<{ token: string }>(
      "select token from public.cart_reminders where email = 'stop@gmail.com'",
    );
    // they had stopped once before asking
    await pglite.query(
      "insert into public.marketing_stops (email, stopped_at) values ('stop@gmail.com', $1)",
      [past(30)],
    );
    await asked('stop@gmail.com');
    await http.post(`/reminders/stop?token=${rows[0].token}`).expect(200, { success: true });
    await stock('BACK1', 3);
    expect(await round()).toEqual([]);

    await stock('BACK1', 0);
    await ask('stop@gmail.com').expect(200);
    await stock('BACK1', 3);
    expect(await round()).toEqual(['stop@gmail.com']);
  });

  it('refuse a new alert for an item in stock, so nobody can have the shop write to a stranger', async () => {
    await stock('BACK1', 3);
    await ask('stranger@gmail.com').expect(409, {
      success: false,
      error: 'This item is back in stock. Reload the page to buy it.',
    });
    expect(await waiting()).toEqual([]);
    // with the setting off, asking works as before
    delete process.env.RESTOCK_EMAILS;
    await ask('stranger@gmail.com').expect(200);
    expect(await waiting()).toEqual(['stranger@gmail.com']);
  });
});
