import { afterAll, afterEach, beforeEach, describe, expect, it } from 'vitest';
import { RateLimitGuard } from '../../src/common/guards/rate-limit.guard.js';
import { EmailService } from '../../src/integrations/email/email.service.js';
import { mockFetch } from '../support/harness.js';
import { placeSampleOrders, startShop } from '../support/shop.js';

const SETTINGS = [
  'THROTTLE_DISABLED',
  'CONTACT_FORM',
  'CONTACT_DAILY_LIMIT',
  'SUPPORT_EMAIL',
  'EMAIL_ALLOWLIST',
  'RESEND_DAILY_LIMIT',
  'RESEND_MONTHLY_LIMIT',
  'MAIL_TRANSPORT',
  'STOREFRONT_URL',
];
const before = Object.fromEntries(SETTINGS.map((k) => [k, process.env[k]]));

const shop = await startShop();
await placeSampleOrders(shop);
const { http, pglite, app } = shop;
const { rows } = await pglite.query<{ id: number }>(
  "select id from public.orders where lower(billing_email) = 'fan@example.com' order by id limit 1",
);
const orderId = rows[0].id;
afterAll(shop.close);

/** Resend's stand-in: what it was asked to send, and what it answers. */
let mail: ReturnType<typeof mockFetch>;
let answer: () => unknown;
const sent = () => mail.calls.filter((c) => c.url.includes('resend')).map((c) => c.body);

beforeEach(async () => {
  for (const k of SETTINGS) delete process.env[k];
  Object.assign(process.env, {
    THROTTLE_DISABLED: 'true',
    CONTACT_FORM: 'on',
    SUPPORT_EMAIL: 'help@spinhobby.com',
    STOREFRONT_URL: 'https://spinhobby.com',
    RESEND_DAILY_LIMIT: '0',
    RESEND_MONTHLY_LIMIT: '0',
  });
  await pglite.exec('delete from public.email_usage; delete from public.email_queue;');
  answer = () => ({ id: 'e' });
  mail = mockFetch({ 'api.resend.com': () => answer() });
});
afterEach(() => {
  mail.restore();
  for (const k of SETTINGS) {
    if (before[k] === undefined) delete process.env[k];
    else process.env[k] = before[k];
  }
});

const good = {
  topic: 'order',
  email: 'Fan@Example.com',
  message: 'Where is my parcel?',
  openMs: 20_000,
};
const post = (changes: Record<string, unknown> = {}) =>
  http.post('/contact').send({ ...good, ...changes });

describe('the contact form', () => {
  it('is off unless CONTACT_FORM is on', async () => {
    for (const value of [undefined, '', 'off', 'true']) {
      if (value === undefined) delete process.env.CONTACT_FORM;
      else process.env.CONTACT_FORM = value;
      const res = await post().expect(404);
      expect(res.body).toMatchObject({ success: false, code: 'CONTACT_FORM_OFF' });
    }
    expect(sent()).toEqual([]);
  });

  it('sends one email, to the shop only, that Reply answers to the shopper', async () => {
    const res = await post({ name: 'Hana' }).expect(200);
    expect(res.body).toEqual({ success: true });
    expect(sent()).toHaveLength(1);
    expect(sent()[0]).toMatchObject({
      from: 'shop@spinhobby.com',
      to: ['help@spinhobby.com'],
      reply_to: 'fan@example.com',
      subject: 'Contact form: Order question',
    });
    expect(sent()[0].html).toContain('Where is my parcel?');
    expect(sent()[0].html).toContain('Hana');
  });

  it('tells staff whether the order and the email match, and the shopper the same thing either way', async () => {
    const match = await post({ orderNumber: `#${orderId}` }).expect(200);
    const otherEmail = await post({ orderNumber: orderId, email: 'x@example.com' }).expect(200);
    const noOrder = await post({ orderNumber: 999_999 }).expect(200);
    expect(otherEmail.body).toEqual(match.body);
    expect(noOrder.body).toEqual(match.body);

    const [a, b, c] = sent();
    expect(a.subject).toBe(`Contact form: Order question (order #${orderId})`);
    expect(a.html).toContain(`/admin?utm_source=email&amp;utm_medium=order#Orders/${orderId}"`);
    for (const wrong of [b, c]) {
      expect(wrong.html).not.toContain('#Orders/');
      expect(wrong.html).toContain('no order has this number with this email');
    }
  });

  it('keeps what was typed as text: no markup, no links, nothing in the headers', async () => {
    const stop = `https://evil.example/mailing-list/stop?token=${'0'.repeat(8)}-0000-0000-0000-${'0'.repeat(12)}`;
    await post({
      name: 'Hana\r\nBcc: all@example.com',
      message: `<img src=x onerror=alert(1)> <a href="https://evil.example">here</a>\n${stop}`,
    }).expect(200);
    const [email] = sent();
    expect(email.subject).toBe('Contact form: Order question');
    expect(email.reply_to).toBe('fan@example.com');
    expect(email.headers).toBeUndefined();
    expect(email.html).not.toContain('<img src=x');
    expect(email.html).not.toContain('href="https://evil.example');
    expect(email.html).toContain(
      '&lt;a href=&quot;https://evil.example&quot;&gt;here&lt;/a&gt;<br>',
    );
    expect(email.html).toContain('Hana Bcc: all@example.com');
    await post({ topic: 'order\r\nBcc: all@example.com' }).expect(400);
    await post({ email: 'fan@example.com\r\nBcc: all@example.com' }).expect(400);
    expect(sent()).toHaveLength(1);
  });

  it('names the product the message is about', async () => {
    await post({ topic: 'other', productId: 'prz1' }).expect(200);
    expect(sent()[0].html).toMatch(/href="[^"]*\/product\/prz1\/[^"]*">Miku Prize Figure<\/a>/);
    await post({ topic: 'other', productId: 'gone' }).expect(200);
    expect(sent()[1].html).toContain('gone (not in the catalog)');
  });

  it('refuses the hidden field and a form sent at once, and says it was not sent', async () => {
    for (const bot of [{ website: 'https://x.example' }, { openMs: 200 }, { openMs: undefined }]) {
      const res = await post(bot).expect(400);
      expect(res.body.code).toBe('CONTACT_REFUSED');
    }
    expect(sent()).toEqual([]);
  });

  it('takes 10 tries an hour from one sender, counting refused ones', async () => {
    delete process.env.THROTTLE_DISABLED;
    app.get(RateLimitGuard).reset();
    for (let i = 0; i < 5; i++) await post({ message: 'short' }).expect(400);
    for (let i = 0; i < 5; i++) await post().expect(200);
    const res = await post().expect(429);
    expect(res.body.code).toBe('RATE_LIMITED');
    expect(sent()).toHaveLength(5);
  });

  it('stops at its own daily limit, while order emails go on', async () => {
    process.env.CONTACT_DAILY_LIMIT = '2';
    await post().expect(200);
    await post().expect(200);
    const res = await post().expect(503);
    expect(res.body.code).toBe('CONTACT_BUSY');
    expect(sent()).toHaveLength(2);
    expect(
      await app.get(EmailService).send('buyer@gmail.com', 'Your order', '<p>x</p>', 'order'),
    ).toBe(true);
    // a new day
    await pglite.exec('update public.email_usage set day = day - 1');
    await post().expect(200);
    process.env.CONTACT_DAILY_LIMIT = '0';
    await post().expect(503);
  });

  it('waits in the queue near the limit, and still goes out with the shopper as Reply-To', async () => {
    process.env.RESEND_DAILY_LIMIT = '1';
    await pglite.exec(
      "insert into public.email_usage (day, sent) values ((now() at time zone 'utc')::date, 1)",
    );
    await post().expect(200);
    expect(sent()).toEqual([]);
    await pglite.exec('update public.email_usage set sent = 0');
    expect(await app.get(EmailService).drain()).toBe(1);
    expect(sent()[0]).toMatchObject({ to: ['help@spinhobby.com'], reply_to: 'fan@example.com' });
  });

  it.each([
    ['is down', () => new Response('{}', { status: 500 })],
    [
      'gives no answer',
      () => {
        throw new Error('timeout');
      },
    ],
  ])(
    'waits in the queue when Resend %s, and goes out once, to the same Reply-To',
    async (_, no) => {
      answer = no;
      await post().expect(200);
      answer = () => ({ id: 'e' });
      expect(await app.get(EmailService).drain()).toBe(1);
      expect(await app.get(EmailService).drain()).toBe(0);
      const [first, second] = sent();
      expect(sent()).toHaveLength(2);
      expect(second).toEqual(first);
      expect(second).toMatchObject({ to: ['help@spinhobby.com'], reply_to: 'fan@example.com' });
    },
  );

  it('never says sent when it was not, and a failed try takes no place', async () => {
    process.env.CONTACT_DAILY_LIMIT = '1';
    answer = () =>
      new Response(JSON.stringify({ name: 'validation_error', message: 'Invalid `reply_to`.' }), {
        status: 422,
      });
    expect((await post().expect(503)).body).toMatchObject({
      success: false,
      code: 'CONTACT_NOT_SENT',
    });
    answer = () => ({ id: 'e' });
    await post().expect(200);

    process.env.CONTACT_DAILY_LIMIT = '20';
    mail.calls.length = 0;
    process.env.MAIL_TRANSPORT = 'off';
    await post().expect(503);
    delete process.env.MAIL_TRANSPORT;
    process.env.EMAIL_ALLOWLIST = 'someone@else.com';
    await post().expect(503);
    expect(sent()).toEqual([]);
  });
});
