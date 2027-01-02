import { afterAll, describe, expect, it } from 'vitest';
import { RateLimitGuard } from '../../src/common/guards/rate-limit.guard.js';
import { HEARD_FROM } from '../../src/modules/gleamshelf-updates/dto/usage.dto.js';
import { startShop } from '../support/shop.js';

const PUBLISH = 'publish-key-for-the-tests-0123456789';
process.env.GLEAMSHELF_PUBLISH_KEY = PUBLISH;
const shop = await startShop();
afterAll(() => shop.close());
const { http, owner, staff, shopper, pglite } = shop;
const asUs = { 'x-gleamshelf-publish-key': PUBLISH };

const DAY = 86_400_000;
/** The Monday of the week `weeksAgo` weeks before this one, as YYYY-MM-DD. */
const monday = (weeksAgo = 0) => {
  const now = new Date();
  const d = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate());
  const back = (new Date(d).getUTCDay() + 6) % 7;
  return new Date(d - back * DAY - weeksAgo * 7 * DAY).toISOString().slice(0, 10);
};
const week = (over: Record<string, unknown> = {}) => ({
  week: monday(),
  appVersion: '2026.12.04.1200-abc1234',
  listings: 12,
  photos: 40,
  draftsSent: 9,
  models: 1,
  medianSecondsPerListing: 95,
  ...over,
});

const newKey = async (name: string) =>
  (await http.post('/gleamshelf/updates/keys').set(asUs).send({ shop: name }).expect(201)).body
    .key as string;
const keyA = await newKey('Spin Hobby');
const keyB = await newKey('Corner Cards');
const app = (key: string) => ({ Authorization: `Bearer ${key}` });

const signup = (over: Record<string, unknown> = {}) => ({
  email: 'Owner@Corner-Cards.example',
  shopName: 'Corner Cards',
  sells: 'Trading cards and keychains',
  computer: 'windows',
  news: true,
  ...over,
});

describe('Weekly counts from Gleamshelf apps', () => {
  it('takes a week only with a real, unrevoked key', async () => {
    await http.post('/gleamshelf/updates/usage').send(week()).expect(401);
    await http.post('/gleamshelf/updates/usage').set(app('gsu_wrong')).send(week()).expect(401);
    await http
      .post('/gleamshelf/updates/usage')
      .set(app(owner.auth.slice(7)))
      .send(week())
      .expect(401);
  });

  it('refuses anything that is not a count, or a week that is not a recent Monday', async () => {
    const bad = [
      { listings: -1 },
      { listings: 1.5 },
      { listings: '12' },
      { photos: 500_001 },
      { models: null },
      { medianSecondsPerListing: 86_401 },
      { draftsSent: undefined },
      { week: '2026-12-01' }, // a Tuesday
      { week: '2026-02-30' },
      { week: 'last week' },
      { week: monday(60) }, // more than a year ago
      { week: monday(-3) }, // weeks ahead
      { appVersion: 'Gleamshelf for Spin Hobby' },
      { appVersion: '' },
    ];
    for (const over of bad) {
      const res = await http.post('/gleamshelf/updates/usage').set(app(keyA)).send(week(over));
      expect(res.status, JSON.stringify(over)).toBe(400);
    }
    expect((await pglite.query('select * from public.gleamshelf_usage_reports')).rows).toEqual([]);
  });

  it('keeps one row per shop per week: a later report for the same week replaces it', async () => {
    const res = await http.post('/gleamshelf/updates/usage').set(app(keyA)).send(week());
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ saved: true, week: monday() });
    await http
      .post('/gleamshelf/updates/usage')
      .set(app(keyA))
      .send(week({ listings: 15, photos: 50, note: 'a title that must not be kept' }))
      .expect(200);
    const rows = await pglite.query<Record<string, unknown>>(
      'select listings, photos from public.gleamshelf_usage_reports',
    );
    expect(rows.rows).toEqual([{ listings: 15, photos: 50 }]);
    const columns = await pglite.query<{ column_name: string }>(
      "select column_name from information_schema.columns where table_name = 'gleamshelf_usage_reports'",
    );
    expect(columns.rows.map((c) => c.column_name)).not.toContain('note');
  });

  it('gives the owner, and only the owner, the shops and totals per week', async () => {
    await http
      .post('/gleamshelf/updates/usage')
      .set(app(keyB))
      .send(
        week({ listings: 3, photos: 6, draftsSent: 0, models: 0, medianSecondsPerListing: 205 }),
      )
      .expect(200);
    await http
      .post('/gleamshelf/updates/usage')
      .set(app(keyB))
      .send(week({ week: monday(1), listings: 0, photos: 2, medianSecondsPerListing: null }))
      .expect(200);

    await http.get('/gleamshelf/updates/usage').expect(401);
    await http.get('/gleamshelf/updates/usage').set('Authorization', shopper.auth).expect(403);
    await http.get('/gleamshelf/updates/usage').set('Authorization', staff.auth).expect(403);
    await http.get('/gleamshelf/updates/usage').set(app(keyA)).expect(401);
    const res = await http
      .get('/gleamshelf/updates/usage')
      .set('Authorization', owner.auth)
      .expect(200);
    expect(res.body).toEqual([
      {
        week: monday(),
        shops: 2,
        shopNames: ['Corner Cards', 'Spin Hobby'],
        listings: 18,
        photos: 56,
        draftsSent: 9,
        models: 1,
        medianSecondsPerListing: 150,
      },
      {
        week: monday(1),
        shops: 1,
        shopNames: ['Corner Cards'],
        listings: 0,
        photos: 2,
        draftsSent: 9,
        models: 1,
        medianSecondsPerListing: null,
      },
    ]);
    const one = await http
      .get('/gleamshelf/updates/usage?weeks=1')
      .set('Authorization', owner.auth)
      .expect(200);
    expect(one.body).toHaveLength(1);
  });

  it('stops taking reports from a revoked key', async () => {
    const keys = (await http.get('/gleamshelf/updates/keys').set(asUs)).body as {
      id: string;
      shop: string;
    }[];
    const corner = keys.find((k) => k.shop === 'Corner Cards')!;
    await http.delete(`/gleamshelf/updates/keys/${corner.id}`).set(asUs).expect(200);
    await http.post('/gleamshelf/updates/usage').set(app(keyB)).send(week()).expect(401);
  });
});

describe('Sign-ups from gleamshelf.com', () => {
  it('keeps a sign-up that asked for news with the words of the news box, and sends no email', async () => {
    const res = await http.post('/gleamshelf/signups').send(signup()).expect(200);
    expect(res.body).toEqual({ saved: true });
    const rows = await pglite.query<Record<string, unknown>>(
      'select email, shop_name, sells, computer, news, consent_text from public.gleamshelf_signups',
    );
    expect(rows.rows).toEqual([
      {
        email: 'owner@corner-cards.example',
        shop_name: 'Corner Cards',
        sells: 'Trading cards and keychains',
        computer: 'windows',
        news: true,
        consent_text: 'Also email me news about Gleamshelf. You can stop any time.',
      },
    ]);
    const mail = await pglite.query('select * from public.email_queue');
    expect(mail.rows).toEqual([]);
  });

  it('keeps the Japanese words for a sign-up from the Japanese form', async () => {
    await http
      .post('/gleamshelf/signups')
      .send(signup({ email: 'owner@mise.example', shopName: '店', lang: 'ja' }))
      .expect(200);
    const rows = await pglite.query<Record<string, unknown>>(
      "select consent_text from public.gleamshelf_signups where email = 'owner@mise.example'",
    );
    expect(rows.rows).toEqual([
      {
        consent_text: 'Gleamshelf のお知らせもメールで受け取る。いつでも止められます。',
      },
    ]);
    await pglite.query("delete from public.gleamshelf_signups where email = 'owner@mise.example'");
  });

  it('takes a sign-up for the download alone: news false, no consent words, the same answer', async () => {
    const words = async (email: string) =>
      (
        await pglite.query<Record<string, unknown>>(
          'select news, consent_text from public.gleamshelf_signups where email = $1',
          [email],
        )
      ).rows;
    for (const over of [{ news: undefined }, { news: false }, { news: null }]) {
      const res = await http
        .post('/gleamshelf/signups')
        .send(signup({ email: 'download@only.example', ...over }))
        .expect(200);
      expect(res.body, JSON.stringify(over)).toEqual({ saved: true });
      expect(await words('download@only.example')).toEqual([{ news: false, consent_text: null }]);
    }
    // a form from before this, still sending the old box, is not taken as asking for news
    await http
      .post('/gleamshelf/signups')
      .send(signup({ email: 'download@only.example', news: undefined, consent: true }))
      .expect(200);
    expect(await words('download@only.example')).toEqual([{ news: false, consent_text: null }]);
    // signing up again with news keeps the words; without it again forgets them
    await http
      .post('/gleamshelf/signups')
      .send(signup({ email: 'download@only.example', lang: 'ja' }))
      .expect(200);
    expect(await words('download@only.example')).toEqual([
      {
        news: true,
        consent_text: 'Gleamshelf のお知らせもメールで受け取る。いつでも止められます。',
      },
    ]);
    await http
      .post('/gleamshelf/signups')
      .send(signup({ email: 'download@only.example', news: false }))
      .expect(200);
    expect(await words('download@only.example')).toEqual([{ news: false, consent_text: null }]);
    // the table keeps words exactly when there is news
    await expect(
      pglite.query(
        "update public.gleamshelf_signups set consent_text = null, news = true where email = 'download@only.example'",
      ),
    ).rejects.toThrow(/gleamshelf_signups_news_words/);
    await pglite.query(
      "delete from public.gleamshelf_signups where email = 'download@only.example'",
    );
  });

  it('keeps how they heard about Gleamshelf when they say, and only a new answer replaces it', async () => {
    const email = 'heard@shop.example';
    const send = (heardFrom?: unknown) =>
      http.post('/gleamshelf/signups').send(signup({ email, heardFrom }));
    const listed = async () => {
      const res = await http.get('/gleamshelf/signups').set('Authorization', owner.auth);
      return (res.body as { email: string; heardFrom: string | null }[]).find(
        (s) => s.email === email,
      )!.heardFrom;
    };
    for (const blank of [undefined, null, '', '  ']) {
      expect((await send(blank).expect(200)).body).toEqual({ saved: true });
      expect(await listed(), JSON.stringify(blank)).toBeNull();
    }
    for (const word of HEARD_FROM) {
      await send(word).expect(200);
      expect(await listed()).toBe(word);
    }
    for (const blank of [undefined, null, '']) {
      await send(blank).expect(200);
      expect(await listed(), JSON.stringify(blank)).toBe('other');
    }
    for (const bad of ['a podcast', 'Search', 5, ['search'], { search: true }]) {
      const res = await send(bad);
      expect(res.status, JSON.stringify(bad)).toBe(400);
      expect(res.body.error).toBe(
        'Choose one of the listed answers to how you heard about Gleamshelf, or leave it out.',
      );
    }
    expect(await listed()).toBe('other');
    // the table refuses a word the form does not have, whatever wrote it
    await expect(
      pglite.query('update public.gleamshelf_signups set heard_from = $1 where email = $2', [
        'a podcast',
        email,
      ]),
    ).rejects.toThrow(/heard_from/);
    await pglite.query('delete from public.gleamshelf_signups where email = $1', [email]);
  });

  it('replaces a sign-up from the same address instead of adding another', async () => {
    await http
      .post('/gleamshelf/signups')
      .send(
        signup({
          email: 'owner@corner-cards.example',
          computer: 'both',
          shopName: 'Corner Cards & Co',
        }),
      )
      .expect(200);
    const rows = await pglite.query<Record<string, unknown>>(
      'select shop_name, computer from public.gleamshelf_signups',
    );
    expect(rows.rows).toEqual([{ shop_name: 'Corner Cards & Co', computer: 'both' }]);
  });

  it('refuses a news answer that is not true or false, a bad address, an unknown computer or overlong text', async () => {
    const bad = [
      { news: 'true' },
      { news: 1 },
      { email: 'not an address' },
      { computer: 'linux' },
      { lang: 'fr' },
      { lang: 'constructor' },
      { shopName: '' },
      { shopName: 'x'.repeat(121) },
      { sells: 'x'.repeat(201) },
    ];
    for (const over of bad) {
      const res = await http
        .post('/gleamshelf/signups')
        .send(signup({ email: 'new@shop.example', ...over }));
      expect(res.status, JSON.stringify(over)).toBe(400);
    }
    const count = await pglite.query<{ n: number }>(
      'select count(*)::int as n from public.gleamshelf_signups',
    );
    expect(count.rows[0].n).toBe(1);
  });

  it('lets only the owner read the list', async () => {
    await http.get('/gleamshelf/signups').expect(401);
    await http.get('/gleamshelf/signups').set('Authorization', shopper.auth).expect(403);
    await http.get('/gleamshelf/signups').set('Authorization', staff.auth).expect(403);
    const res = await http.get('/gleamshelf/signups').set('Authorization', owner.auth).expect(200);
    expect(res.body).toEqual([
      expect.objectContaining({
        email: 'owner@corner-cards.example',
        shopName: 'Corner Cards & Co',
        computer: 'both',
        news: true,
        consentText: 'Also email me news about Gleamshelf. You can stop any time.',
        heardFrom: null,
      }),
    ]);
  });

  describe('when someone writes in to stop news or to be deleted', () => {
    const UNKNOWN = '00000000-0000-4000-8000-000000000000';
    const as = (who: { auth: string }) => ({ Authorization: who.auth });
    const rows = async () =>
      (
        await pglite.query<{ id: string; email: string }>(
          'select * from public.gleamshelf_signups order by email',
        )
      ).rows;
    /** Another shop's sign-up with news, beside the one from Corner Cards that must stay as it is. */
    const newSignup = async () => {
      await http
        .post('/gleamshelf/signups')
        .send(signup({ email: 'leaving@shop.example', shopName: 'Leaving Shop' }))
        .expect(200);
      return (await rows()).find((r) => r.email === 'leaving@shop.example')!;
    };

    it('lets only the owner do either', async () => {
      const { id } = await newSignup();
      const before = await rows();
      const calls = [
        () => http.post(`/gleamshelf/signups/${id}/stop-news`),
        () => http.delete(`/gleamshelf/signups/${id}`),
      ];
      for (const call of calls) {
        await call().expect(401);
        await call().set(as(shopper)).expect(403);
        await call().set(as(staff)).expect(403);
        // the sign-up form's own site may post the form, not manage the list
        await call().set(as(owner)).set({ Origin: 'https://gleamshelf.com' }).expect(403);
      }
      expect(await rows()).toEqual(before);
    });

    it('stops news for one sign-up: no news, no consent words, the rest of the row kept', async () => {
      const leaving = await newSignup();
      const others = (await rows()).filter((r) => r.id !== leaving.id);
      const stop = () =>
        http.post(`/gleamshelf/signups/${leaving.id}/stop-news`).set(as(owner)).expect(200);
      expect((await stop()).body).toEqual({ stopped: true });
      const after = await rows();
      expect(after.find((r) => r.id === leaving.id)).toEqual({
        ...leaving,
        news: false,
        consent_text: null,
      });
      expect(after.filter((r) => r.id !== leaving.id)).toEqual(others);
      // asking twice is not an error
      await stop();
      expect(await rows()).toEqual(after);
    });

    it('deletes one sign-up for good, and that address may sign up again', async () => {
      const leaving = await newSignup();
      const others = (await rows()).filter((r) => r.id !== leaving.id);
      const remove = () => http.delete(`/gleamshelf/signups/${leaving.id}`).set(as(owner));
      expect((await remove().expect(200)).body).toEqual({ deleted: true });
      expect(await rows()).toEqual(others);
      await remove().expect(404);

      const again = await newSignup();
      expect(again.id).not.toBe(leaving.id);
      await http.delete(`/gleamshelf/signups/${again.id}`).set(as(owner)).expect(200);
    });

    it('answers 404 for a sign-up that is not there and 400 for a malformed id, and sends no email', async () => {
      const before = await rows();
      await http.post(`/gleamshelf/signups/${UNKNOWN}/stop-news`).set(as(owner)).expect(404);
      await http.delete(`/gleamshelf/signups/${UNKNOWN}`).set(as(owner)).expect(404);
      await http.post('/gleamshelf/signups/not-an-id/stop-news').set(as(owner)).expect(400);
      await http.delete('/gleamshelf/signups/not-an-id').set(as(owner)).expect(400);
      expect(await rows()).toEqual(before);
      expect((await pglite.query('select * from public.email_queue')).rows).toEqual([]);
    });
  });

  it('answers gleamshelf.com on the sign-up form only', async () => {
    const site = { Origin: 'https://gleamshelf.com' };
    const ok = await http.post('/gleamshelf/signups').set(site).send(signup()).expect(200);
    expect(ok.headers['access-control-allow-origin']).toBe('https://gleamshelf.com');
    const preflight = await http
      .options('/gleamshelf/signups')
      .set({ ...site, 'Access-Control-Request-Method': 'POST' });
    expect(preflight.status).toBe(204);
    await http.get('/products').set(site).expect(403);
    await http.get('/gleamshelf/updates/usage').set(site).expect(403);
    await http
      .post('/gleamshelf/signups')
      .set({ Origin: 'https://evil.example' })
      .send(signup())
      .expect(403);
  });

  it('limits sign-ups to 5 an hour per address', async () => {
    const guard = shop.app.get(RateLimitGuard);
    process.env.THROTTLE_DISABLED = 'false';
    guard.reset();
    try {
      for (let i = 0; i < 5; i++)
        await http
          .post('/gleamshelf/signups')
          .send(signup({ email: `shop${i}@example.com` }))
          .expect(200);
      await http
        .post('/gleamshelf/signups')
        .send(signup({ email: 'shop6@example.com' }))
        .expect(429);
    } finally {
      process.env.THROTTLE_DISABLED = 'true';
      guard.reset();
    }
  });
});
