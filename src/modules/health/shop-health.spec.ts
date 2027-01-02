import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Db } from '../../database/db.service.js';
import type { MigrationService } from '../../database/migrations/migration.service.js';
import type { CodeUsesCheckService } from '../discounts/code-uses-check.service.js';
import type { StuckPaymentsService } from '../payments/stuck-payments.service.js';
import type { SquareFreshnessService } from '../square-sync/square-freshness.service.js';
import { HealthService, SHOP_CHECKS_MS, type Check } from './health.service.js';
import { judge, ShopHealthService } from './shop-health.js';

const GOOD: Record<string, Check> = {
  config: { ok: true, missing: [] },
  database: { ok: true },
  schema: { ok: true },
  migrations: { ok: true, state: 'ok' },
  auth: { ok: true },
  storage: { ok: true },
  squareStock: { ok: true },
  payments: { ok: true, stuck: 0 },
  discountCodes: { ok: true },
};
const DOWN = { ok: false, error: 'database_unavailable' };
const DATABASE_DOWN = {
  database: { ok: false, error: 'timeout' },
  schema: DOWN,
  migrations: { ok: false, state: 'skipped' },
  squareStock: DOWN,
  payments: DOWN,
  discountCodes: DOWN,
};

/** The checks as the next run finds them, and how many runs there were. */
function fake() {
  const state = {
    checks: {} as Record<string, Check>,
    runs: 0,
    wait: Promise.resolve() as Promise<unknown>,
  };
  const service = new ShopHealthService({
    shopChecks: async () => {
      state.runs++;
      const checks = { ...GOOD, ...state.checks };
      await state.wait;
      return { checks, integrations: { square: 'configured', email: 'configured' } };
    },
  } as unknown as HealthService);
  return { state, service };
}
const names = (lines: { check: string }[]) => lines.map((l) => l.check);

beforeEach(() => {
  vi.useFakeTimers({ now: new Date('2027-01-05T18:00:00Z') });
});
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe('GET /health/shop', () => {
  it('is ok when nothing is wrong', async () => {
    expect(await fake().service.report()).toEqual({
      success: true,
      status: 'ok',
      problems: [],
      notes: [],
      time: '2027-01-05T18:00:00.000Z',
    });
  });

  it.each([
    ['payments', { payments: { ok: false, stuck: 1 } }],
    ['migrations', { migrations: { ok: false, state: 'failed' } }],
    ['migrations', { migrations: { ok: false, state: 'gaps' } }],
    ['config', { config: { ok: false, missing: ['DATABASE_URL'] } }],
    ['squareStock', { squareStock: { ok: false, syncIntervalMinutes: 0 } }],
  ])('reports %s at once', async (name, checks) => {
    const { state, service } = fake();
    state.checks = checks;
    const answer = await service.report();
    expect(answer).toMatchObject({ success: false, status: 'attention' });
    expect(names(answer.problems)).toEqual([name]);
  });

  it.each([
    ['database', DATABASE_DOWN],
    ['auth', { auth: { ok: false, error: 'unreachable' } }],
    ['schema', { schema: { ok: false, missingTables: ['profiles'] } }],
    ['payments', { payments: { ok: false, error: 'timeout' } }],
    ['squareStock', { squareStock: { ok: false, error: 'timeout' } }],
  ])('reports %s only when a second check in a row sees it', async (name, checks) => {
    const { state, service } = fake();
    state.checks = checks;
    const first = await service.report();
    expect(first).toMatchObject({ success: true, status: 'ok', problems: [] });
    expect(names(first.notes)).toEqual([name]);
    vi.advanceTimersByTime(30_000);
    const second = await service.report();
    expect(second.success).toBe(false);
    expect(names(second.problems)).toEqual([name]);
    // and it clears with the first good check
    state.checks = {};
    vi.advanceTimersByTime(30_000);
    expect(await service.report()).toMatchObject({ success: true, problems: [], notes: [] });
  });

  it('starts over when a good check comes between two failures', async () => {
    const { state, service } = fake();
    for (const checks of [DATABASE_DOWN, {}, DATABASE_DOWN]) {
      state.checks = checks;
      expect((await service.report()).success).toBe(true);
      vi.advanceTimersByTime(30_000);
    }
    expect((await service.report()).success).toBe(false);
  });

  it('never alarms for photo uploads, discount codes, optional settings or a server still starting', () => {
    const found = judge({
      ...GOOD,
      storage: { ok: false, error: 'bucket_missing' },
      discountCodes: { ok: false, differing: 2 },
      migrations: { ok: false, state: 'not-run' },
    });
    expect(found.map((f) => [f.check, f.when])).toEqual([
      ['migrations', 'never'],
      ['storage', 'never'],
      ['discountCodes', 'never'],
    ]);
  });

  it('reuses an answer for 30 seconds', async () => {
    const { state, service } = fake();
    const first = await service.report();
    vi.advanceTimersByTime(29_999);
    expect(await service.report()).toBe(first);
    expect(state.runs).toBe(1);
    vi.advanceTimersByTime(1);
    await service.report();
    expect(state.runs).toBe(2);
  });

  it('runs one check at a time: requests that arrive during it share its answer', async () => {
    const { state, service } = fake();
    let finish!: () => void;
    state.wait = new Promise<void>((resolve) => (finish = resolve));
    const asked = [service.report(), service.report(), service.report()];
    finish();
    const [a, b, c] = await Promise.all(asked);
    expect(a).toBe(b);
    expect(b).toBe(c);
    expect(state.runs).toBe(1);
  });

  it('says nothing private: no detail of a check reaches the answer', async () => {
    const { state, service } = fake();
    state.checks = Object.fromEntries(
      Object.keys(GOOD).map((name) => [
        name,
        {
          ok: false,
          state: 'failed',
          warning: 'order 1234 of hana@example.com for $56.78',
          missing: ['SECRET_KEY'],
        },
      ]),
    );
    state.checks.database = { ok: true };
    const text = JSON.stringify(await service.report());
    expect(text).not.toMatch(/1234|hana|@|\$|SECRET_KEY/);
  });
});

describe('the checks behind it', () => {
  const saved = { ...process.env };
  const hang = () => new Promise<never>(() => {});
  /** The real HealthService with the given database and payments, and no Supabase. */
  const health = (db: object, payments: () => Promise<unknown>) =>
    new HealthService(
      db as Db,
      { status: { state: 'ok' } } as unknown as MigrationService,
      { report: async () => ({ ok: true }) } as unknown as SquareFreshnessService,
      { report: payments } as unknown as StuckPaymentsService,
      { report: async () => ({ ok: true }) } as unknown as CodeUsesCheckService,
    );
  beforeEach(() => {
    process.env.NODE_ENV = 'test';
    process.env.AUTH_DEV_LOGIN = 'true';
    process.env.DATABASE_URL = 'postgres://x';
  });
  afterEach(() => {
    for (const key of Object.keys(process.env)) if (!(key in saved)) delete process.env[key];
    Object.assign(process.env, saved);
  });

  it('answers within 15 seconds when everything hangs, each part named', async () => {
    delete process.env.AUTH_DEV_LOGIN;
    Object.assign(process.env, {
      SUPABASE_URL: 'https://x.supabase.co',
      SUPABASE_PUBLISHABLE_KEY: 'k',
      SUPABASE_SERVICE_ROLE_KEY: 'k',
    });
    vi.spyOn(globalThis, 'fetch').mockImplementation(hang);
    const asked = health({ one: hang, many: hang }, hang).shopChecks();
    await vi.advanceTimersByTimeAsync(15_000);
    const { checks } = await asked;
    for (const name of ['database', 'auth', 'storage', 'schema', 'payments'])
      expect(checks[name].ok).toBe(false);
    expect(
      judge(checks)
        .filter((f) => f.when !== 'never')
        .map((f) => [f.check, f.when]),
    ).toEqual([
      ['database', 'twice'],
      ['auth', 'twice'],
    ]);
  });

  it('gives a check that has not finished in time as a timeout, and keeps the others', async () => {
    // a slow database leaves the tables' check, which has no limit of its own, unanswered at the deadline
    const asked = health({ one: async () => ({ ok: 1 }), many: hang }, async () => ({
      ok: true,
    })).shopChecks();
    await vi.advanceTimersByTimeAsync(SHOP_CHECKS_MS);
    const { checks } = await asked;
    expect(checks.schema).toEqual({ ok: false, error: 'timeout' });
    expect(checks.payments).toEqual({ ok: true });
    expect(checks.migrations.ok).toBe(true);
  });

  it('is ok in local development without Supabase', async () => {
    const db = {
      one: async () => ({ ok: 1 }),
      many: async () => [{ name: 'profiles', present: true }],
    };
    const answer = await new ShopHealthService(health(db, async () => ({ ok: true }))).report();
    expect(answer).toMatchObject({ success: true, problems: [] });
  });
});
