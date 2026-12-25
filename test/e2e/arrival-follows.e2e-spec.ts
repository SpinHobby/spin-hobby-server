import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { EmailService } from '../../src/integrations/email/email.service.js';
import { ArrivalFollowService } from '../../src/modules/reminders/arrival-follow.service.js';
import { RemindersScheduler } from '../../src/modules/reminders/reminders.scheduler.js';
import { mockFetch, seedProduct } from '../support/harness.js';
import { future, past, startShop } from '../support/shop.js';

const shop = await startShop();
afterAll(shop.close);
const { http, pglite, app } = shop;
const scheduler = app.get(RemindersScheduler);
const arrivals = app.get(ArrivalFollowService);

const ON = { FOLLOW_ARRIVALS: 'on', SHOP_MAILING_ADDRESS: 'PO Box 1, Calgary, AB T2P 0A0' };
beforeEach(() => {
  for (const [k, v] of Object.entries(ON)) vi.stubEnv(k, v);
});

interface Sent {
  to: string[];
  subject: string;
  html: string;
  headers?: Record<string, string>;
}
let mail: ReturnType<typeof mockFetch>;
/** What the pretend mail provider answers; a test may change it. */
let answer: () => unknown;
beforeEach(() => {
  answer = () => ({ id: 'mail' });
  mail = mockFetch({ 'api.resend.com': () => answer() });
});
afterEach(() => {
  mail.restore();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

/** The clock of the rounds: each one 15 minutes after the last, or `hours` later. */
let clock = Date.now();
/** Runs one round and returns the new-arrivals emails it sent, by address. */
async function round(hours = 0.25) {
  clock += hours * 3_600_000;
  const before = mail.calls.length;
  await arrivals.sendDue(new Date(clock));
  return new Map(mail.calls.slice(before).map((c) => [(c.body as Sent).to[0], c.body as Sent]));
}

/** A product listed now, unless `listed` says when. */
async function product(
  id: string,
  p: {
    category?: string;
    series?: string;
    maker?: string;
    character?: string;
    stock?: number;
    image?: string | null;
    availability?: 'preorder' | 'hidden';
    listed?: string;
  },
) {
  await seedProduct(pglite, {
    id,
    name: `Product ${id}`,
    category: p.category ?? 'Goods',
    series: p.series,
    priceCents: 2000,
    stock: p.stock ?? 1,
    availability: p.availability,
    orderBy: p.availability === 'preorder' ? future(30) : undefined,
    image: p.image === null ? undefined : (p.image ?? 'https://img/x.jpg'),
  });
  await pglite.query(
    'update public.product_metadata set manufacturer = $2, character = $3 where square_item_id = $1',
    [id, p.maker ?? null, p.character ?? null],
  );
  await pglite.query(
    'update public.catalog_products set created_at = $2 where square_item_id = $1',
    [id, p.listed ?? new Date(clock).toISOString()],
  );
}
const setStock = (id: string, quantity: number) =>
  pglite.query(
    'update public.inventory_snapshots set quantity = $2 where square_variation_id = $1',
    [`${id}_V`, quantity],
  );
/** Follows, as if asked at the rounds' clock. */
async function follow(email: string, kind: string, name: string) {
  const res = await http.post('/arrival-follows').send({ email, kind, name }).expect(200);
  await pglite.query('update public.arrival_follows set created_at = $2 where email = $1', [
    email.toLowerCase(),
    new Date(clock).toISOString(),
  ]);
  return res.body as { kind: string; name: string };
}
/** The products an email lists (their ids, from the product links). */
const listed = (html: string) =>
  [...html.matchAll(/\/product\/([a-z0-9]+)/g)].map((m) => m[1].toUpperCase()).sort();
const tokenOf = (html: string, text: string) =>
  new RegExp(`/arrival-follows/stop\\?token=([0-9a-f-]{36})">${text}<`).exec(html)![1];

await product('OLDTAITO', { maker: 'Taito', character: 'Hatsune Miku' });
await product('OLDSEGA', { maker: ' Sega ', character: 'Rem' });

describe('following new arrivals', () => {
  it('is closed, and sends and records nothing, until it is switched on and the shop has a mailing address', async () => {
    for (const [name, value] of [
      ['FOLLOW_ARRIVALS', ''],
      ['FOLLOW_ARRIVALS', 'off'],
      ['SHOP_MAILING_ADDRESS', ''],
    ]) {
      for (const [k, v] of Object.entries(ON)) vi.stubEnv(k, v);
      vi.stubEnv(name, value);
      expect((await http.get('/arrival-follows').expect(200)).body.enabled).toBe(false);
      const refused = await http
        .post('/arrival-follows')
        .send({ email: 'a@example.com', kind: 'maker', name: 'Taito' })
        .expect(503);
      expect(refused.body.code).toBe('FOLLOW_ARRIVALS_OFF');
      expect((await scheduler.run()).arrivals).toBe(0);
    }
    expect((await pglite.query('select 1 from public.arrivals_seen')).rows).toHaveLength(0);
    expect((await pglite.query('select 1 from public.arrival_followers')).rows).toHaveLength(0);
  });

  it('takes a name the shop has for that kind, once per address, and nothing else', async () => {
    expect((await http.get('/arrival-follows').expect(200)).body).toMatchObject({
      enabled: true,
      kinds: ['series', 'maker', 'character'],
    });
    expect(await follow('Fan@Example.com', 'maker', 'taito')).toMatchObject({
      kind: 'maker',
      name: 'Taito',
    });
    await follow('fan@example.com', 'maker', 'Taito');
    expect((await follow('fan@example.com', 'character', 'hatsune miku')).name).toBe(
      'Hatsune Miku',
    );
    expect((await follow('sega@example.com', 'maker', 'Sega')).name).toBe('Sega');
    const { rows } = await pglite.query(
      "select kind, name from public.arrival_follows where email = 'fan@example.com' order by kind",
    );
    expect(rows).toEqual([
      { kind: 'character', name: 'Hatsune Miku' },
      { kind: 'maker', name: 'Taito' },
    ]);
    for (const body of [
      { email: 'fan@example.com', kind: 'maker', name: 'Nobody' },
      { email: 'fan@example.com', kind: 'series', name: 'Taito' }, // a maker's name is not a series
      { email: 'fan@example.com', kind: 'category', name: 'Goods' },
      { email: 'fan@example.com', kind: 'maker' },
      { email: 'nope', kind: 'maker', name: 'Taito' },
    ])
      await http.post('/arrival-follows').send(body).expect(400);
  });

  it('records what the shop already has on the first round and announces none of it', async () => {
    expect((await round()).size).toBe(0);
    expect((await round()).size).toBe(0);
  });

  it('emails each follower once about a new product, listed once even when two follows match', async () => {
    await product('NEW1', { maker: 'Taito', character: 'Hatsune Miku' });
    const emails = await round();
    expect([...emails.keys()]).toEqual(['fan@example.com']);
    const { subject, html, headers } = emails.get('fan@example.com')!;
    expect(subject).toBe('New in stock: Product NEW1');
    expect(listed(html)).toEqual(['NEW1']);
    expect(html).toContain('Stop news about Taito');
    expect(html).toContain('Stop news about Hatsune Miku');
    expect(html).toContain(ON.SHOP_MAILING_ADDRESS);
    // the mail app's own button stops them all, not only the first follow
    expect(headers!['List-Unsubscribe']).toContain(tokenOf(html, 'Stop all new-arrivals emails'));
    expect((await round()).size).toBe(0);
    expect((await round(25)).size).toBe(0);
  });

  it('sends at most one email a day: later arrivals wait and go together', async () => {
    await product('DAY1', { maker: 'Taito' });
    expect(listed((await round()).get('fan@example.com')!.html)).toEqual(['DAY1']);
    await product('DAY2', { maker: 'Taito' });
    await product('DAY3', { character: 'Hatsune Miku' });
    expect((await round()).size).toBe(0);
    expect((await round(23)).size).toBe(0);
    const next = (await round(1)).get('fan@example.com')!;
    expect(next.subject).toBe('2 new arrivals at Spin Hobby');
    expect(listed(next.html)).toEqual(['DAY2', 'DAY3']);
    await round(24);
  });

  it('leaves out what was hidden or sold before the email goes', async () => {
    await product('FIRST', { maker: 'Taito' });
    await round();
    await product('SOLD', { maker: 'Taito' });
    await product('HIDDEN', { maker: 'Taito' });
    await product('STILL', { maker: 'Taito' });
    await round();
    await setStock('SOLD', 0);
    await pglite.query(
      "update public.catalog_products set is_visible = false where square_item_id = 'HIDDEN'",
    );
    expect(listed((await round(24)).get('fan@example.com')!.html)).toEqual(['STILL']);
    await round(24);
  });

  it('waits until a product can be bought, and ignores pre-orders and listings that are not recent', async () => {
    await product('NOSTOCK', { maker: 'Taito', stock: 0 });
    await product('NOPHOTO', { maker: 'Taito', image: null });
    await product('PRE', { maker: 'Taito', availability: 'preorder' });
    await product('RESTOCK', { maker: 'Taito', listed: past(60) });
    expect((await round()).size).toBe(0);
    await setStock('NOSTOCK', 3);
    expect(listed((await round()).get('fan@example.com')!.html)).toEqual(['NOSTOCK']);
    await round(24);
  });

  it('tells a new follower only what arrives after they asked', async () => {
    await follow('sega@example.com', 'maker', 'Taito');
    expect((await round(24)).size).toBe(0);
    await product('AFTER', { maker: 'Taito' });
    expect([...(await round()).keys()].sort()).toEqual(['fan@example.com', 'sega@example.com']);
    await round(24);
  });

  it('caps a long email and says how many more there are', async () => {
    for (let i = 0; i < 26; i++) await product(`BULK${i}`, { maker: 'Taito' });
    const { subject, html } = (await round()).get('fan@example.com')!;
    expect(subject).toBe('26 new arrivals at Spin Hobby');
    expect(listed(html)).toHaveLength(24);
    expect(html).toContain('And 2 more.');
    expect((await round(24)).size).toBe(0);
  });
});

describe('sending', () => {
  it('keeps the products waiting when the mail provider has no room, and never queues them', async () => {
    await product('ROOM', { maker: 'Taito' });
    answer = () => new Response('{}', { status: 429 });
    expect((await round()).size).toBe(1); // asked once, turned away, and the round stopped there
    expect((await pglite.query('select 1 from public.email_queue')).rows).toHaveLength(0);
    vi.spyOn(app.get(EmailService), 'willQueue').mockResolvedValueOnce(true);
    expect((await round()).size).toBe(0);
    answer = () => ({ id: 'mail' });
    const emails = await round();
    expect(emails.size).toBe(2);
    expect(listed(emails.get('fan@example.com')!.html)).toEqual(['ROOM']);
    await round(24);
  });

  it('does not try again after a refusal', async () => {
    await product('REFUSED', { maker: 'Taito' });
    answer = () => new Response('{}', { status: 422 });
    expect((await round()).size).toBe(2);
    expect((await round()).size).toBe(0);
    await round(24);
  });

  it('sends one email when two servers run the same round', async () => {
    await product('TWICE', { maker: 'Taito' });
    clock += 900_000;
    const now = new Date(clock);
    const counts = await Promise.all([arrivals.sendDue(now), arrivals.sendDue(now)]);
    expect(counts[0] + counts[1]).toBe(2); // the two followers, once each
    expect(mail.calls).toHaveLength(2);
    await round(24);
  });
});

describe('a follower who also pressed "Notify me" on the item', () => {
  const both = 'both@example.com';
  /** One whole round of the scheduler: the subjects that reached the address. */
  const subjects = async () => {
    clock += 900_000;
    const before = mail.calls.length;
    await scheduler.run(new Date(clock));
    return mail.calls
      .slice(before)
      .map((c) => c.body as Sent)
      .filter((m) => m.to[0] === both)
      .map((m) => m.subject);
  };
  const notifyMe = (id: string) =>
    http
      .post('/alerts')
      .send({ email: both, variationId: `${id}_V` })
      .expect(200);

  beforeEach(async () => {
    vi.stubEnv('RESTOCK_EMAILS', 'on');
    await pglite.query('delete from public.stock_alerts');
    await pglite.query('delete from public.arrival_followers where email = $1', [both]);
    await follow(both, 'maker', 'Sega');
  });

  it('gets one email about it', async () => {
    await product('ONE1', { maker: 'Sega', stock: 0 });
    await notifyMe('ONE1');
    await setStock('ONE1', 3);
    expect(await subjects()).toEqual(['Product ONE1 is back at Spin Hobby']);
    clock += 24 * 3_600_000;
    expect(await subjects()).toEqual([]);
  });

  it('still hears of the other arrivals, without that item among them', async () => {
    await product('ONE2', { maker: 'Sega', stock: 0 });
    await notifyMe('ONE2');
    await setStock('ONE2', 3);
    await product('OTHER2', { maker: 'Sega' });
    expect(await subjects()).toEqual([
      'Product ONE2 is back at Spin Hobby',
      'New in stock: Product OTHER2',
    ]);
  });

  it('gets one email when the restock email has to wait for a later round', async () => {
    await product('ONE3', { maker: 'Sega', stock: 0 });
    await notifyMe('ONE3');
    await setStock('ONE3', 3);
    // the first try is turned away, and the arrivals of the same round are not
    let tries = 0;
    answer = () => (++tries === 1 ? new Response('{}', { status: 422 }) : { id: 'mail' });
    expect(await subjects()).toEqual(['Product ONE3 is back at Spin Hobby']);
    expect(await subjects()).toEqual(['Product ONE3 is back at Spin Hobby']);
    expect(await subjects()).toEqual([]);
  });

  it('hears of it as an arrival when no restock email will come', async () => {
    vi.stubEnv('RESTOCK_EMAILS', 'off');
    await product('ONE4', { maker: 'Sega', stock: 0 });
    await notifyMe('ONE4');
    await setStock('ONE4', 3);
    expect(await subjects()).toEqual(['New in stock: Product ONE4']);
  });

  it('hears of it as an arrival after a stop that came between asking and following', async () => {
    await product('ONE5', { maker: 'Sega', stock: 0 });
    await notifyMe('ONE5');
    await pglite.query(
      `insert into public.marketing_stops (email, stopped_at)
       select email, created_at from public.stock_alerts where email = $1`,
      [both],
    );
    await setStock('ONE5', 3);
    expect(await subjects()).toEqual(['New in stock: Product ONE5']);
    await pglite.query('delete from public.marketing_stops where email = $1', [both]);
  });
});

describe('stopping', () => {
  it('stops one follow after a confirm button, or all of them in one click', async () => {
    await product('STOP1', { maker: 'Taito', character: 'Hatsune Miku' });
    const { html } = (await round()).get('fan@example.com')!;
    const names = async () =>
      (
        await pglite.query<{ name: string }>(
          "select name from public.arrival_follows where email = 'fan@example.com'",
        )
      ).rows.map((r) => r.name);

    const one = tokenOf(html, 'Stop news about Hatsune Miku');
    expect((await http.get(`/arrival-follows/stop?token=${one}`).expect(200)).text).toContain(
      'confirm=1',
    );
    expect(await names()).toHaveLength(2);
    const done = await http.get(`/arrival-follows/stop?token=${one}&confirm=1`).expect(200);
    expect(done.text).toContain('No more new-arrivals news about Hatsune Miku.');
    expect(await names()).toEqual(['Taito']);

    await follow('fan@example.com', 'character', 'Hatsune Miku');
    const all = tokenOf(html, 'Stop all new-arrivals emails');
    vi.stubEnv('FOLLOW_ARRIVALS', 'off'); // the links work even with the switch off
    await http.post(`/arrival-follows/stop?token=${all}`).expect(200, { success: true });
    expect(await names()).toEqual([]);
    await http.post(`/arrival-follows/stop?token=${all}`).expect(200);
    await http.post('/arrival-follows/stop?token=nope').expect(400);
    await http.get('/arrival-follows/stop?token=nope').expect(400);
  });

  it('keeps the one-a-day limit across a stop and a new follow, then forgets an address that follows nothing', async () => {
    await follow('fan@example.com', 'maker', 'Taito');
    await product('AGAIN', { maker: 'Taito' });
    expect((await round()).has('fan@example.com')).toBe(false); // they had STOP1 today
    expect((await round(24)).has('fan@example.com')).toBe(true);
    await pglite.query("delete from public.arrival_follows where email = 'fan@example.com'");
    const known = async () =>
      (await pglite.query("select 1 from public.arrival_followers where email = 'fan@example.com'"))
        .rows.length;
    await round();
    expect(await known()).toBe(1);
    await round(24);
    expect(await known()).toBe(0);
  });

  it('respects a stop from another marketing email until they follow again', async () => {
    await http
      .post('/arrival-follows')
      .send({ email: 'cart@example.com', kind: 'maker', name: 'Taito' })
      .expect(200);
    // said stop long before following, then again after it: the last one counts
    await pglite.query(
      "insert into public.marketing_stops (email, stopped_at) values ('cart@example.com', now() - interval '1 year')",
    );
    await http
      .post('/checkout/cart-reminder')
      .send({ email: 'cart@example.com', lines: [{ variationId: 'PRZ1_V', quantity: 1 }] })
      .expect(200);
    await product('WHILE1', { maker: 'Taito' });
    expect((await round()).has('cart@example.com')).toBe(true);
    const { rows } = await pglite.query<{ token: string }>(
      "select token from public.cart_reminders where email = 'cart@example.com'",
    );
    await http.post(`/reminders/stop?token=${rows[0].token}`).expect(200);
    await product('WHILE2', { maker: 'Taito' });
    expect((await round(24)).has('cart@example.com')).toBe(false);

    await http
      .post('/arrival-follows')
      .send({ email: 'cart@example.com', kind: 'maker', name: 'Taito' })
      .expect(200);
    await product('WHILE3', { maker: 'Taito' });
    expect((await round(24)).has('cart@example.com')).toBe(true);
  });
});

describe('following a series', () => {
  /** What the round's email to this address lists, or null when it got none. */
  const news = (emails: Map<string, Sent>, email: string) =>
    emails.has(email) ? listed(emails.get(email)!.html) : null;

  it('emails its followers once about every new item of it, of any kind, and nothing else', async () => {
    await product('REZERO', { series: ' Re:Zero ', listed: past(60) });
    await round(24);
    expect(await follow('series@example.com', 'series', 're:zero')).toMatchObject({
      kind: 'series',
      name: 'Re:Zero',
    });
    await product('FIGURE', { series: 'Re:Zero', category: 'Figures' });
    await product('PLUSH', { series: 'RE:ZERO', category: 'Plushies' });
    await product('FRIEREN', { series: 'Frieren' });
    await product('NAMESAKE', { series: 'Isekai Quartet', maker: 'Re:Zero', character: 'Re:Zero' });
    const emails = await round();
    expect(emails.get('series@example.com')!.subject).toBe('2 new arrivals at Spin Hobby');
    expect(news(emails, 'series@example.com')).toEqual(['FIGURE', 'PLUSH']);
    await product('LATER', { series: 'Re:Zero' });
    expect(news(await round(23), 'series@example.com')).toBeNull();
    expect(news(await round(1), 'series@example.com')).toEqual(['LATER']);
    expect(news(await round(24), 'series@example.com')).toBeNull();
  });

  it('lists a product once for someone who follows its series, maker and character, and each can be stopped alone', async () => {
    await product('MIKUOLD', { series: 'Hatsune Miku', maker: 'FuRyu', listed: past(60) });
    await follow('miku@example.com', 'series', 'Hatsune Miku');
    await follow('miku@example.com', 'maker', 'FuRyu');
    await follow('miku@example.com', 'character', 'Hatsune Miku');
    await product('MIKU1', { series: 'Hatsune Miku', maker: 'FuRyu', character: 'Hatsune Miku' });
    const { html, headers } = (await round()).get('miku@example.com')!;
    expect(listed(html)).toEqual(['MIKU1']);
    // two follows share the name, so each link says which one it stops
    expect(html).toContain('Stop news about FuRyu<');
    expect(html).toContain('Stop news about Hatsune Miku (character)<');
    const series = tokenOf(html, 'Stop news about Hatsune Miku \\(series\\)');
    const done = await http.get(`/arrival-follows/stop?token=${series}&confirm=1`).expect(200);
    expect(done.text).toContain('No more new-arrivals news about Hatsune Miku (series).');

    await product('MIKU2', { series: 'Hatsune Miku' });
    expect(news(await round(24), 'miku@example.com')).toBeNull();
    await product('MIKU3', { series: 'Hatsune Miku', character: 'Hatsune Miku' });
    const next = (await round()).get('miku@example.com')!;
    expect(listed(next.html)).toEqual(['MIKU3']);
    expect(next.html).toContain('Stop news about Hatsune Miku<');

    const all = tokenOf(html, 'Stop all new-arrivals emails');
    expect(headers!['List-Unsubscribe']).toContain(all);
    await http.post(`/arrival-follows/stop?token=${all}`).expect(200);
    await product('MIKU4', { series: 'Hatsune Miku', maker: 'FuRyu', character: 'Hatsune Miku' });
    expect(news(await round(24), 'miku@example.com')).toBeNull();
  });

  it('leaves followers of its pre-orders alone until they ask for new arrivals too', async () => {
    await http
      .post('/follows')
      .send({ email: 'waiting@example.com', kind: 'series', name: 'Frieren' })
      .expect(200);
    await product('STAFF1', { series: 'Frieren' });
    expect(news(await round(24), 'waiting@example.com')).toBeNull();
    await follow('waiting@example.com', 'series', 'Frieren');
    await product('STAFF2', { series: 'Frieren' });
    expect(news(await round(), 'waiting@example.com')).toEqual(['STAFF2']);
  });
});

describe('pre-order follows from before', () => {
  it('still bring pre-order news only', async () => {
    await http
      .post('/follows')
      .send({ email: 'preorders@example.com', kind: 'maker', name: 'Taito' })
      .expect(200);
    await scheduler.run(new Date(clock)); // the first round of pre-order news only records
    await product('INSTOCK', { maker: 'Taito' });
    await product('NEWPRE', { maker: 'Taito', availability: 'preorder' });
    const before = mail.calls.length;
    clock += 24 * 3_600_000;
    await scheduler.run(new Date(clock));
    const theirs = mail.calls
      .slice(before)
      .map((c) => c.body as Sent)
      .filter((m) => m.to[0] === 'preorders@example.com');
    expect(theirs.map((m) => m.subject)).toEqual(['New pre-order: Product NEWPRE']);
  });
});
