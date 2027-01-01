import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AuthService, bootstrapRole, firstNameFrom, viaTrustedProvider } from './auth.service.js';

const SAVED = { ...process.env };
beforeEach(() => {
  process.env.OWNER_EMAILS = 'Boss@Shop.com, second@shop.com';
  process.env.STAFF_EMAILS = 'help@shop.com';
});
afterEach(() => {
  process.env = { ...SAVED };
});

describe('bootstrapRole (OWNER_EMAILS / STAFF_EMAILS)', () => {
  it('promotes listed emails, ignoring case and spaces in the list', () => {
    expect(bootstrapRole('boss@shop.com', 'customer')).toBe('owner');
    expect(bootstrapRole('BOSS@SHOP.COM', 'customer')).toBe('owner');
    expect(bootstrapRole('second@shop.com', 'customer')).toBe('owner');
    expect(bootstrapRole('help@shop.com', 'customer')).toBe('staff');
  });

  it('never demotes a role that was set by hand', () => {
    expect(bootstrapRole('help@shop.com', 'owner')).toBe('owner');
    expect(bootstrapRole('fan@shop.com', 'staff')).toBe('staff');
    expect(bootstrapRole('fan@shop.com', 'owner')).toBe('owner');
  });

  it('lets an owner-listed email become owner even when it is also listed as staff', () => {
    process.env.STAFF_EMAILS = 'boss@shop.com';
    expect(bootstrapRole('boss@shop.com', 'staff')).toBe('owner');
  });

  it('leaves everyone else alone, and does nothing when the lists are empty', () => {
    expect(bootstrapRole('fan@shop.com', 'customer')).toBe('customer');
    delete process.env.OWNER_EMAILS;
    delete process.env.STAFF_EMAILS;
    expect(bootstrapRole('boss@shop.com', 'customer')).toBe('customer');
  });
});

describe('viaTrustedProvider (this session signed in with Google or Discord)', () => {
  const via = (providers: string[], amr?: unknown) =>
    viaTrustedProvider({ app_metadata: { provider: providers[0], providers }, amr });
  const method = (m: string) => [{ method: m, timestamp: 1_780_000_000 }];

  it('needs both the provider on the account and an OAuth session', () => {
    expect(via(['google'], method('oauth'))).toBe(true);
    expect(via(['email', 'discord'], method('oauth'))).toBe(true);
    expect(via(['google'], ['oauth'])).toBe(true); // entries may be plain strings
    expect(via(['email'], method('oauth'))).toBe(false);
  });

  it('does not count a password session on an account that also has Google', () => {
    expect(via(['email', 'google'], method('password'))).toBe(false);
    expect(via(['email', 'google'], ['password'])).toBe(false);
  });

  it('does not count a token that does not say how it signed in', () => {
    expect(via(['google'])).toBe(false);
    expect(via(['google'], 'oauth')).toBe(false);
    expect(via(['google'], [null])).toBe(false);
  });
});

describe('firstNameFrom (the name shown in greetings)', () => {
  const token = (user_metadata?: unknown) => ({ user_metadata }) as never;

  it('prefers the name typed at sign-up, then Google/Discord names', () => {
    expect(firstNameFrom(token({ first_name: 'Aki', given_name: 'Akira' }))).toBe('Aki');
    expect(firstNameFrom(token({ given_name: 'Akira' }))).toBe('Akira');
    expect(firstNameFrom(token({ full_name: 'Aki Tanaka' }))).toBe('Aki');
    expect(firstNameFrom(token({ name: 'Mika Sato' }))).toBe('Mika');
  });

  it('leaves out the sign-up name when told it no longer counts', () => {
    expect(firstNameFrom(token({ first_name: 'Old', full_name: 'Aki Tanaka' }), false)).toBe('Aki');
    expect(firstNameFrom(token({ first_name: 'Old' }), false)).toBeNull();
  });

  it('skips blank values and trims', () => {
    expect(firstNameFrom(token({ first_name: '   ', given_name: '  Aki ' }))).toBe('Aki');
  });

  it('is null when the token carries no usable name', () => {
    expect(firstNameFrom(token())).toBeNull();
    expect(firstNameFrom(token({ first_name: 42 }))).toBeNull();
  });

  it('caps very long names at 80 characters', () => {
    expect(firstNameFrom(token({ first_name: 'a'.repeat(200) }))).toHaveLength(80);
  });
});

describe('userFromAuthorization: where the name shown on /auth/me comes from', () => {
  const PROJECT = 'https://proj.supabase.co';

  async function setup(profile: { first_name: string | null; last_name: string | null }) {
    const { exportJWK, generateKeyPair, SignJWT } = await import('jose');
    const { privateKey, publicKey } = await generateKeyPair('ES256');
    const jwk = { ...(await exportJWK(publicKey)), kid: 'k1', alg: 'ES256', use: 'sig' };
    vi.stubGlobal(
      'fetch',
      async () =>
        new Response(JSON.stringify({ keys: [jwk] }), {
          headers: { 'content-type': 'application/json' },
        }),
    );
    process.env.SUPABASE_URL = PROJECT;
    delete process.env.SUPABASE_JWT_SECRET;
    const row = { id: 'user-1', email: 'fan@shop.com', role: 'customer' as const, ...profile };
    const db = { one: async () => row } as never;
    const service = new AuthService(db, {} as never);
    const token = (claims: Record<string, unknown> = {}) =>
      new SignJWT(claims)
        .setProtectedHeader({ alg: 'ES256', kid: 'k1' })
        .setSubject('user-1')
        .setAudience('authenticated')
        .setIssuer(`${PROJECT}/auth/v1`)
        .setExpirationTime('1h')
        .sign(privateKey);
    return { service, token };
  }

  afterEach(() => vi.unstubAllGlobals());

  it('prefers a saved name over the token when the person has set one', async () => {
    const { service, token } = await setup({ first_name: 'Saved', last_name: 'Tanaka' });
    const user = await service.userFromAuthorization(
      `Bearer ${await token({ user_metadata: { full_name: 'From Token' } })}`,
    );
    expect(user).toMatchObject({ firstName: 'Saved', lastName: 'Tanaka' });
  });

  it('falls back to the token name for people who never set one', async () => {
    const { service, token } = await setup({ first_name: null, last_name: null });
    const user = await service.userFromAuthorization(
      `Bearer ${await token({ user_metadata: { full_name: 'From Token' } })}`,
    );
    expect(user).toMatchObject({ firstName: 'From', lastName: null });
  });
});

describe("AuthService: verifying sign-in tokens with Supabase's published keys (no shared secret)", () => {
  const PROJECT = 'https://proj.supabase.co';
  const profile = { id: 'user-1', email: 'fan@shop.com', role: 'customer' as const };

  async function setup() {
    const { exportJWK, generateKeyPair, SignJWT } = await import('jose');
    const { privateKey, publicKey } = await generateKeyPair('ES256');
    const jwk = { ...(await exportJWK(publicKey)), kid: 'k1', alg: 'ES256', use: 'sig' };
    const fetched: string[] = [];
    vi.stubGlobal('fetch', async (url: string | URL) => {
      fetched.push(String(url));
      return new Response(JSON.stringify({ keys: [jwk] }), {
        headers: { 'content-type': 'application/json' },
      });
    });
    process.env.SUPABASE_URL = `${PROJECT}/`; // a trailing slash is normal in dashboards
    delete process.env.SUPABASE_JWT_SECRET;
    const db = { one: async () => profile } as never;
    const service = new AuthService(db, {} as never);
    const token = (claims: Record<string, unknown> = {}, issuer = `${PROJECT}/auth/v1`) =>
      new SignJWT(claims)
        .setProtectedHeader({ alg: 'ES256', kid: 'k1' })
        .setSubject('user-1')
        .setAudience('authenticated')
        .setIssuer(issuer)
        .setExpirationTime('1h')
        .sign(privateKey);
    return { service, token, fetched };
  }

  afterEach(() => vi.unstubAllGlobals());

  it('accepts a token signed by the project, fetching the keys from the project URL', async () => {
    const { service, token, fetched } = await setup();
    const user = await service.userFromAuthorization(`Bearer ${await token()}`);
    expect(user).toMatchObject({ id: 'user-1', email: 'fan@shop.com', role: 'customer' });
    expect(fetched).toEqual([`${PROJECT}/auth/v1/.well-known/jwks.json`]);
  });

  it('rejects a token from another project', async () => {
    const { service, token } = await setup();
    const forged = await token({}, 'https://other.supabase.co/auth/v1');
    expect(await service.userFromAuthorization(`Bearer ${forged}`)).toBeNull();
  });
});
