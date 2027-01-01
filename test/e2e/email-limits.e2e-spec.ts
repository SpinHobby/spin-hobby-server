import { afterAll, afterEach, describe, expect, it } from 'vitest';
import { EmailService } from '../../src/integrations/email/email.service.js';
import { mockFetch, signUp } from '../support/harness.js';
import { startShop } from '../support/shop.js';

const shop = await startShop();
afterAll(shop.close);
const { http, pglite, owner, app } = shop;
const email = app.get(EmailService);

afterEach(async () => {
  delete process.env.RESEND_DAILY_LIMIT;
  delete process.env.RESEND_MONTHLY_LIMIT;
  process.env.RESEND_DAILY_LIMIT = '0';
  process.env.RESEND_MONTHLY_LIMIT = '0';
  await pglite.query('delete from public.email_usage');
  await pglite.query('delete from public.email_queue');
});

/** Pretends `n` emails already went out today. */
const sentToday = (n: number) =>
  pglite.query(
    `insert into public.email_usage (day, sent) values ((now() at time zone 'utc')::date, $1)
     on conflict (day) do update set sent = excluded.sent`,
    [n],
  );

describe("Resend's plan limits", () => {
  it('counts what it sends and shows it to staff', async () => {
    process.env.RESEND_DAILY_LIMIT = '100';
    process.env.RESEND_MONTHLY_LIMIT = '3000';
    const mail = mockFetch({ 'api.resend.com': () => ({ id: 'e' }) });
    try {
      expect(await email.send('fan@gmail.com', 'Your order', '<p>x</p>', 'order')).toBe(true);
    } finally {
      mail.restore();
    }
    await http.get('/admin/email-usage').expect(401);
    const res = await http.get('/admin/email-usage').set('Authorization', owner.auth).expect(200);
    expect(res.body).toMatchObject({
      transport: 'resend',
      today: 1,
      month: 1,
      dailyLimit: 100,
      monthlyLimit: 3000,
      waiting: { total: 0 },
    });
  });

  it('holds news back first, keeps codes and orders going, and sends the waiting ones after the reset', async () => {
    process.env.RESEND_DAILY_LIMIT = '10';
    await sentToday(8); // news stops at 80% (8 of 10); codes and orders still have 2
    const mail = mockFetch({ 'api.resend.com': () => ({ id: 'e' }) });
    try {
      expect(await email.deliver('a@gmail.com', 'Back in stock', '<p>x</p>', 'news')).toBe(
        'queued',
      );
      expect(await email.deliver('b@gmail.com', 'Your order', '<p>x</p>', 'order')).toBe('sent');
      expect(await email.deliver('c@gmail.com', 'Your order', '<p>x</p>', 'order')).toBe('sent');
      expect(await email.deliver('d@gmail.com', '123456 is your code', '<p>x</p>', 'code')).toBe(
        'queued',
      );
      expect(mail.calls.filter((c) => c.url.includes('resend'))).toHaveLength(2);

      const usage = await http
        .get('/admin/email-usage')
        .set('Authorization', owner.auth)
        .expect(200);
      expect(usage.body).toMatchObject({
        today: 10,
        waiting: { total: 2, byKind: { code: 1, news: 1, order: 0, welcome: 0 } },
      });

      // nothing goes while the limit holds
      expect(await email.drain()).toBe(0);
      // a new day: the code goes before the news
      await pglite.query('delete from public.email_usage');
      mail.calls.length = 0;
      expect(await email.drain()).toBe(2);
      expect(mail.calls.map((c) => c.body.subject)).toEqual([
        '123456 is your code',
        'Back in stock',
      ]);
      const left = await pglite.query('select 1 from public.email_queue where sent_at is null');
      expect(left.rows).toHaveLength(0);
    } finally {
      mail.restore();
    }
  });

  it('keeps an email that Resend turns away (429) instead of losing it', async () => {
    process.env.RESEND_DAILY_LIMIT = '100';
    const mail = mockFetch({
      'api.resend.com': () => new Response('{"name":"daily_quota_exceeded"}', { status: 429 }),
    });
    try {
      expect(await email.deliver('e@gmail.com', 'Your order', '<p>x</p>', 'order')).toBe('queued');
    } finally {
      mail.restore();
    }
    const q = await pglite.query<{ last_error: string }>(
      'select last_error from public.email_queue where sent_at is null',
    );
    expect(q.rows).toEqual([{ last_error: 'Resend 429' }]);
  });

  const keyOf = (init: RequestInit | undefined) =>
    (init?.headers as Record<string, string>)['Idempotency-Key'];
  const queue = async () =>
    (
      await pglite.query<{ to_email: string; last_error: string | null }>(
        'select to_email, last_error from public.email_queue order by id',
      )
    ).rows;

  it.each([
    ['answers with a server error', () => new Response('down', { status: 500 })],
    [
      'does not answer',
      () => {
        throw new Error('socket hang up');
      },
    ],
  ])('keeps an order email when Resend %s, and sends it once later', async (_, fail) => {
    const keys: string[] = [];
    let down = true;
    const mail = mockFetch({
      'api.resend.com': (init) => {
        keys.push(keyOf(init));
        return down ? fail() : { id: 'e' };
      },
    });
    try {
      expect(await email.deliver('f@gmail.com', 'Your order', '<p>x</p>', 'order')).toBe('queued');
      expect(await queue()).toEqual([
        { to_email: 'f@gmail.com', last_error: expect.stringContaining('Resend') },
      ]);
      down = false;
      expect(await email.drain()).toBe(1);
      expect(await email.drain()).toBe(0);
      expect(keys).toHaveLength(2);
      expect(keys[0]).toBeTruthy();
      expect(keys[1]).toBe(keys[0]);
    } finally {
      mail.restore();
    }
  });

  it.each([
    [401, '{"name":"missing_api_key","message":"Missing API key."}'],
    [403, '{"name":"validation_error","message":"The example.com domain is not verified."}'],
  ])(
    'keeps an order email when Resend does not take email from the shop (%i), until the settings are right',
    async (status, answer) => {
      const keys: string[] = [];
      let wrong = true;
      const mail = mockFetch({
        'api.resend.com': (init) => {
          keys.push(keyOf(init));
          return wrong ? new Response(answer, { status }) : { id: 'e' };
        },
      });
      try {
        expect(await email.deliver('h@gmail.com', 'Your order', '<p>x</p>', 'order')).toBe(
          'queued',
        );
        expect(await queue()).toEqual([
          { to_email: 'h@gmail.com', last_error: expect.stringContaining(`Resend ${status}`) },
        ]);
        // other kinds, and callers that try again themselves, keep nothing
        expect(await email.deliver('h@gmail.com', 'Your code', '<p>x</p>', 'code')).toBe('failed');
        expect(
          await email.deliver('h@gmail.com', 'Alert', '<p>x</p>', 'order', { queue: false }),
        ).toBe('failed');
        expect(await queue()).toHaveLength(1);
        wrong = false;
        expect(await email.drain()).toBe(1);
        expect(keys.at(-1)).toBe(keys[0]);
      } finally {
        mail.restore();
      }
    },
  );

  it('keeps nothing when Resend refuses the email itself, for other kinds, or when the caller retries by itself', async () => {
    let status = 422;
    const mail = mockFetch({ 'api.resend.com': () => new Response('{}', { status }) });
    try {
      expect(await email.deliver('g@gmail.com', 'Your order', '<p>x</p>', 'order')).toBe('failed');
      status = 500;
      expect(await email.deliver('g@gmail.com', 'Your code', '<p>x</p>', 'code')).toBe('failed');
      expect(await email.deliver('g@gmail.com', 'News', '<p>x</p>', 'news')).toBe('failed');
      expect(
        await email.deliver('g@gmail.com', 'Alert', '<p>x</p>', 'order', { queue: false }),
      ).toBe('failed');
      expect(await queue()).toEqual([]);
    } finally {
      mail.restore();
    }
  });

  describe('sending what waits', () => {
    const waits = (to: string, set = '') =>
      pglite.query(
        `insert into public.email_queue (to_email, subject, html, kind, priority ${set && ', sending_at'})
         values ($1, 'Your order', '<p>x</p>', 'order', 1 ${set && `, ${set}`})`,
        [to],
      );
    const rows = async <T extends object>(columns: string) =>
      (await pglite.query<T>(`select ${columns} from public.email_queue order by id`)).rows;
    const to = (m: ReturnType<typeof mockFetch>) => m.calls.map((c) => c.body.to[0]);

    it('tries a lost one again after a while, with the same key', async () => {
      await waits('a@gmail.com');
      const keys: string[] = [];
      const mail = mockFetch({
        'api.resend.com': (init) => {
          keys.push(keyOf(init));
          if (keys.length === 1) throw new Error('timeout');
          return { id: 'e' };
        },
      });
      try {
        expect(await email.drain()).toBe(0);
        expect(await email.drain()).toBe(0); // not yet
        expect(keys).toHaveLength(1);
        const [row] = await rows<{ attempts: number; minutes: number }>(
          'attempts, round(extract(epoch from next_try_at - now()) / 60)::int as minutes',
        );
        expect(row).toEqual({ attempts: 1, minutes: 10 });
        await pglite.query('update public.email_queue set next_try_at = now()');
        expect(await email.drain()).toBe(1);
        expect(keys[0]).toBeTruthy();
        expect(keys[1]).toBe(keys[0]);
      } finally {
        mail.restore();
      }
    });

    it('gives up an address Resend refuses, sends the ones behind it, and tells staff', async () => {
      await waits('bad@gmail.com');
      await waits('good@gmail.com');
      const mail = mockFetch({
        'api.resend.com': (init) =>
          String(init?.body).includes('bad@')
            ? new Response('{"name":"validation_error","message":"Invalid `to` field."}', {
                status: 422,
              })
            : { id: 'e' },
      });
      try {
        expect(await email.drain()).toBe(1);
        expect(await email.drain()).toBe(0);
        expect(to(mail)).toEqual(['bad@gmail.com', 'good@gmail.com']);
      } finally {
        mail.restore();
      }
      const usage = await http
        .get('/admin/email-usage')
        .set('Authorization', owner.auth)
        .expect(200);
      expect(usage.body).toMatchObject({ waiting: { total: 0 }, failed: 1 });
    });

    it.each([401, 429])('gives up nothing and stops when Resend answers %i', async (status) => {
      await waits('a@gmail.com');
      await waits('b@gmail.com');
      let answer: () => unknown = () => new Response('{}', { status });
      const mail = mockFetch({ 'api.resend.com': () => answer() });
      try {
        expect(await email.drain()).toBe(0);
        expect(to(mail)).toEqual(['a@gmail.com']);
        expect(await rows('attempts, sending_at, next_try_at, failed_at')).toEqual(
          Array(2).fill({ attempts: 0, sending_at: null, next_try_at: null, failed_at: null }),
        );
        answer = () => ({ id: 'e' });
        expect(await email.drain()).toBe(2);
      } finally {
        mail.restore();
      }
    });

    it('leaves one another server is sending, unless that server stopped long ago', async () => {
      await waits('busy@gmail.com', 'now()');
      await waits('stale@gmail.com', "now() - interval '11 minutes'");
      const mail = mockFetch({ 'api.resend.com': () => ({ id: 'e' }) });
      try {
        expect(await email.drain()).toBe(1);
        expect(to(mail)).toEqual(['stale@gmail.com']);
      } finally {
        mail.restore();
      }
    });
  });

  it('tells a new customer their code is on its way later, and makes it last until it arrives', async () => {
    process.env.RESEND_DAILY_LIMIT = '5';
    await sentToday(5);
    const fresh = await signUp(pglite, 'queued-fan@gmail.com', undefined, { fresh: true });
    const mail = mockFetch({ 'api.resend.com': () => ({ id: 'e' }) });
    try {
      const res = await http.post('/auth/email-code').set('Authorization', fresh.auth).expect(200);
      expect(res.body).toEqual({ success: true, verified: false, sent: false, queued: true });
      expect(mail.calls.filter((c) => c.url.includes('resend'))).toHaveLength(0);
    } finally {
      mail.restore();
    }
    const code = await pglite.query<{ hours: number }>(
      `select round(extract(epoch from expires_at - now()) / 3600)::int as hours
         from public.email_codes where user_id = $1`,
      [fresh.id],
    );
    expect(code.rows[0].hours).toBe(48);
    const queued = await pglite.query<{ html: string }>(
      "select html from public.email_queue where kind = 'code'",
    );
    expect(queued.rows[0].html).toContain('It works for 2 days');
  });
});
