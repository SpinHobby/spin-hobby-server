import { afterAll, afterEach, beforeEach, describe, expect, it } from 'vitest';
import { RateLimitGuard, type RateLimiter } from '../../src/common/guards/rate-limit.guard.js';
import { MailingListService } from '../../src/modules/mailing-list/mailing-list.service.js';
import { mockFetch } from '../support/harness.js';
import { startShop } from '../support/shop.js';

const shop = await startShop();
afterAll(shop.close);
const { http, pglite, app, owner, staff } = shop;

type Sent = { to: string[]; subject: string; html: string; headers?: Record<string, string> };
let mail: ReturnType<typeof mockFetch>;
const sent = (): Sent[] =>
  mail.calls.filter((c) => c.url.includes('api.resend.com')).map((c) => c.body as Sent);
beforeEach(() => {
  mail = mockFetch({ 'api.resend.com': () => ({ id: 'mail' }) });
});
afterEach(() => {
  mail.restore();
  delete process.env.EMAIL_SIGNUP;
  delete process.env.MAILING_LIST_DAILY_CONFIRMS;
});

const version = async () =>
  (await http.get('/mailing-list').expect(200)).body.consent.version as string;
/** Asks to join from the footer, expecting `status`. */
const join = async (email: string, extra: Record<string, unknown> = {}, status = 200) =>
  http
    .post('/mailing-list')
    .send({ email, source: 'footer', consentVersion: await version(), ...extra })
    .expect(status);
/** The confirmation link's token from an email. */
const confirmToken = (html: string) => /\/email\/confirm\?token=([A-Za-z0-9_-]+)/.exec(html)![1];
/** The unsubscribe link's token from an email. */
const stopToken = (html: string) => /\/mailing-list\/stop\?token=([0-9a-f-]{36})/.exec(html)![1];
const row = async (email: string) =>
  (
    await pglite.query<Record<string, unknown>>(
      'select * from public.mailing_list where email = $1',
      [email],
    )
  ).rows;
const csv = async () =>
  (await http.get('/admin/mailing-list/export').set('Authorization', owner.auth).expect(200)).text;

describe('the email list (double opt-in)', () => {
  it('shows the words of consent: what is sent, by whom, how to reach the shop, and that unsubscribing is always possible', async () => {
    const body = (await http.get('/mailing-list').expect(200)).body;
    expect(body.enabled).toBe(true);
    expect(body.consent.version).toMatch(/^v1\.[0-9a-f]{8}$/);
    expect(body.consent.text).toContain('new arrivals, restocks and sales');
    expect(body.consent.text).toContain('Spin Hobby');
    expect(body.consent.text).toContain('info@spinhobby.com');
    expect(body.consent.text).toContain('unsubscribe at any time');
  });

  it('asking to join sends one confirmation email and puts nobody on the list', async () => {
    const res = await join('Hana@Example.com', { firstName: 'Hana' });
    expect(res.body).toEqual({ success: true, status: 'check-inbox' });
    const emails = sent();
    expect(emails).toHaveLength(1);
    expect(emails[0].to).toEqual(['hana@example.com']);
    expect(emails[0].subject).toBe('Confirm your Spin Hobby email sign-up');
    // nothing typed into the form but the address goes into this email (it reaches whatever address was typed)
    expect(emails[0].html).toContain('<p>Hi,</p>');
    expect(emails[0].html).not.toContain('Hana');
    expect(emails[0].html).toMatch(/\/email\/confirm\?token=/);
    // the confirmation already carries the unsubscribe link, the mail app's own button and who sent it
    expect(emails[0].html).toMatch(/\/mailing-list\/stop\?token=[0-9a-f-]{36}/);
    expect(emails[0].headers?.['List-Unsubscribe']).toMatch(/\/mailing-list\/stop\?token=/);
    expect(emails[0].headers?.['List-Unsubscribe-Post']).toBe('List-Unsubscribe=One-Click');
    expect(emails[0].html).toContain('Spin Hobby, Canada');

    const [r] = await row('hana@example.com');
    expect(r.status).toBe('pending');
    expect(r.confirmed_at).toBeNull();
    // the link's secret itself is never stored
    expect(String(r.confirm_hash)).not.toBe(confirmToken(emails[0].html));
    const counts = (
      await http.get('/admin/mailing-list').set('Authorization', owner.auth).expect(200)
    ).body;
    expect(counts).toMatchObject({ confirmed: 0, pending: 1, unsubscribed: 0 });
    expect(await csv()).not.toContain('hana@example.com');
  });

  it('keeps the record of consent: when, where the form was shown and the exact words, by version', async () => {
    await join('rec@example.com', { source: 'home' });
    const terms = (await http.get('/mailing-list').expect(200)).body;
    const [r] = await row('rec@example.com');
    expect(r.source).toBe('home');
    expect(r.consent_version).toBe(terms.consent.version);
    expect(r.consent_text).toBe(terms.consent.text);
    expect(Date.now() - new Date(String(r.requested_at)).getTime()).toBeLessThan(60_000);
    await http
      .post('/mailing-list/confirm')
      .send({ token: confirmToken(sent()[0].html) })
      .expect(200);
    const [after] = await row('rec@example.com');
    expect(after.confirmed_at).not.toBeNull();
    expect(after.consent_text).toBe(terms.consent.text);
  });

  it('the link confirms once, then sends a welcome email with the unsubscribe link', async () => {
    await join('once@example.com', { firstName: 'Aiko' });
    const token = confirmToken(sent()[0].html);
    expect((await http.post('/mailing-list/confirm').send({ token }).expect(200)).body).toEqual({
      success: true,
      status: 'confirmed',
    });
    const welcome = sent()[1];
    expect(welcome.subject).toBe("You're on the Spin Hobby list");
    expect(welcome.html).toContain('Thanks, Aiko!');
    expect(welcome.html).toMatch(/\/mailing-list\/stop\?token=[0-9a-f-]{36}/);
    expect(welcome.headers?.['List-Unsubscribe-Post']).toBe('List-Unsubscribe=One-Click');
    expect(welcome.html).toContain('Spin Hobby, Canada');
    const again = await http.post('/mailing-list/confirm').send({ token }).expect(410);
    expect(again.body.code).toBe('LINK_EXPIRED');
    expect((await row('once@example.com'))[0].status).toBe('confirmed');
    expect(await csv()).toContain('"once@example.com"');
  });

  it('the link expires', async () => {
    await join('late@example.com');
    const token = confirmToken(sent()[0].html);
    await pglite.query(
      `update public.mailing_list set confirm_expires_at = now() - interval '1 minute' where email = 'late@example.com'`,
    );
    await http.post('/mailing-list/confirm').send({ token }).expect(410);
    expect((await row('late@example.com'))[0].status).toBe('pending');
    await http.post('/mailing-list/confirm').send({ token: 'not-a-token' }).expect(410);
  });

  it('a known address gets the same answer, and never a second row', async () => {
    const first = await join('twice@example.com');
    const oldToken = confirmToken(sent()[0].html);
    const second = await join('twice@example.com', { firstName: 'Mei' });
    expect(second.body).toEqual(first.body);
    expect(await row('twice@example.com')).toHaveLength(1);
    // the newer link replaces the older one
    await http.post('/mailing-list/confirm').send({ token: oldToken }).expect(410);
    await http
      .post('/mailing-list/confirm')
      .send({ token: confirmToken(sent()[1].html) })
      .expect(200);

    // already on the list: the same answer, and no email at all
    const before = sent().length;
    const third = await join('twice@example.com');
    expect(third.body).toEqual(first.body);
    expect(sent()).toHaveLength(before);
    expect(await row('twice@example.com')).toHaveLength(1);
    expect((await row('twice@example.com'))[0].status).toBe('confirmed');
  });

  it('unsubscribing takes them off the list, and joining again needs confirming again', async () => {
    await join('leave@example.com');
    await http
      .post('/mailing-list/confirm')
      .send({ token: confirmToken(sent()[0].html) })
      .expect(200);
    const stop = stopToken(sent()[1].html);

    // the link opened in a browser: a page on the API that asks first (a mail scanner opening it unsubscribes no one)
    const page = await http.get(`/mailing-list/stop?token=${stop}`).expect(200);
    expect(page.headers['content-type']).toMatch(/^text\/html/);
    expect(page.text).toContain('Unsubscribe from Spin Hobby news?');
    expect(page.text).toContain(`?token=${stop}&amp;confirm=1`);
    expect((await row('leave@example.com'))[0].status).toBe('confirmed');

    // one click (the mail app's own Unsubscribe button)
    expect((await http.post(`/mailing-list/stop?token=${stop}`).expect(200)).body.status).toBe(
      'unsubscribed',
    );
    await http.post(`/mailing-list/stop?token=${stop}`).expect(200); // a second click is not an error
    await http.post('/mailing-list/stop?token=00000000-0000-4000-8000-000000000000').expect(404);
    const [r] = await row('leave@example.com');
    expect(r.status).toBe('unsubscribed');
    expect(r.unsubscribed_at).not.toBeNull();
    expect(await csv()).not.toContain('leave@example.com');
    // the win-back email stops for them too
    const stops = await pglite.query(
      `select 1 from public.marketing_stops where email = 'leave@example.com'`,
    );
    expect(stops.rows).toHaveLength(1);

    // joining again: pending until the new link is used
    await join('leave@example.com');
    expect(sent()).toHaveLength(3);
    expect((await row('leave@example.com'))[0].status).toBe('pending');
    expect(await csv()).not.toContain('leave@example.com');
    await http
      .post('/mailing-list/confirm')
      .send({ token: confirmToken(sent()[2].html) })
      .expect(200);
    expect(await csv()).toContain('leave@example.com');
    expect(stopToken(sent()[3].html)).toBe(stop); // an old email's link still works
  });

  it("the unsubscribe page's button unsubscribes, and works without the website", async () => {
    await join('page@example.com');
    await http
      .post('/mailing-list/confirm')
      .send({ token: confirmToken(sent()[0].html) })
      .expect(200);
    const stop = stopToken(sent()[1].html);
    const done = await http.get(`/mailing-list/stop?token=${stop}&confirm=1`).expect(200);
    expect(done.text).toContain('<h1>You&#039;re unsubscribed</h1>');
    expect((await row('page@example.com'))[0].status).toBe('unsubscribed');
    await http.get(`/mailing-list/stop?token=${stop}&confirm=1`).expect(200); // again: not an error

    // an unknown or broken link says how else to leave the list
    const unknown = await http
      .get('/mailing-list/stop?token=00000000-0000-4000-8000-000000000000&confirm=1')
      .expect(404);
    expect(unknown.text).toContain('take you off the list');
    expect(unknown.text).toContain('mailto:');
    await http.get('/mailing-list/stop?token=nope').expect(400);
  });

  it('a pending sign-up can be unsubscribed from the confirmation email, and its link then stops working', async () => {
    await join('nope@example.com');
    const { html } = sent()[0];
    await http.post(`/mailing-list/stop?token=${stopToken(html)}`).expect(200);
    await http
      .post('/mailing-list/confirm')
      .send({ token: confirmToken(html) })
      .expect(410);
    expect((await row('nope@example.com'))[0].status).toBe('unsubscribed');
  });

  it('records which footer a sign-up came from: the shop pages or the plain content pages', async () => {
    await join('shop-footer@example.com', { source: 'footer' });
    await join('page-footer@example.com', { source: 'content-page' });
    expect((await row('shop-footer@example.com'))[0].source).toBe('footer');
    expect((await row('page-footer@example.com'))[0].source).toBe('content-page');
  });

  it('checks what it is sent', async () => {
    // the form tells a refused address from any other refusal by the code, never by the words
    for (const email of ['not-an-email', ''])
      expect((await join(email, {}, 400)).body.code).toBe('EMAIL_INVALID');
    expect((await join('src@example.com', { source: 'somewhere' }, 400)).body).not.toHaveProperty(
      'code',
    );
    await join('ver@example.com', { consentVersion: 'v0.old' }, 409);
    await join('long@example.com', { firstName: 'x'.repeat(61) }, 400);
    expect((await join('obj@example.com', { firstName: { a: 1 } }, 400)).body.error).toBe(
      'First name must be text.',
    );
    expect(sent()).toHaveLength(0);
  });

  it('sends one address at most 3 confirmation emails a day, with the same answer each time', async () => {
    const answers = [];
    for (let i = 0; i < 5; i++) answers.push((await join('flood@example.com')).body);
    expect(new Set(answers.map((a) => JSON.stringify(a))).size).toBe(1);
    expect(sent()).toHaveLength(3);
  });

  it("sends nothing when the form's hidden field is filled in (a bot), with the same answer", async () => {
    const res = await join('bot@example.com', { website: 'http://spam.example' });
    expect(res.body).toEqual({ success: true, status: 'check-inbox' });
    expect(sent()).toHaveLength(0);
    expect(await row('bot@example.com')).toHaveLength(0);
  });

  it('sends at most MAILING_LIST_DAILY_CONFIRMS confirmation emails a day in all, with the same answer past it', async () => {
    const service = app.get<MailingListService, { allConfirms: RateLimiter }>(MailingListService);
    service.allConfirms.reset();
    process.env.MAILING_LIST_DAILY_CONFIRMS = '2';
    try {
      const answers = [];
      for (let i = 0; i < 4; i++) answers.push((await join(`cap${i}@example.com`)).body);
      expect(new Set(answers.map((a) => JSON.stringify(a))).size).toBe(1);
      expect(sent()).toHaveLength(2);
    } finally {
      service.allConfirms.reset();
    }
  });

  it("waits behind order emails and sign-in codes near Resend's limit (sent as news)", async () => {
    process.env.RESEND_DAILY_LIMIT = '10';
    await pglite.query(
      `insert into public.email_usage (day, sent) values ((now() at time zone 'utc')::date, 8)
       on conflict (day) do update set sent = 8`,
    );
    try {
      expect((await join('queued@example.com')).body.status).toBe('check-inbox');
      expect(sent()).toHaveLength(0);
      const queued = await pglite.query<{ kind: string }>(
        `select kind from public.email_queue where to_email = 'queued@example.com' and sent_at is null`,
      );
      expect(queued.rows).toEqual([{ kind: 'news' }]);
    } finally {
      delete process.env.RESEND_DAILY_LIMIT;
      await pglite.query('delete from public.email_usage');
      await pglite.query(`delete from public.email_queue where to_email = 'queued@example.com'`);
    }
  });

  it('limits how often one sender may ask', async () => {
    process.env.THROTTLE_DISABLED = 'false';
    app.get(RateLimitGuard).reset();
    try {
      const v = await version();
      for (let i = 0; i < 5; i++)
        await http
          .post('/mailing-list')
          .send({ email: `sender${i}@example.com`, source: 'footer', consentVersion: v })
          .expect(200);
      const res = await http
        .post('/mailing-list')
        .send({ email: 'sender5@example.com', source: 'footer', consentVersion: v })
        .expect(429);
      expect(res.body.code).toBe('RATE_LIMITED');
    } finally {
      process.env.THROTTLE_DISABLED = 'true';
      app.get(RateLimitGuard).reset();
    }
  });

  it('when the confirmation cannot be sent: an error on the live site, the links in the log on this computer', async () => {
    mail.restore();
    mail = mockFetch({ 'api.resend.com': () => new Response('{}', { status: 500 }) });
    // here (not the live site): the same answer, and the links are logged for local testing
    await join('local@example.com');
    expect((await row('local@example.com'))[0].status).toBe('pending');
    // on the live site the shopper is told it failed, so they can try again
    const before = process.env.NODE_ENV;
    Object.assign(process.env, { NODE_ENV: 'production', EMAIL_SIGNUP: 'on' });
    try {
      const res = await join('live@example.com', {}, 503);
      expect(res.body.code).toBe('EMAIL_FAILED');
    } finally {
      process.env.NODE_ENV = before;
    }
  });

  it('refuses to join while the server switch is off, and says so to the website', async () => {
    const v = await version();
    process.env.EMAIL_SIGNUP = 'off';
    expect((await http.get('/mailing-list').expect(200)).body.enabled).toBe(false);
    const res = await http
      .post('/mailing-list')
      .send({ email: 'off@example.com', source: 'footer', consentVersion: v })
      .expect(503);
    expect(res.body.code).toBe('EMAIL_SIGNUP_OFF');
    expect(await row('off@example.com')).toHaveLength(0);
    expect(sent()).toHaveLength(0);
  });
});

describe("the owner's count and export", () => {
  it('counts by status and by where the form was shown', async () => {
    const body = (
      await http.get('/admin/mailing-list').set('Authorization', owner.auth).expect(200)
    ).body;
    const total = await pglite.query<{ status: string; n: number }>(
      'select status, count(*)::int as n from public.mailing_list group by status',
    );
    for (const { status, n } of total.rows) expect(body[status]).toBe(n);
    expect(body.bySource.find((s: { source: string }) => s.source === 'home')).toMatchObject({
      confirmed: 1,
    });
    expect(
      body.bySource.find((s: { source: string }) => s.source === 'footer').confirmed,
    ).toBeGreaterThan(0);
  });

  it('exports confirmed subscribers only, as CSV a spreadsheet cannot run', async () => {
    await join('formula@example.com', { firstName: '=HYPERLINK("x")' });
    await http
      .post('/mailing-list/confirm')
      .send({ token: confirmToken(sent()[0].html) })
      .expect(200);
    const res = await http
      .get('/admin/mailing-list/export')
      .set('Authorization', owner.auth)
      .expect(200);
    expect(res.headers['content-type']).toMatch(/^text\/csv/);
    expect(res.headers['content-disposition']).toContain('attachment');
    const lines = res.text.trim().split('\r\n');
    expect(lines[0]).toBe(
      'email,first_name,source,asked_at,confirmed_at,consent_version,consent_text,unsubscribe_url',
    );
    const confirmed = await pglite.query(
      `select 1 from public.mailing_list where status = 'confirmed'`,
    );
    expect(lines).toHaveLength(confirmed.rows.length + 1);
    expect(res.text).not.toContain('nope@example.com');
    expect(res.text).not.toContain('flood@example.com');
    expect(res.text).toContain(`"'=HYPERLINK(""x"")"`);
    expect(res.text).toMatch(/\/mailing-list\/stop\?token=[0-9a-f-]{36}/);
  });

  it('staff and shoppers cannot read either', async () => {
    await http.get('/admin/mailing-list').set('Authorization', staff.auth).expect(403);
    await http.get('/admin/mailing-list/export').set('Authorization', staff.auth).expect(403);
    await http
      .get('/admin/mailing-list/export')
      .set('Authorization', shop.shopper.auth)
      .expect(403);
    await http.get('/admin/mailing-list').expect(401);
    await http.get('/admin/mailing-list/export').expect(401);
  });
});
