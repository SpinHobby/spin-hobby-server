import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { mockFetch, signUp, tokenFor } from '../support/harness.js';
import { startShop } from '../support/shop.js';

const shop = await startShop();
afterAll(shop.close);
const { http, pglite, owner, shopper } = shop;

/** Sends a code to `auth` and returns the 6 digits from the email. */
async function sendCode(auth: string) {
  const mail = mockFetch({ 'api.resend.com': () => ({ id: 'e' }) });
  try {
    const res = await http.post('/auth/email-code').set('Authorization', auth).expect(200);
    const sent = mail.calls.find((c) => c.url.includes('api.resend.com'));
    return { res, code: sent ? (/(\d{6}) is your/.exec(sent.body.subject)?.[1] ?? '') : '' };
  } finally {
    mail.restore();
  }
}

describe('registration', () => {
  it('confirms a new account with the code from the email', async () => {
    const fresh = await signUp(pglite, 'new-fan@example.com', undefined, { fresh: true });
    expect(
      (await http.get('/auth/me').set('Authorization', fresh.auth).expect(200)).body.user,
    ).toMatchObject({ emailVerified: false, welcomed: false, phone: null });

    const { res, code } = await sendCode(fresh.auth);
    expect(res.body).toEqual({ success: true, verified: false, sent: true, queued: false });
    expect(code).toMatch(/^\d{6}$/);
    // a second code within the minute waits
    const again = await http.post('/auth/email-code').set('Authorization', fresh.auth).expect(429);
    expect(again.body.code).toBe('CODE_WAIT');

    const wrong = code === '000000' ? '111111' : '000000';
    await http
      .post('/auth/email-code/confirm')
      .set('Authorization', fresh.auth)
      .send({ code: wrong })
      .expect(400, {
        success: false,
        error: "That code isn't right. Check the email and try again.",
        code: 'CODE_WRONG',
      });
    await http
      .post('/auth/email-code/confirm')
      .set('Authorization', fresh.auth)
      .send({ code: 'abc' })
      .expect(400);
    await http
      .post('/auth/email-code/confirm')
      .set('Authorization', fresh.auth)
      .send({ code: `${code.slice(0, 3)} ${code.slice(3)}` })
      .expect(200, { success: true, verified: true });
    expect(
      (await http.get('/auth/me').set('Authorization', fresh.auth).expect(200)).body.user
        .emailVerified,
    ).toBe(true);
    // already confirmed: nothing more is sent
    expect(
      (await http.post('/auth/email-code').set('Authorization', fresh.auth).expect(200)).body,
    ).toEqual({ success: true, verified: true, sent: false });
  });

  it('stops a code after too many wrong tries, and after it expires', async () => {
    const fresh = await signUp(pglite, 'guesser@example.com', undefined, { fresh: true });
    const { code } = await sendCode(fresh.auth);
    const wrong = code === '000000' ? '111111' : '000000';
    for (let i = 0; i < 5; i++)
      await http
        .post('/auth/email-code/confirm')
        .set('Authorization', fresh.auth)
        .send({ code: wrong })
        .expect(400);
    await http
      .post('/auth/email-code/confirm')
      .set('Authorization', fresh.auth)
      .send({ code })
      .expect(429);

    await pglite.query(
      "update public.email_codes set attempts = 0, expires_at = now() - interval '1 minute' where user_id = $1",
      [fresh.id],
    );
    const expired = await http
      .post('/auth/email-code/confirm')
      .set('Authorization', fresh.auth)
      .send({ code })
      .expect(400);
    expect(expired.body.code).toBe('CODE_EXPIRED');
  });

  it('counts staff and Google/Discord sign-ins as confirmed', async () => {
    expect(
      (await http.get('/auth/me').set('Authorization', owner.auth).expect(200)).body.user,
    ).toMatchObject({ emailVerified: true, welcomed: true });
    await pglite.query(
      'update public.profiles set email_verified_at = null, welcomed_at = null where id = $1',
      [owner.id],
    );
    expect(
      (await http.get('/auth/me').set('Authorization', owner.auth).expect(200)).body.user,
    ).toMatchObject({ emailVerified: true, welcomed: true });
  });

  describe('an address listed in OWNER_EMAILS or STAFF_EMAILS', () => {
    const saved = {
      OWNER_EMAILS: process.env.OWNER_EMAILS,
      STAFF_EMAILS: process.env.STAFF_EMAILS,
    };
    beforeAll(() => {
      process.env.OWNER_EMAILS = `${saved.OWNER_EMAILS}, new-owner@example.com, known-owner@example.com`;
      process.env.STAFF_EMAILS = 'new-staff@example.com';
    });
    afterAll(() => {
      for (const [k, v] of Object.entries(saved)) {
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
      }
    });
    const me = async (auth: string) =>
      (await http.get('/auth/me').set('Authorization', auth).expect(200)).body.user;
    const storedRole = async (id: string) =>
      (await pglite.query<{ role: string }>('select role from public.profiles where id = $1', [id]))
        .rows[0].role;

    it.each([
      ['new-owner@example.com', 'owner', '/admin/accounts'],
      ['new-staff@example.com', 'staff', '/admin/orders'],
    ])('gives %s the %s role only once the email is confirmed', async (email, role, route) => {
      const fresh = await signUp(pglite, email, undefined, { fresh: true });
      expect(await me(fresh.auth)).toMatchObject({
        role: 'customer',
        emailVerified: false,
        welcomed: false,
      });
      await http.get(route).set('Authorization', fresh.auth).expect(403);
      expect(await storedRole(fresh.id)).toBe('customer');

      const { code } = await sendCode(fresh.auth);
      await http
        .post('/auth/email-code/confirm')
        .set('Authorization', fresh.auth)
        .send({ code })
        .expect(200);
      expect(await me(fresh.auth)).toMatchObject({ role, emailVerified: true });
      await http.get(route).set('Authorization', fresh.auth).expect(200);
      expect(await storedRole(fresh.id)).toBe(role);
    });

    it('promotes an account whose email is already confirmed at its next sign-in', async () => {
      const known = await signUp(pglite, 'known-owner@example.com');
      expect(await me(known.auth)).toMatchObject({ role: 'owner', emailVerified: true });
      expect(await storedRole(known.id)).toBe('owner');
    });
  });

  describe('the first Google/Discord sign-in on an account made with a password', () => {
    const savedKey = process.env.SUPABASE_PUBLISHABLE_KEY;
    beforeAll(() => {
      process.env.SUPABASE_PUBLISHABLE_KEY = 'sb_publishable_test';
    });
    afterAll(() => {
      if (savedKey === undefined) delete process.env.SUPABASE_PUBLISHABLE_KEY;
      else process.env.SUPABASE_PUBLISHABLE_KEY = savedKey;
    });

    const linked = { provider: 'email', providers: ['email', 'google'] };
    const session = async (id: string, email: string, method: string, iat?: number) =>
      `Bearer ${await tokenFor(
        id,
        email,
        { first_name: 'Old', full_name: 'Aki Tanaka' }, // the sign-up name stays in a token until it is refreshed
        { app_metadata: linked, amr: [{ method, timestamp: 1 }], iat },
      )}`;
    /** Supabase's side: both calls work unless a status says otherwise. */
    const supabase = (status: { user?: number; logout?: number } = {}) =>
      mockFetch({
        '/auth/v1/user': () => new Response('{}', { status: status.user ?? 200 }),
        '/auth/v1/logout': () => new Response(null, { status: status.logout ?? 204 }),
      });
    const me = (auth: string) => http.get('/auth/me').set('Authorization', auth);
    /** A password account with a name, phone, birthday and address saved. */
    async function withDetails(email: string, fresh = true) {
      const account = await signUp(pglite, email, undefined, { fresh });
      const mail = mockFetch({ 'api.resend.com': () => ({ id: 'w' }) });
      try {
        await http
          .patch('/account/profile')
          .set('Authorization', account.auth)
          .send({
            firstName: 'Old',
            lastName: 'Name',
            phone: '416 555 0123',
            birthday: { month: 2, day: 3 },
            address: {
              address1: '1 Queen St W',
              city: 'Toronto',
              province: 'ON',
              postalCode: 'M5H 2N2',
              country: 'CA',
            },
          })
          .expect(200);
        await new Promise((r) => setTimeout(r, 50)); // the welcome email goes out after the reply
      } finally {
        mail.restore();
      }
      return account;
    }
    const stored = async (id: string) =>
      (
        await pglite.query<any>(
          `select p.first_name, p.last_name, p.phone, p.birth_month, p.birth_day,
                  p.email_verified_at is not null as confirmed, p.sessions_valid_from is not null as ended,
                  (select count(*)::int from public.customer_addresses a where a.user_id = p.id) as addresses
             from public.profiles p where id = $1`,
          [id],
        )
      ).rows[0];
    const DETAILS = {
      first_name: 'Old',
      last_name: 'Name',
      phone: '416 555 0123',
      birth_month: 2,
      birth_day: 3,
      addresses: 1,
    };

    it('confirms the email and starts the account fresh, once, however many requests arrive together', async () => {
      const email = 'joined@example.com';
      const account = await withDetails(email);
      const google = await session(account.id, email, 'oauth');
      const calls = supabase();
      try {
        const replies = await Promise.all([me(google), me(google), me(google)]);
        for (const r of replies)
          expect(r.body.user).toMatchObject({
            emailVerified: true,
            firstName: 'Aki',
            lastName: null,
            phone: null,
          });
        await me(google).expect(200);
        expect(calls.calls.map((c) => c.url)).toEqual([
          'https://proj.supabase.co/auth/v1/user',
          'https://proj.supabase.co/auth/v1/logout?scope=others',
        ]);
        expect(calls.calls[0].body).toEqual({
          password: expect.stringMatching(/^[\w-]{43}$/),
          data: { first_name: null, last_name: null },
        });
        expect(await stored(account.id)).toEqual({
          first_name: null,
          last_name: null,
          phone: null,
          birth_month: null,
          birth_day: null,
          addresses: 0,
          confirmed: true,
          ended: true,
        });

        // sessions from before are over, whichever way the token says it signed in; a password set afterwards works
        await me(account.auth).expect(401);
        const now = Math.floor(Date.now() / 1000);
        await me(await session(account.id, email, 'password', now - 60)).expect(401);
        await me(await session(account.id, email, 'password', now + 2)).expect(200);
        // the Google session keeps working, though its token is older than the moment it confirmed the account
        await me(await session(account.id, email, 'oauth', now - 60)).expect(200);
      } finally {
        calls.restore();
      }
    });

    it('does not confirm a password session because the account also has Google', async () => {
      const email = 'password-session@example.com';
      const account = await withDetails(email);
      const res = await me(await session(account.id, email, 'password')).expect(200);
      expect(res.body.user).toMatchObject({ emailVerified: false, firstName: 'Old' });
      expect(await stored(account.id)).toMatchObject({ ...DETAILS, confirmed: false });
    });

    it('leaves an account whose email was already confirmed as it is', async () => {
      const email = 'confirmed@example.com';
      const account = await withDetails(email, false);
      const res = await me(await session(account.id, email, 'oauth')).expect(200); // no call to Supabase
      expect(res.body.user).toMatchObject({ emailVerified: true, firstName: 'Old' });
      expect(await stored(account.id)).toEqual({ ...DETAILS, confirmed: true, ended: false });
      await me(account.auth).expect(200);
    });

    it.each([
      ['the password could not be replaced', { user: 500 }],
      ['the other sessions could not be ended', { logout: 500 }],
    ])('stays unconfirmed when %s, and tries again', async (what, status) => {
      const email = `${what.replace(/\W+/g, '-')}@example.com`;
      const account = await withDetails(email);
      const google = await session(account.id, email, 'oauth');
      const failing = supabase(status);
      try {
        expect((await me(google).expect(200)).body.user.emailVerified).toBe(false);
        expect(await stored(account.id)).toEqual({ ...DETAILS, confirmed: false, ended: false });
      } finally {
        failing.restore();
      }
      const working = supabase();
      try {
        expect((await me(google).expect(200)).body.user.emailVerified).toBe(true);
      } finally {
        working.restore();
      }
    });
  });

  it('saves the welcome step: name and phone, and only what was sent', async () => {
    const fresh = await signUp(pglite, 'welcome@example.com', undefined, { fresh: true });
    const save = (body: object) =>
      http.patch('/account/profile').set('Authorization', fresh.auth).send(body);
    await save({ phone: '12' }).expect(400, {
      success: false,
      error: 'Enter a phone number like 416 555 0123.',
    });
    expect(
      (await save({ firstName: 'Hana', lastName: 'Sato', phone: '+1 (416) 555-0123' }).expect(200))
        .body,
    ).toEqual({
      success: true,
      profile: {
        firstName: 'Hana',
        lastName: 'Sato',
        phone: '+1 (416) 555-0123',
        birthday: null,
        address: null,
        welcomed: true,
      },
    });
    // leaving a field out keeps it; an empty phone or name clears it
    expect((await save({ phone: '', lastName: ' ' }).expect(200)).body.profile).toEqual({
      firstName: 'Hana',
      lastName: null,
      phone: null,
      birthday: null,
      address: null,
      welcomed: true,
    });
    expect(
      (await http.get('/auth/me').set('Authorization', fresh.auth).expect(200)).body.user,
    ).toMatchObject({ firstName: 'Hana', welcomed: true });
  });

  it('saves a birthday: month and day, never a year', async () => {
    const fresh = await signUp(pglite, 'birthday@example.com', undefined, { fresh: true });
    const save = (body: object) =>
      http.patch('/account/profile').set('Authorization', fresh.auth).send(body);
    await save({ birthday: { month: 13, day: 1 } }).expect(400, {
      success: false,
      error: 'Choose the month of your birthday.',
    });
    await save({ birthday: { month: 4, day: 31 } }).expect(400);
    expect(
      (await save({ birthday: { month: 2, day: 29 } }).expect(200)).body.profile.birthday,
    ).toEqual({
      month: 2,
      day: 29,
    });
    // leaving it out keeps it; null clears it
    expect((await save({ phone: '' }).expect(200)).body.profile.birthday).toEqual({
      month: 2,
      day: 29,
    });
    expect((await save({ birthday: null }).expect(200)).body.profile.birthday).toBeNull();
  });

  it('sends the welcome email once, when the welcome step is first finished', async () => {
    const fresh = await signUp(pglite, 'hello@example.com', undefined, { fresh: true });
    const mail = mockFetch({ 'api.resend.com': () => ({ id: 'w' }) });
    const saved = {
      RESEND_API_KEY: process.env.RESEND_API_KEY,
      FROM_EMAIL: process.env.FROM_EMAIL,
    };
    process.env.RESEND_API_KEY ??= 're_test';
    process.env.FROM_EMAIL ??= 'shop@spinhobby.test';
    try {
      const save = (body: object) =>
        http.patch('/account/profile').set('Authorization', fresh.auth).send(body).expect(200);
      await save({ firstName: 'Mio' });
      await save({ phone: '416 555 0123' });
      await new Promise((r) => setTimeout(r, 50)); // sent after the reply
      const welcomes = mail.calls.filter((c) => c.url.includes('api.resend.com'));
      expect(welcomes).toHaveLength(1);
      expect(welcomes[0].body.to).toEqual(['hello@example.com']);
      expect(welcomes[0].body.subject).toBe('Welcome to Spin Hobby, Mio!');
      expect(welcomes[0].body.html).toContain('Join our community');
      expect(welcomes[0].body.html).toContain('assets/email/discord.png');
    } finally {
      mail.restore();
      for (const [k, v] of Object.entries(saved)) {
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
      }
    }
  });

  it('saves the welcome address as the default one, for checkout to fill in', async () => {
    const fresh = await signUp(pglite, 'address@example.com', undefined, { fresh: true });
    const save = (body: object) =>
      http.patch('/account/profile').set('Authorization', fresh.auth).send(body);
    const saved = () => http.get('/account/address').set('Authorization', fresh.auth).expect(200);
    expect((await saved()).body).toEqual({
      success: true,
      address: null,
      profile: { firstName: null, lastName: null, phone: null },
    });
    await http.get('/account/address').expect(401);

    const home = {
      address1: '1 Queen St W',
      city: 'Toronto',
      province: 'on',
      postalCode: 'm5h2n2',
      country: 'CA',
    };
    await save({ address: { ...home, postalCode: '12345' } }).expect(400, {
      success: false,
      error: 'Enter the postal code like A1A 1A1.',
    });
    await save({ address: { ...home, country: 'JP' } }).expect(400);
    await save({ address: { ...home, city: '' } }).expect(400);
    // an empty street means "no address": nothing saved, no error
    await save({ address: { ...home, address1: ' ' } }).expect(200);
    expect((await saved()).body.address).toBeNull();

    await save({ firstName: 'Kei', address: home }).expect(200);
    expect((await saved()).body.address).toEqual({
      firstName: 'Kei',
      lastName: '',
      address1: '1 Queen St W',
      address2: null,
      city: 'Toronto',
      province: 'ON',
      postalCode: 'M5H 2N2',
      country: 'CA',
      phone: null,
    });
    // saving again replaces the default address instead of adding a second one
    await save({
      address: {
        address1: '9 Pike St',
        city: 'Seattle',
        province: 'WA',
        postalCode: '98101',
        country: 'US',
      },
    }).expect(200);
    const rows = await pglite.query<{ city: string }>(
      'select city from public.customer_addresses where user_id = $1',
      [fresh.id],
    );
    expect(rows.rows).toEqual([{ city: 'Seattle' }]);
  });

  it("saves checkout's address for next time without renaming the account", async () => {
    const fresh = await signUp(pglite, 'saver@example.com', undefined, { fresh: true });
    await http
      .patch('/account/profile')
      .set('Authorization', fresh.auth)
      .send({ firstName: 'Kei', lastName: 'Mori', phone: '416-555-0100' })
      .expect(200);
    // no address yet: checkout still gets the account's own name and phone to fill in
    const before = await http.get('/account/address').set('Authorization', fresh.auth).expect(200);
    expect(before.body).toMatchObject({
      address: null,
      profile: { firstName: 'Kei', lastName: 'Mori', phone: '416-555-0100' },
    });

    const put = (body: object) =>
      http.put('/account/address').set('Authorization', fresh.auth).send(body);
    const gift = {
      firstName: 'Aya',
      lastName: 'Sato',
      phone: '+1 604-555-0199',
      address: {
        address1: '2 Main St',
        city: 'Vancouver',
        province: 'BC',
        postalCode: 'v6b1a1',
        country: 'CA',
      },
    };
    await http.put('/account/address').send(gift).expect(401);
    await put({ ...gift, firstName: '' }).expect(400, {
      success: false,
      error: 'Enter the first name.',
    });
    await put({ ...gift, address: { ...gift.address, address1: '' } }).expect(400);
    await put({ ...gift, phone: 'call me' }).expect(400);
    const saved = await put(gift).expect(200);
    expect(saved.body.address).toEqual({
      firstName: 'Aya',
      lastName: 'Sato',
      address1: '2 Main St',
      address2: null,
      city: 'Vancouver',
      province: 'BC',
      postalCode: 'V6B 1A1',
      country: 'CA',
      phone: '+1 604-555-0199',
    });
    // saving again replaces it; the account keeps its own name
    await put({ ...gift, firstName: 'Ren' }).expect(200);
    const after = await http.get('/account/address').set('Authorization', fresh.auth).expect(200);
    expect(after.body.address.firstName).toBe('Ren');
    expect(after.body.profile).toEqual({
      firstName: 'Kei',
      lastName: 'Mori',
      phone: '416-555-0100',
    });
    const rows = await pglite.query('select 1 from public.customer_addresses where user_id = $1', [
      fresh.id,
    ]);
    expect(rows.rows).toHaveLength(1);
  });

  it('lets an unconfirmed account shop, but not use points', async () => {
    const fresh = await signUp(pglite, 'points@example.com', undefined, { fresh: true });
    const redeem = await http
      .post('/account/rewards/redeem')
      .set('Authorization', fresh.auth)
      .send({ points: 500 })
      .expect(403);
    expect(redeem.body.code).toBe('EMAIL_UNCONFIRMED');
    await http.post('/account/rewards/link-code').set('Authorization', fresh.auth).expect(403);
    expect(
      (await http.get('/account/rewards').set('Authorization', fresh.auth).expect(200)).body
        .emailConfirmed,
    ).toBe(false);
    expect(
      (await http.get('/account/rewards').set('Authorization', shopper.auth).expect(200)).body
        .emailConfirmed,
    ).toBe(true);
  });

  it('lists the biggest series to follow', async () => {
    const res = await http.get('/follows/series').expect(200);
    expect(res.body.success).toBe(true);
    expect(Array.isArray(res.body.series)).toBe(true);
  });
});
