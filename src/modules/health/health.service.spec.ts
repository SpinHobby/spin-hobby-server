import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Db } from '../../database/db.service.js';
import type {
  MigrationService,
  MigrationStatus,
} from '../../database/migrations/migration.service.js';
import { ZONE_PROBE } from '../../common/shop-time.js';
import { HealthService, SHOP_TIME_PROBE_MS } from './health.service.js';
import { SquareFreshnessService } from '../square-sync/square-freshness.service.js';
import { StuckPaymentsService } from '../payments/stuck-payments.service.js';
import { CodeUsesCheckService } from '../discounts/code-uses-check.service.js';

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
/** Every code's count agrees with its orders. */
const codeUses = () => new CodeUsesCheckService({ many: async () => [] } as unknown as Db);
const healthOf = (db: Db) =>
  new HealthService(
    db,
    migrations,
    new SquareFreshnessService(db),
    new StuckPaymentsService(db),
    codeUses(),
  );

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
  it('shares one running report between callers, and makes a new one for the next', async () => {
    const db = fakeDb();
    const one = vi.spyOn(db, 'one');
    const checks = () => one.mock.calls.filter(([sql]) => sql === 'select 1 as ok').length;
    const health = healthOf(db);
    const [a, b] = await Promise.all([health.report(), health.report()]);
    expect(b).toEqual(a);
    expect(checks()).toBe(1);
    await health.report();
    expect(checks()).toBe(2);
  });

  it('makes a new report after one that failed', async () => {
    const broken = { status: null } as unknown as { status: unknown };
    const db = fakeDb();
    const health = new HealthService(
      db,
      broken as MigrationService,
      new SquareFreshnessService(db),
      new StuckPaymentsService(db),
      codeUses(),
    );
    await expect(health.report()).rejects.toThrow();
    broken.status = { state: 'ok' };
    expect((await health.report()).ok).toBe(true);
  });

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
      receiptsDrive: 'not_configured',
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

  describe('migrations check', () => {
    const withStatus = (status: MigrationStatus) => {
      const db = fakeDb();
      return new HealthService(
        db,
        { status } as unknown as MigrationService,
        new SquareFreshnessService(db),
        new StuckPaymentsService(db),
        codeUses(),
      ).report();
    };

    it('is unchanged when everything ran: no warning, the status as it is', async () => {
      const status: MigrationStatus = {
        state: 'ok',
        applied: ['20261215120000_product_lists.sql'],
        pending: [],
        latest: '20261215120000',
      };
      const { ok, body } = await withStatus(status);
      expect(ok).toBe(true);
      expect(body.checks.migrations).toEqual({ ok: true, ...status });
    });

    it('is not ok and names the skipped files and the command, without failing readiness', async () => {
      const { ok, body } = await withStatus({
        state: 'gaps',
        applied: ['20261217160600_order_alerts.sql'],
        pending: ['20261216120000_a.sql', '20261216120100_b.sql'],
        skipped: ['20261216120000_a.sql', '20261216120100_b.sql'],
        latest: '20261217160600',
        message: 'Older migrations not recorded in history (not run automatically): ...',
      });
      expect(ok).toBe(true); // the shop keeps serving
      expect(body.status).toBe('ok');
      const check = body.checks.migrations;
      expect(check).toMatchObject({
        ok: false,
        state: 'gaps',
        skipped: ['20261216120000_a.sql', '20261216120100_b.sql'],
      });
      expect(check.warning).toContain(
        'SKIPPED, never run automatically: 20261216120000_a.sql, 20261216120100_b.sql',
      );
      expect(check.warning).toContain('supabase db push --include-all');
      expect(check.warning).toContain('Releasing branches with migrations');
    });

    it('is not ok and names the failed file and what did and did not run, without failing readiness', async () => {
      const { ok, body } = await withStatus({
        state: 'failed',
        applied: ['20261218000000_first.sql'],
        pending: ['20261218000100_broken.sql', '20261218000200_after.sql'],
        failed: '20261218000100_broken.sql',
        notRun: ['20261218000200_after.sql'],
        latest: '20261215120000',
        message: '20261218000100_broken.sql: relation "x" does not exist',
      });
      expect(ok).toBe(true);
      const check = body.checks.migrations;
      expect(check).toMatchObject({
        ok: false,
        state: 'failed',
        failed: '20261218000100_broken.sql',
      });
      expect(check.warning).toContain(
        'Migration 20261218000100_broken.sql FAILED and was rolled back; not tried after it: 20261218000200_after.sql.',
      );
      expect(check.warning).toContain('Applied this start: 20261218000000_first.sql.');
    });

    it('names both the failed file and the skipped ones when a start has both, with one pointer to the docs', async () => {
      const { ok, body } = await withStatus({
        state: 'failed',
        applied: [],
        pending: ['20261218000100_broken.sql', '20261218000200_after.sql'],
        failed: '20261218000100_broken.sql',
        notRun: ['20261218000200_after.sql'],
        skipped: ['20261216120000_a.sql'],
        latest: '20261217000000',
        message: '20261218000100_broken.sql: syntax error',
      });
      expect(ok).toBe(true);
      const check = body.checks.migrations;
      expect(check).toMatchObject({
        ok: false,
        state: 'failed',
        skipped: ['20261216120000_a.sql'],
      });
      expect(check.warning).toContain(
        'Migration 20261218000100_broken.sql FAILED and was rolled back; not tried after it: 20261218000200_after.sql.',
      );
      expect(check.warning).toContain('Applied this start: none.');
      expect(check.warning).toContain('SKIPPED, never run automatically: 20261216120000_a.sql.');
      expect(String(check.warning).match(/See CONTRIBUTING\.md/g)).toHaveLength(1);
      expect(check.warning).toMatch(/See CONTRIBUTING\.md[^.]*\.$/);
    });
  });
  describe('discount code check', () => {
    it('runs its query over the orders once for two polls close together, and shows no code text', async () => {
      let asked = 0;
      const codeDb = {
        many: async () => {
          asked++;
          return [{ code: 'PTS-SECRET9', stored: '2', held: '1' }];
        },
      } as unknown as Db;
      const db = fakeDb();
      const health = new HealthService(
        db,
        migrations,
        new SquareFreshnessService(db),
        new StuckPaymentsService(db),
        new CodeUsesCheckService(codeDb),
      );
      const [first, second] = [await health.report(), await health.report()];
      expect(asked).toBe(1);
      expect(first.body.checks.discountCodes).toMatchObject({ ok: false, differing: 1 });
      expect(second.body.checks.discountCodes).toEqual(first.body.checks.discountCodes);
      // /health is public: the whole answer names no code, not even the start of one
      const text = JSON.stringify(first.body);
      expect(text).not.toContain('PTS-SECRET9');
      expect(text).not.toContain('SECRET');
    });
  });
});
