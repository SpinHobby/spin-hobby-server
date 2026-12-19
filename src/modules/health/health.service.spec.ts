import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { Db } from '../../database/db.service.js';
import type { MigrationService } from '../../database/migrations/migration.service.js';
import { ZONE_PROBE } from '../../common/shop-time.js';
import { HealthService, SHOP_TIME_PROBE_MS } from './health.service.js';
import { SquareFreshnessService } from '../square-sync/square-freshness.service.js';
import { StuckPaymentsService } from '../payments/stuck-payments.service.js';

const REQUIRED = [
  'DATABASE_URL',
  'SUPABASE_URL',
  'SUPABASE_PUBLISHABLE_KEY',
  'SUPABASE_SERVICE_ROLE_KEY',
];
const saved = { ...process.env };

/** A database that answers every query, or throws `failure` for all of them. */
function fakeDb(failure?: Error & { code?: string }) {
  const answer = async () => {
    if (failure) throw failure;
    return [];
  };
  return {
    one: async () => {
      if (failure) throw failure;
      return { ok: 1 };
    },
    many: async () => (failure ? answer() : TABLES_PRESENT),
  } as unknown as Db;
}
const TABLES_PRESENT = [
  'profiles',
  'store_settings',
  'catalog_products',
  'hero_slides',
  'ai_usage_log',
  'store_categories',
].map((name) => ({ name, present: true }));
const migrations = { status: { state: 'ok' } } as unknown as MigrationService;
const healthOf = (db: Db) =>
  new HealthService(db, migrations, new SquareFreshnessService(db), new StuckPaymentsService(db));

beforeEach(() => {
  process.env.NODE_ENV = 'test';
  process.env.AUTH_DEV_LOGIN = 'true'; // local dev mode: no Supabase calls from the checks
  for (const key of REQUIRED) delete process.env[key];
  process.env.DATABASE_URL = 'postgres://x';
});
afterEach(() => {
  for (const key of Object.keys(process.env)) if (!(key in saved)) delete process.env[key];
  Object.assign(process.env, saved);
});

describe('HealthService', () => {
  it('is ready when config, database, schema and auth are fine', async () => {
    const { ok, body } = await healthOf(fakeDb()).report();
    expect(ok).toBe(true);
    expect(body).toMatchObject({ success: true, status: 'ok' });
    expect(body.checks.database).toMatchObject({ ok: true });
    expect(body.checks.auth).toEqual({ ok: true, mode: 'local-dev-login' });
    expect(body.checks.storage).toEqual({ ok: true, mode: 'local-disk' });
  });

  it('is degraded, with a plain-language reason, when the database is down', async () => {
    const down = Object.assign(new Error('connect ENOTFOUND db.example.com'), {
      code: 'ENOTFOUND',
    });
    const { ok, body } = await healthOf(fakeDb(down)).report();
    expect(ok).toBe(false);
    expect(body.status).toBe('degraded');
    expect(body.checks.database).toMatchObject({ ok: false, error: 'host_not_found' });
    expect(body.checks.schema).toEqual({ ok: false, error: 'database_unavailable' });
  });

  it('lists the missing required settings', async () => {
    delete process.env.DATABASE_URL;
    const { ok, body } = await healthOf(fakeDb()).report();
    expect(ok).toBe(false);
    expect(body.checks.config).toEqual({ ok: false, missing: ['DATABASE_URL'] });
  });

  it('reports a missing table and how to fix it', async () => {
    const db = {
      one: async () => ({ ok: 1 }),
      many: async () =>
        TABLES_PRESENT.map((t) => (t.name === 'store_categories' ? { ...t, present: false } : t)),
    } as unknown as Db;
    const { ok, body } = await healthOf(db).report();
    expect(ok).toBe(false);
    expect(body.checks.schema).toMatchObject({ ok: false, missingTables: ['store_categories'] });
    expect(body.checks.schema.hint).toContain('supabase/migrations');
  });

  it('reports which optional integrations are configured, without failing readiness', async () => {
    process.env.SQUARE_ACCESS_TOKEN = 't';
    process.env.SQUARE_APPLICATION_ID = 'a';
    process.env.SQUARE_LOCATION_ID = 'l';
    process.env.RESEND_API_KEY = 'k'; // FROM_EMAIL missing: email is not usable
    const { ok, body } = await healthOf(fakeDb()).report();
    expect(ok).toBe(true);
    expect(body.integrations).toEqual({
      paypal: 'not_configured',
      square: 'configured',
      squareWebhook: 'not_configured',
      email: 'not_configured',
      cashierAi: 'not_configured',
      auditDrive: 'not_configured',
    });
  });

  it('reports the Square webhook as configured only with both its key and its URL, never showing the key', async () => {
    process.env.SQUARE_WEBHOOK_SIGNATURE_KEY = 'whsec-very-secret-signature-key';
    const before = await healthOf(fakeDb()).report();
    expect(before.ok).toBe(true); // reported, never a reason to fail readiness
    expect(before.body.integrations.squareWebhook).toBe('not_configured'); // no URL: signatures can't be checked
    process.env.SQUARE_WEBHOOK_URL = 'https://api.example.com/webhooks/square';
    const after = await healthOf(fakeDb()).report();
    expect(after.body.integrations.squareWebhook).toBe('configured');
    for (const { body } of [before, after])
      expect(JSON.stringify(body)).not.toContain('whsec-very-secret-signature-key');
  });

  it('never includes secrets in its output', async () => {
    process.env.SUPABASE_SERVICE_ROLE_KEY = 'super-secret-service-key';
    process.env.DATABASE_URL = 'postgres://user:hunter2@host/db';
    const text = JSON.stringify((await healthOf(fakeDb()).report()).body);
    expect(text).not.toContain('super-secret-service-key');
    expect(text).not.toContain('hunter2');
  });
  it('reports the scheduled Square sync and the last Square webhook, without failing readiness', async () => {
    const at = new Date(Date.now() - 90 * 60_000).toISOString();
    const db = {
      one: async (sql: string) => (sql.includes('webhook_events') ? { at } : { ok: 1 }),
      many: async () => TABLES_PRESENT,
    } as unknown as Db;
    process.env.SQUARE_SYNC_INTERVAL_MINUTES = '5';
    const { ok, body } = await healthOf(db).report();
    expect(ok).toBe(true);
    expect(body.checks.squareStock).toEqual({
      ok: true,
      syncIntervalMinutes: 5,
      lastWebhookAt: at,
      lastWebhookAgeMinutes: 90,
    });
  });

  it('warns in plain words when the live site has the scheduled Square sync off', async () => {
    process.env.NODE_ENV = 'production';
    delete process.env.APP_ENV;
    delete process.env.AUTH_DEV_LOGIN;
    process.env.SQUARE_SYNC_INTERVAL_MINUTES = '0';
    const db = {
      one: async (sql: string) => (sql.includes('webhook_events') ? { at: null } : { ok: 1 }),
      many: async () => TABLES_PRESENT,
    } as unknown as Db;
    const check = await new SquareFreshnessService(db).report();
    expect(check).toMatchObject({
      ok: false,
      syncIntervalMinutes: 0,
      lastWebhookAt: null,
      lastWebhookAgeMinutes: null,
    });
    expect(check.warning).toContain('SQUARE_SYNC_INTERVAL_MINUTES');
    expect(check.warning).toContain('No Square webhook has arrived yet');

    process.env.APP_ENV = 'staging'; // staging takes no real sales: no warning there
    expect((await new SquareFreshnessService(db).report()).warning).toBeUndefined();
  });

  it('reports the Square check as unavailable when the database is down', async () => {
    const down = Object.assign(new Error('connect ENOTFOUND db.example.com'), {
      code: 'ENOTFOUND',
    });
    const { body } = await healthOf(fakeDb(down)).report();
    expect(body.checks.squareStock).toEqual({ ok: false, error: 'database_unavailable' });
    expect(body.checks.payments).toEqual({ ok: false, error: 'database_unavailable' });
  });

  it('reports no stuck payments when every charge has its answer', async () => {
    const db = {
      one: async (sql: string) =>
        sql.includes('capture_started_at') ? { n: 0, oldest: null } : { ok: 1 },
      many: async () => TABLES_PRESENT,
    } as unknown as Db;
    const { ok, body } = await healthOf(db).report();
    expect(ok).toBe(true);
    expect(body.checks.payments).toEqual({
      ok: true,
      stuck: 0,
      oldestMinutes: null,
      thresholdMinutes: 15,
    });
  });

  it('flags charges with no answer from the provider, in plain words, without failing readiness', async () => {
    const db = {
      one: async (sql: string) =>
        sql.includes('capture_started_at') ? { n: 2, oldest: 47 } : { ok: 1 },
      many: async () => TABLES_PRESENT,
    } as unknown as Db;
    const { ok, body } = await healthOf(db).report();
    expect(ok).toBe(true);
    expect(body.checks.payments).toMatchObject({
      ok: false,
      stuck: 2,
      oldestMinutes: 47,
      thresholdMinutes: 15,
    });
    expect(body.checks.payments.warning).toContain(
      '2 orders had a charge started more than 15 minutes ago',
    );
  });

  it("says whether Node's and the database's time-zone data agree with the shop's rule, without failing readiness", async () => {
    // a database whose data is out of date (UTC-7 in December 2026); Node's own answer is whatever this machine carries
    const db = fakeDb();
    const one = db.one.bind(db);
    db.one = (async (sql: string, params?: unknown[]) =>
      sql.includes(ZONE_PROBE) ? { minutes: -420 } : one(sql, params)) as Db['one'];
    const { ok, body } = await healthOf(db).report();
    expect(ok).toBe(true);
    expect(body.shopTime.rule).toBe('UTC-6');
    expect(body.shopTime.database).toEqual({ december2026: 'UTC-7', agrees: false });
    expect(body.shopTime.summary).toContain(
      "The database's time-zone data says UTC-7: out of date",
    );
    expect(body.shopTime.node.tzData).toBe(process.versions.tz ?? 'unknown');
    expect(typeof body.shopTime.node.agrees).toBe('boolean');
    expect(body.checks).not.toHaveProperty('shopTime');
  });

  it('waits only a short time for a slow database to answer the zone-data question, then reports it as not asked', async () => {
    const db = fakeDb();
    const one = db.one.bind(db);
    const hang: Db['one'] = (sql, params) =>
      sql.includes(ZONE_PROBE) ? new Promise(() => undefined) : one(sql, params);
    db.one = hang;
    const started = Date.now();
    const { ok, body } = await healthOf(db).report();
    expect(Date.now() - started).toBeLessThan(SHOP_TIME_PROBE_MS + 1_500);
    expect(ok).toBe(true);
    expect(body.shopTime.database).toEqual({ december2026: null, agrees: null });
  });

  it('reports the database as not asked when it is down', async () => {
    const down = Object.assign(new Error('timeout'), { code: 'ETIMEDOUT' });
    const { body } = await healthOf(fakeDb(down)).report();
    expect(body.shopTime.database).toEqual({ december2026: null, agrees: null });
    expect(body.shopTime.summary).toContain("The database's time-zone data could not be asked.");
  });
});
