import { afterAll, afterEach, beforeEach, describe, expect, it } from 'vitest';
import { BroadcastsService } from '../../src/modules/broadcasts/broadcasts.service.js';
import { RemindersScheduler } from '../../src/modules/reminders/reminders.scheduler.js';
import { mockFetch, seedProduct } from '../support/harness.js';
import { startShop } from '../support/shop.js';

const shop = await startShop();
afterAll(shop.close);
const { http, pglite, app, owner, staff, shopper } = shop;
const broadcasts = app.get(BroadcastsService);

type Sent = { to: string[]; subject: string; html: string; headers?: Record<string, string> };
let mail: ReturnType<typeof mockFetch>;
/** What Resend answers to an email to this address (the sent email's id unless a test says otherwise). */
let answer: (to: string) => unknown;
const sent = (): Sent[] =>
  mail.calls.filter((c) => c.url.includes('api.resend.com')).map((c) => c.body as Sent);
/** The addresses emailed, without the owner's test. */
const reached = () =>
  sent()
    .filter((m) => !m.subject.startsWith('[Test]'))
    .map((m) => m.to[0]);

beforeEach(async () => {
  process.env.EMAIL_BROADCASTS = 'on';
  process.env.SHOP_MAILING_ADDRESS = '1 Example St, Calgary, AB';
  process.env.RESEND_DAILY_LIMIT = '0';
  process.env.RESEND_MONTHLY_LIMIT = '0';
  answer = () => ({ id: 'mail' });
  mail = mockFetch({
    'api.resend.com': (init) => answer((JSON.parse(String(init?.body)) as Sent).to[0]),
  });
  for (const table of ['broadcasts', 'mailing_list', 'marketing_stops', 'email_usage'])
    await pglite.query(`delete from public.${table}`);
});
afterEach(() => {
  mail.restore();
  for (const name of ['EMAIL_BROADCASTS', 'SHOP_MAILING_ADDRESS', 'EMAIL_ALLOWLIST'])
    delete process.env[name];
  process.env.RESEND_DAILY_LIMIT = '0';
  process.env.RESEND_MONTHLY_LIMIT = '0';
});

/** Puts someone on the list; returns their unsubscribe token. */
async function member(email: string, status = 'confirmed') {
  const { rows } = await pglite.query<{ stop_token: string }>(
    `insert into public.mailing_list (email, status, source, consent_version, consent_text, confirmed_at)
     values ($1, $2, 'footer', 'v1', 'words', now()) returning stop_token`,
    [email, status],
  );
  return rows[0].stop_token;
}
const members = (n: number) =>
  Promise.all(Array.from({ length: n }, (_, i) => member(`m${i}@example.com`)));
const NEWS = { subject: 'New this week', body: 'Hello\n\nLots came in.', productIds: ['PRZ1'] };

const as = (who: { auth: string }) => ({
  get: (path: string) => http.get(`/admin/broadcasts${path}`).set('Authorization', who.auth),
  put: (path: string, body: object) =>
    http.put(`/admin/broadcasts${path}`).set('Authorization', who.auth).send(body),
  post: (path: string, body: object = {}) =>
    http.post(`/admin/broadcasts${path}`).set('Authorization', who.auth).send(body),
  delete: (path: string) => http.delete(`/admin/broadcasts${path}`).set('Authorization', who.auth),
});
const boss = as(owner);
const draft = async (body: object = NEWS) =>
  (await boss.post('', body).expect(200)).body.broadcast.id as string;
/** A draft already tested, without using up the test route's rate limit. */
const tested = async (body: object = NEWS) => {
  const id = await draft(body);
  await broadcasts.test(id, 'boss@spinhobby.com');
  return id;
};
const overview = async () => (await boss.get('').expect(200)).body;
const one = async (id: string) =>
  (await overview()).broadcasts.find((b: { id: string }) => b.id === id);
const round = () => broadcasts.sendDue({ paceMs: 0 });

describe('Send news: who may', () => {
  it('only the owner can see, write, test, send or stop', async () => {
    const id = await draft();
    for (const who of [as(staff), as(shopper)]) {
      await who.get('').expect(403);
      await who.post('', NEWS).expect(403);
      await who.put(`/${id}`, NEWS).expect(403);
      await who.get(`/${id}/preview`).expect(403);
      await who.get(`/${id}/recipients.csv`).expect(403);
      await who.post(`/${id}/test`).expect(403);
      await who.post(`/${id}/send`, { recipients: 0 }).expect(403);
      await who.post(`/${id}/stop`).expect(403);
      await who.delete(`/${id}`).expect(403);
    }
    await http.post(`/admin/broadcasts/${id}/send`).send({ recipients: 0 }).expect(401);
    expect(sent()).toHaveLength(0);
  });
});

describe('Send news: switched off', () => {
  it.each([
    ['EMAIL_BROADCASTS', 'EMAIL_BROADCASTS is not on'],
    ['SHOP_MAILING_ADDRESS', 'SHOP_MAILING_ADDRESS is not set'],
  ])(
    'without %s it says why, refuses the test and the send, and sends nothing',
    async (name, why) => {
      await member('a@example.com');
      const id = await tested();
      const before = sent().length;
      delete process.env[name];
      expect((await overview()).off).toBe(why);
      for (const res of [
        await boss.post(`/${id}/test`).expect(403),
        await boss.post(`/${id}/send`, { recipients: 1 }).expect(403),
      ]) {
        expect(res.body.code).toBe('BROADCASTS_OFF');
        expect(res.body.error).toContain(why);
      }
      expect(sent()).toHaveLength(before);
    },
  );

  it('switching it off holds back a broadcast already started', async () => {
    await member('a@example.com');
    const id = await tested();
    await boss.post(`/${id}/send`, { recipients: 1 }).expect(200);
    delete process.env.SHOP_MAILING_ADDRESS;
    expect(await round()).toBe(0);
    process.env.SHOP_MAILING_ADDRESS = '1 Example St, Calgary, AB';
    expect(await round()).toBe(1);
  });
});

describe('Send news: the draft', () => {
  it('checks the fields', async () => {
    for (const bad of [
      { ...NEWS, subject: ' ' },
      { ...NEWS, subject: 'x'.repeat(151) },
      { ...NEWS, body: '' },
      { ...NEWS, body: 'x'.repeat(5001) },
      { ...NEWS, productIds: 'PRZ1' },
      { ...NEWS, productIds: Array.from({ length: 13 }, (_, i) => `P${i}`) },
    ])
      await boss.post('', bad).expect(400);
    const id = await draft({ subject: 'Two\r\nlines', body: 'x' });
    expect(await one(id)).toMatchObject({ subject: 'Two lines', productIds: [], status: 'draft' });
    await boss.post(`/${id}/send`, {}).expect(400);
  });

  it('the preview is what is sent, with staff text escaped and only products that can be bought', async () => {
    const token = await member('a@example.com');
    const id = await tested({
      subject: 'New <b>things</b>',
      body: 'Hi <img src=x onerror=alert(1)>\n\nBye',
      productIds: ['BDG1', 'CHB1', 'HID1', 'FIG1', 'OLD1'],
    });
    const preview = (await boss.get(`/${id}/preview`).expect(200)).body;
    expect(preview.html).not.toContain('<img src=x');
    expect(preview.html).toContain('&lt;img src=x');
    // in the owner's order: in stock, then an open pre-order; sold out, hidden and closed ones are left out
    expect(preview.html.indexOf('Chibi Figure')).toBeLessThan(preview.html.indexOf('Rem 1/7'));
    expect(preview.html).toContain('Chibi Figure');
    expect(preview.leftOut).toEqual(['BDG1', 'HID1', 'OLD1']);
    expect(preview.html).toContain('1 Example St, Calgary, AB');

    await boss.post(`/${id}/send`, { recipients: 1 }).expect(200);
    await round();
    const [test, real] = sent();
    expect(test).toMatchObject({ to: ['boss@spinhobby.com'], subject: '[Test] New <b>things</b>' });
    expect(test.html).toBe(preview.html);
    expect(real).toMatchObject({ to: ['a@example.com'], subject: preview.subject });
    // the same email but for the unsubscribe link, which is this person's own
    expect(real.html).toBe(preview.html.replaceAll('00000000-0000-0000-0000-000000000000', token));
    expect(real.headers?.['List-Unsubscribe']).toContain(`/mailing-list/stop?token=${token}`);
    expect(real.headers?.['List-Unsubscribe-Post']).toBe('List-Unsubscribe=One-Click');
  });

  it('cannot go to the list before a test, nor after a change without a new one', async () => {
    await member('a@example.com');
    const id = await draft();
    const refused = await boss.post(`/${id}/send`, { recipients: 1 }).expect(409);
    expect(refused.body.code).toBe('TEST_FIRST');
    expect((await boss.post(`/${id}/test`).expect(200)).body.broadcast.testedAt).not.toBeNull();
    // saving it unchanged keeps the test
    expect((await boss.put(`/${id}`, NEWS).expect(200)).body.broadcast.testedAt).not.toBeNull();
    await boss.put(`/${id}`, { ...NEWS, body: 'Changed' }).expect(200);
    await boss.post(`/${id}/send`, { recipients: 1 }).expect(409);
    expect(reached()).toEqual([]);
  });

  it('a test that was not sent does not count', async () => {
    const id = await draft();
    answer = () => new Response('{}', { status: 500 });
    expect((await boss.post(`/${id}/test`).expect(503)).body.code).toBe('EMAIL_FAILED');
    process.env.EMAIL_ALLOWLIST = 'someone@example.com';
    await expect(broadcasts.test(id, 'other@example.com')).rejects.toMatchObject({
      code: 'TEST_HELD_BACK',
    });
    process.env.RESEND_DAILY_LIMIT = '1';
    await pglite.query(
      `insert into public.email_usage (day, sent) values ((now() at time zone 'utc')::date, 1)`,
    );
    expect((await boss.post(`/${id}/test`).expect(409)).body.code).toBe('EMAIL_LIMIT');
    expect((await one(id)).testedAt).toBeNull();
  });

  it('a draft can be deleted; one that has started can be neither deleted nor changed', async () => {
    await member('a@example.com');
    const gone = await draft();
    await boss.delete(`/${gone}`).expect(200);
    await boss.get(`/${gone}/preview`).expect(404);
    await boss.delete(`/${gone}`).expect(404);
    const id = await tested();
    await boss.post(`/${id}/send`, { recipients: 1 }).expect(200);
    await boss.delete(`/${id}`).expect(409);
    await boss.put(`/${id}`, NEWS).expect(409);
    await boss.post(`/${id}/test`).expect(409);
  });
});

describe('Send news: who gets it', () => {
  it('only confirmed addresses that pressed no stop link since, and only the number confirmed', async () => {
    await member('yes@example.com');
    await member('pending@example.com', 'pending');
    await member('left@example.com', 'unsubscribed');
    await member('stopped@example.com');
    await pglite.query(`insert into public.marketing_stops (email) values ('stopped@example.com')`);
    expect(await overview()).toMatchObject({ recipients: 1, stopped: 1, off: null, roomNow: null });
    const id = await tested();
    const wrong = await boss.post(`/${id}/send`, { recipients: 2 }).expect(409);
    expect(wrong.body).toMatchObject({ code: 'RECIPIENTS_CHANGED', recipients: 1 });
    expect(await one(id)).toMatchObject({ status: 'draft', waiting: 0 });
    await boss.post(`/${id}/send`, { recipients: 1 }).expect(200);
    await round();
    expect(reached()).toEqual(['yes@example.com']);
    expect(await one(id)).toMatchObject({ status: 'sent', sent: 1, waiting: 0 });
  });

  it('checks again at the moment of sending: unsubscribing after the confirmation is in time', async () => {
    const token = await member('changed-mind@example.com');
    await member('stopped-elsewhere@example.com');
    await member('stays@example.com');
    const id = await tested();
    await boss.post(`/${id}/send`, { recipients: 3 }).expect(200);
    await http.post(`/mailing-list/stop?token=${token}`).expect(200);
    await pglite.query(
      `insert into public.marketing_stops (email) values ('stopped-elsewhere@example.com')`,
    );
    await round();
    expect(reached()).toEqual(['stays@example.com']);
    expect(await one(id)).toMatchObject({ status: 'sent', sent: 1, skipped: 2 });
  });

  it('is refused when nobody is on the list', async () => {
    const id = await tested();
    const res = await boss.post(`/${id}/send`, { recipients: 0 }).expect(409);
    expect(res.body.code).toBe('NO_RECIPIENTS');
  });

  it('keeps the record: who was sent it and when, and who was not and why', async () => {
    await member('held@example.com');
    await member('ok@gmail.com');
    process.env.EMAIL_ALLOWLIST = '@gmail.com';
    const id = await tested();
    await boss.post(`/${id}/send`, { recipients: 2 }).expect(200);
    await round();
    const csv = (await boss.get(`/${id}/recipients.csv`).expect(200)).text.trim().split('\r\n');
    expect(csv[0]).toBe('email,status,sent_at,detail');
    expect(csv[1]).toMatch(/^ok@gmail\.com,sent,\d{4}-\d\d-\d\dT[\d:.]+Z,$/);
    expect(csv[2]).toBe('held@example.com,skipped,,"Sample address, or not on EMAIL_ALLOWLIST"');
    const { rows } = await pglite.query<{ action: string }>(
      `select action from public.admin_logs where data->>'id' = $1 order by created_at`,
      [id],
    );
    expect(rows.map((r) => r.action)).toContain('broadcast.sent');
  });
});

/**
 * One rule (ON_THE_LIST) decides who gets news, what the owner's screens count and who is in the export. Everything here goes through
 * the real sign-up, confirmation and stop links.
 */
describe('Send news: the latest answer counts', () => {
  const linkToken = (html: string, path: string) =>
    new RegExp(`${path}\\?token=([A-Za-z0-9_-]+)`).exec(html)![1];
  const lastTo = (email: string) => sent().findLast((m) => m.to[0] === email)!;

  const ask = async (email: string) => {
    const terms = (await http.get('/mailing-list').expect(200)).body;
    await http
      .post('/mailing-list')
      .send({ email, source: 'footer', consentVersion: terms.consent.version })
      .expect(200);
  };
  /** Asks to join and confirms from the inbox; returns the unsubscribe token of the welcome email. */
  const join = async (email: string) => {
    await ask(email);
    const token = linkToken(lastTo(email).html, '/email/confirm');
    await http.post('/mailing-list/confirm').send({ token }).expect(200);
    expect(lastTo(email).subject).toBe("You're on the Spin Hobby list");
    return linkToken(lastTo(email).html, '/mailing-list/stop');
  };
  const unsubscribe = (token: string) => http.post(`/mailing-list/stop?token=${token}`).expect(200);
  /** Presses the stop link of a cart reminder, which speaks of cart reminders only. */
  const stopCartReminders = async (email: string) => {
    const { rows } = await pglite.query<{ token: string }>(
      `insert into public.cart_reminders (email, lines) values ($1, '[]') returning token`,
      [email],
    );
    await http.post(`/reminders/stop?token=${rows[0].token}`).expect(200);
  };

  const ownerGet = (path: string) =>
    http.get(`/admin/mailing-list${path}`).set('Authorization', owner.auth).expect(200);
  const exported = async () =>
    (await ownerGet('/export')).text
      .trim()
      .split('\r\n')
      .slice(1)
      .map((line) => /^"([^"]+)"/.exec(line)![1])
      .sort();
  /** Sends a broadcast and checks that it, the counts and the export all hold exactly these people. */
  const expectOnTheList = async (emails: string[]) => {
    const people = [...emails].sort();
    expect((await overview()).recipients).toBe(people.length);
    expect((await ownerGet('')).body.confirmed).toBe(people.length);
    expect(await exported()).toEqual(people);
    const before = reached().length;
    const id = await tested();
    await boss.post(`/${id}/send`, { recipients: people.length }).expect(200);
    await round();
    expect(reached().slice(before).sort()).toEqual(people);
  };
  /** The emails of the sign-up itself are not news. */
  const forgetSignUps = () => mail.calls.splice(0);

  it('unsubscribing, then joining and confirming again: in', async () => {
    await unsubscribe(await join('back@example.com'));
    expect(await overview()).toMatchObject({ recipients: 0, stopped: 0 });
    await ask('back@example.com');
    expect((await overview()).recipients).toBe(0); // asking is not a yes: only the emailed link is
    await join('back@example.com');
    forgetSignUps();
    expect((await overview()).stopped).toBe(0);
    await expectOnTheList(['back@example.com']);
  });

  it('stopping cart reminders, then joining for the first time: in', async () => {
    await stopCartReminders('cart-first@example.com');
    await join('cart-first@example.com');
    forgetSignUps();
    expect((await overview()).stopped).toBe(0);
    await expectOnTheList(['cart-first@example.com']);
  });

  it('confirming, then pressing any stop link: out of the emails, the count and the export', async () => {
    await join('stays-on@example.com');
    await join('cart-later@example.com');
    await unsubscribe(await join('leaves@example.com'));
    await stopCartReminders('cart-later@example.com');
    forgetSignUps();
    expect((await overview()).stopped).toBe(1);
    const counts = (await ownerGet('')).body;
    expect(counts).toMatchObject({ confirmed: 1, pending: 0, unsubscribed: 2 });
    expect(counts.bySource).toEqual([
      { source: 'footer', confirmed: 1, pending: 0, unsubscribed: 2 },
    ]);
    await expectOnTheList(['stays-on@example.com']);
  });

  it('a stop in the same instant as the confirmation wins', async () => {
    await member('tie@example.com');
    await pglite.query(
      `insert into public.marketing_stops (email, stopped_at)
       select email, confirmed_at from public.mailing_list where email = 'tie@example.com'`,
    );
    expect(await overview()).toMatchObject({ recipients: 0, stopped: 1 });
    expect(await exported()).toEqual([]);
  });

  it('someone a later stop took off the list can join again, and stays off until they confirm', async () => {
    await join('again@example.com');
    await stopCartReminders('again@example.com');
    await ask('again@example.com');
    expect(lastTo('again@example.com').subject).toBe('Confirm your Spin Hobby email sign-up');
    expect((await overview()).recipients).toBe(0);
    const token = linkToken(lastTo('again@example.com').html, '/email/confirm');
    await http.post('/mailing-list/confirm').send({ token }).expect(200);
    forgetSignUps();
    await expectOnTheList(['again@example.com']);
  });
});

describe('Send news: once each, within the limits', () => {
  it('nobody gets it twice: two presses, two servers at once, more rounds', async () => {
    await members(6);
    const id = await tested();
    const presses = await Promise.all([
      boss.post(`/${id}/send`, { recipients: 6 }),
      boss.post(`/${id}/send`, { recipients: 6 }),
    ]);
    expect(presses.map((r) => r.status).sort()).toEqual([200, 409]);
    // a second server has its own service over the same database
    const other = Object.assign(Object.create(BroadcastsService.prototype), broadcasts, {
      sending: false,
    }) as BroadcastsService;
    const counts = await Promise.all([round(), other.sendDue({ paceMs: 0 })]);
    await round();
    expect(counts[0] + counts[1]).toBe(6);
    expect(reached()).toHaveLength(6);
    expect(new Set(reached()).size).toBe(6);
  });

  it('an email being sent when the server stopped is not sent again', async () => {
    await members(2);
    const id = await tested();
    await boss.post(`/${id}/send`, { recipients: 2 }).expect(200);
    const crash = (minutesAgo: number) =>
      pglite.query(
        `update public.broadcast_recipients set status = 'claimed', claimed_at = now() - make_interval(mins => $1)
          where email = 'm0@example.com'`,
        [minutesAgo],
      );
    await crash(1);
    await round();
    expect(reached()).toEqual(['m1@example.com']);
    // perhaps another server is still on it
    expect(await one(id)).toMatchObject({ status: 'sending', waiting: 1 });
    await crash(11);
    await round();
    expect(reached()).toEqual(['m1@example.com']);
    expect(await one(id)).toMatchObject({ status: 'sent', sent: 1, failed: 1, waiting: 0 });
  });

  it("stops at its own share of Resend's limit and carries on after it resets", async () => {
    await members(5);
    const id = await tested();
    process.env.RESEND_DAILY_LIMIT = '10';
    await pglite.query('update public.email_usage set sent = 3');
    expect((await overview()).roomNow).toBe(3);
    await boss.post(`/${id}/send`, { recipients: 5 }).expect(200);
    expect(await round()).toBe(3); // 6 of 10: the rest is for other news, codes and orders
    expect(await round()).toBe(0);
    expect(await one(id)).toMatchObject({ status: 'sending', sent: 3, waiting: 2 });
    const { rows } = await pglite.query('select 1 from public.email_queue');
    expect(rows).toHaveLength(0);
    await pglite.query('delete from public.email_usage');
    expect(await round()).toBe(2);
    expect(new Set(reached()).size).toBe(5);
  });

  it('leaves room every day for the emails shoppers asked for about an item', async () => {
    process.env.RESTOCK_EMAILS = 'on';
    process.env.FOLLOW_ARRIVALS = 'on';
    try {
      await members(20);
      const id = await tested();
      process.env.RESEND_DAILY_LIMIT = '10';
      await pglite.query('delete from public.email_usage');
      await boss.post(`/${id}/send`, { recipients: 20 }).expect(200);
      expect(await round()).toBe(6);

      const goods = { category: 'Goods', priceCents: 2000, image: 'https://img/x.jpg' };
      await seedProduct(pglite, { ...goods, id: 'WAITED1', name: 'Waited For', stock: 3 });
      await seedProduct(pglite, { ...goods, id: 'ARRIVED1', name: 'New Arrival', stock: 1 });
      await pglite.query(
        "update public.product_metadata set manufacturer = 'Newcomer' where square_item_id = 'ARRIVED1'",
      );
      // the first round of new arrivals is over
      await pglite.query(
        "insert into public.arrivals_seen (square_item_id, seen_at, is_news) values ('PRZ1', now(), false)",
      );
      await http
        .post('/arrival-follows')
        .send({ email: 'follower@example.com', kind: 'maker', name: 'Newcomer' })
        .expect(200);
      await pglite.query(
        "insert into public.stock_alerts (email, square_variation_id) values ('waiter@example.com', 'WAITED1_V')",
      );
      // the limit has reset, and the broadcast's round is the first to run
      await pglite.query('delete from public.email_usage');
      expect(await round()).toBe(6);
      expect(await round()).toBe(0);
      await app.get(RemindersScheduler).run();
      expect(reached()).toContain('waiter@example.com');
      expect(reached()).toContain('follower@example.com');
    } finally {
      delete process.env.RESTOCK_EMAILS;
      delete process.env.FOLLOW_ARRIVALS;
    }
  });

  it('waits for the next round when Resend says it is too much, without losing anyone', async () => {
    await members(2);
    const id = await tested();
    await boss.post(`/${id}/send`, { recipients: 2 }).expect(200);
    answer = () => new Response('{}', { status: 429 });
    expect(await round()).toBe(0);
    expect(await one(id)).toMatchObject({ status: 'sending', waiting: 2, failed: 0 });
    answer = () => ({ id: 'mail' });
    expect(await round()).toBe(2);
  });

  it('can be stopped, and carries on with the rest after a new confirmation', async () => {
    await members(3);
    const id = await tested();
    await boss.post(`/${id}/send`, { recipients: 3 }).expect(200);
    answer = (to) => (to === 'm1@example.com' ? new Response('{}', { status: 429 }) : { id: 'x' });
    expect(await round()).toBe(1);
    expect((await boss.post(`/${id}/stop`).expect(200)).body.broadcast.status).toBe('stopped');
    answer = () => ({ id: 'mail' });
    expect(await round()).toBe(0);
    await member('late@example.com'); // joined after the start: not part of this one
    await boss.post(`/${id}/send`, { recipients: 3 }).expect(409);
    await boss.post(`/${id}/send`, { recipients: 2 }).expect(200);
    expect(await round()).toBe(2);
    expect(await one(id)).toMatchObject({ status: 'sent', sent: 3 });
    expect(reached()).not.toContain('late@example.com');
  });

  it('stops itself after three failures in a row, and never tries those again', async () => {
    await members(5);
    const id = await tested();
    await boss.post(`/${id}/send`, { recipients: 5 }).expect(200);
    answer = () => new Response('{}', { status: 500 });
    expect(await round()).toBe(0);
    const stopped = await one(id);
    expect(stopped).toMatchObject({ status: 'stopped', failed: 3, waiting: 2, remaining: 2 });
    expect(stopped.stopReason).toContain('3 emails in a row');
    answer = () => ({ id: 'mail' });
    await boss.post(`/${id}/send`, { recipients: 2 }).expect(200);
    await round();
    expect(await one(id)).toMatchObject({ status: 'sent', stopReason: null, sent: 2, failed: 3 });
    expect(new Set(reached()).size).toBe(reached().length);
  });
});
