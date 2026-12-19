import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { Db } from '../../database/db.service.js';
import type {
  MigrationService,
  MigrationStatus,
} from '../../database/migrations/migration.service.js';
import { HealthService } from './health.service.js';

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
    const { ok, body } = await new HealthService(fakeDb(), migrations).report();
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
    const { ok, body } = await new HealthService(fakeDb(down), migrations).report();
    expect(ok).toBe(false);
    expect(body.status).toBe('degraded');
    expect(body.checks.database).toMatchObject({ ok: false, error: 'host_not_found' });
    expect(body.checks.schema).toEqual({ ok: false, error: 'database_unavailable' });
  });

  it('lists the missing required settings', async () => {
    delete process.env.DATABASE_URL;
    const { ok, body } = await new HealthService(fakeDb(), migrations).report();
    expect(ok).toBe(false);
    expect(body.checks.config).toEqual({ ok: false, missing: ['DATABASE_URL'] });
  });

  it('reports a missing table and how to fix it', async () => {
    const db = {
      one: async () => ({ ok: 1 }),
      many: async () =>
        TABLES_PRESENT.map((t) => (t.name === 'store_categories' ? { ...t, present: false } : t)),
    } as unknown as Db;
    const { ok, body } = await new HealthService(db, migrations).report();
    expect(ok).toBe(false);
    expect(body.checks.schema).toMatchObject({ ok: false, missingTables: ['store_categories'] });
    expect(body.checks.schema.hint).toContain('supabase/migrations');
  });

  it('reports which optional integrations are configured, without failing readiness', async () => {
    process.env.SQUARE_ACCESS_TOKEN = 't';
    process.env.SQUARE_APPLICATION_ID = 'a';
    process.env.SQUARE_LOCATION_ID = 'l';
    process.env.RESEND_API_KEY = 'k'; // FROM_EMAIL missing: email is not usable
    const { ok, body } = await new HealthService(fakeDb(), migrations).report();
    expect(ok).toBe(true);
    expect(body.integrations).toEqual({
      paypal: 'not_configured',
      square: 'configured',
      email: 'not_configured',
      cashierAi: 'not_configured',
      auditDrive: 'not_configured',
    });
  });

  it('never includes secrets in its output', async () => {
    process.env.SUPABASE_SERVICE_ROLE_KEY = 'super-secret-service-key';
    process.env.DATABASE_URL = 'postgres://user:hunter2@host/db';
    const text = JSON.stringify((await new HealthService(fakeDb(), migrations).report()).body);
    expect(text).not.toContain('super-secret-service-key');
    expect(text).not.toContain('hunter2');
  });

  describe('migrations check', () => {
    const withStatus = (status: MigrationStatus) =>
      new HealthService(fakeDb(), { status } as unknown as MigrationService).report();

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
});
