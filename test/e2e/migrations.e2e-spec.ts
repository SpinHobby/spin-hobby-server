import type { PGlite } from '@electric-sql/pglite';
import {
  copyFileSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Logger } from '@nestjs/common';
import request from 'supertest';
import { afterEach, beforeEach, describe, expect, it, vi, type MockInstance } from 'vitest';
import { Db } from '../../src/database/db.service.js';
import { MigrationService } from '../../src/database/migrations/migration.service.js';
import { createApp, createDatabase, seedProduct, signUp } from '../support/harness.js';

const SOURCE = join(import.meta.dirname, '..', '..', 'supabase', 'migrations');
const FILES = readdirSync(SOURCE)
  .filter((f) => f.endsWith('.sql'))
  .sort();

/** A database that looks like production: only the first N migrations applied and recorded by the Supabase CLI. */
async function productionLike(appliedCount: number) {
  const { pglite, driver } = await createDatabase({ migrations: FILES.slice(0, appliedCount) });
  await pglite.exec(`create schema supabase_migrations;
    create table supabase_migrations.schema_migrations (version text primary key, statements text[], name text);`);
  for (const f of FILES.slice(0, appliedCount)) {
    await pglite.query(
      'insert into supabase_migrations.schema_migrations (version, name) values ($1, $2)',
      [f.slice(0, 14), f.slice(15, -4)],
    );
  }
  return { pglite, driver, service: new MigrationService(new Db(driver)) };
}

/** The copies made by the running test, removed when it ends. */
const copies: string[] = [];

/** A copy of the real migrations plus `extra` files, as MIGRATIONS_DIR. */
function migrationsWith(extra: Record<string, string>) {
  const dir = mkdtempSync(join(tmpdir(), 'mig-'));
  copies.push(dir);
  for (const f of FILES) copyFileSync(join(SOURCE, f), join(dir, f));
  for (const [file, sql] of Object.entries(extra)) writeFileSync(join(dir, file), sql);
  process.env.MIGRATIONS_DIR = dir;
}

/** An older file merged after a newer one ran: a gap the runner must skip, loudly. */
const GAP = '20261130235959_gap_table.sql';
const NEWER = '20991231000002_newer.sql';

const tableExists = async (pglite: PGlite, name: string) =>
  (await pglite.query<{ t: string | null }>(`select to_regclass('public.${name}')::text as t`))
    .rows[0].t !== null;

let errors: MockInstance<Logger['error']>;
const errorLines = (): string[] => errors.mock.calls.map((c) => String(c[0]));
beforeEach(() => {
  errors = vi.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);
});
afterEach(() => {
  errors.mockRestore();
  process.env.MIGRATIONS_DIR = SOURCE;
  for (const dir of copies.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe('migrations on start', () => {
  it('applies only migrations newer than the recorded history, once', async () => {
    process.env.MIGRATIONS_DIR = SOURCE;
    const { pglite, service } = await productionLike(2);
    const first = await service.run();
    expect(first.state).toBe('ok');
    expect(first.applied).toEqual(FILES.slice(2));
    const tables = await pglite.query<{ t: string | null }>(
      "select to_regclass('public.store_categories')::text as t",
    );
    expect(tables.rows[0].t).toBe('store_categories');
    const bucket = await pglite.query(
      "select public from storage.buckets where id = 'product-images'",
    );
    expect(bucket.rows).toEqual([{ public: true }]);
    const history = await pglite.query<{ version: string; name: string }>(
      'select version, name from supabase_migrations.schema_migrations order by version',
    );
    expect(history.rows.map((r) => r.version)).toEqual(FILES.map((f) => f.slice(0, 14)));
    expect(history.rows.at(-1)!.name).toBe(FILES.at(-1)!.slice(15, -4));

    const again = await service.run();
    expect(again).toMatchObject({ state: 'ok', applied: [], pending: [] });
    // Nothing skipped or failed: the status has exactly the fields it always had, and no error is logged.
    expect(first).toEqual({
      state: 'ok',
      applied: FILES.slice(2),
      pending: [],
      latest: FILES.at(-1)!.slice(0, 14),
    });
    expect(again).toEqual({
      state: 'ok',
      applied: [],
      pending: [],
      latest: FILES.at(-1)!.slice(0, 14),
    });
    expect(errors).not.toHaveBeenCalled();
    await pglite.close();
  });

  it('stops at a failing migration, keeps earlier ones, and reports it', async () => {
    migrationsWith({
      '20991230000000_first.sql': 'create table public.before_broken (id int);',
      '20991231000000_broken.sql':
        'create table public.oops (id int); select * from public.does_not_exist;',
      '20991231000001_after.sql': 'create table public.after_broken (id int);',
    });
    const { pglite, service } = await productionLike(FILES.length);
    const res = await service.run();
    expect(res.state).toBe('failed');
    expect(res.message).toMatch(/^20991231000000_broken\.sql: .*does_not_exist/);
    expect(res.applied).toEqual(['20991230000000_first.sql']);
    expect(res.pending).toEqual(['20991231000000_broken.sql', '20991231000001_after.sql']);
    expect(res.failed).toBe('20991231000000_broken.sql');
    expect(res.notRun).toEqual(['20991231000001_after.sql']);
    expect(await tableExists(pglite, 'before_broken')).toBe(true); // committed
    expect(await tableExists(pglite, 'oops')).toBe(false); // the failed file was rolled back entirely
    expect(await tableExists(pglite, 'after_broken')).toBe(false); // never attempted
    const history = await pglite.query<{ version: string }>(
      'select version from supabase_migrations.schema_migrations order by version desc limit 1',
    );
    expect(history.rows[0].version).toBe('20991230000000');
    expect(errorLines()).toContainEqual(
      expect.stringContaining(
        'Migration 20991231000000_broken.sql FAILED and was rolled back. Applied and kept this start: 20991230000000_first.sql. ' +
          'Not tried after it: 20991231000001_after.sql. The API is starting anyway',
      ),
    );
    await pglite.close();
  });

  it('skips an older file missing from the history, runs the newer one, and logs the skip as an error', async () => {
    migrationsWith({
      [GAP]: 'create table public.gap_table (id int);',
      [NEWER]: 'create table public.newer_table (id int);',
    });
    const { pglite, service } = await productionLike(FILES.length);
    const res = await service.run();
    expect(res).toMatchObject({ state: 'gaps', applied: [NEWER], pending: [GAP], skipped: [GAP] });
    expect(await tableExists(pglite, 'gap_table')).toBe(false); // still never run by itself
    expect(await tableExists(pglite, 'newer_table')).toBe(true);
    const line = errorLines().find((l) => l.includes('SKIPPED'));
    expect(line).toContain(GAP);
    expect(line).toContain('supabase db push --include-all --dry-run --remote=');
    expect(line).toContain('Releasing branches with migrations');

    const again = await service.run(); // the next start reports it again and still does not run it
    expect(again).toMatchObject({ state: 'gaps', applied: [], skipped: [GAP] });
    expect(await tableExists(pglite, 'gap_table')).toBe(false);
    await pglite.close();
  });

  it('does nothing without Supabase migration history', async () => {
    process.env.MIGRATIONS_DIR = SOURCE;
    const { pglite, driver } = await createDatabase({ migrations: FILES.slice(0, 2) });
    const res = await new MigrationService(new Db(driver)).run();
    expect(res.state).toBe('skipped');
    expect(
      (
        await pglite.query<{ t: string | null }>(
          "select to_regclass('public.store_categories')::text as t",
        )
      ).rows[0].t,
    ).toBeNull();
    await pglite.close();
  });
});

describe('20261218010000_order_refunds', () => {
  it('copies existing refunds in once per distinct amount, so a refund the shop recorded twice counts once', async () => {
    const FILE = '20261218010000_order_refunds.sql';
    const { pglite } = await createDatabase({ migrations: FILES.filter((f) => f < FILE) });
    const order = async (status: string, total: number) =>
      (
        await pglite.query<{ id: number }>(
          `insert into public.orders (status, provider, subtotal_cents, shipping_cents, total_cents, shipping_method, billing_email, billing_address, shipping_address)
           values ($1, 'square', $2, 0, $2, 'standard', 'fan@example.com', '{}', '{}') returning id`,
          [status, total],
        )
      ).rows[0].id;
    const twice = await order('paid', 6194);
    const full = await order('refunded', 3000);
    const none = await order('paid', 1000);
    for (const [id, data] of [
      [twice, { amount_cents: 500 }],
      [twice, { amount_cents: 500 }], // the old key spin-hobby-refund-{order}-500: Square refunded this once
      [twice, { amount_cents: 700 }],
      [full, { amount_cents: 3000 }],
      [none, { note: 'no amount' }],
    ] as const)
      await pglite.query(
        "insert into public.order_events (order_id, event_type, data) values ($1, 'refunded', $2)",
        [id, JSON.stringify(data)],
      );
    await pglite.exec(readFileSync(join(SOURCE, FILE), 'utf8'));
    const rows = await pglite.query(
      'select order_id, seq, amount_cents, status from public.order_refunds order by order_id, seq',
    );
    expect(rows.rows).toEqual([
      { order_id: twice, seq: 1, amount_cents: 500, status: 'completed' },
      { order_id: twice, seq: 2, amount_cents: 700, status: 'completed' },
      { order_id: full, seq: 1, amount_cents: 3000, status: 'completed' },
    ]);
    const columns = await pglite.query(
      "select 1 from information_schema.columns where table_name = 'orders' and column_name = 'restocked_at'",
    );
    expect(columns.rows).toHaveLength(1);
    await pglite.close();
  });
});

describe('20261218020000_order_shop_restocked_at', () => {
  it('adds an empty shop_restocked_at to existing orders and is safe to run twice', async () => {
    const FILE = '20261218020000_order_shop_restocked_at.sql';
    const { pglite } = await createDatabase({ migrations: FILES.filter((f) => f < FILE) });
    await pglite.query(
      `insert into public.orders (status, provider, subtotal_cents, shipping_cents, total_cents, shipping_method, billing_email, billing_address, shipping_address)
       values ('refunded', 'square', 1000, 0, 1000, 'standard', 'fan@example.com', '{}', '{}')`,
    );
    const sql = readFileSync(join(SOURCE, FILE), 'utf8');
    await pglite.exec(sql);
    await pglite.exec(sql);
    const rows = await pglite.query('select shop_restocked_at from public.orders');
    expect(rows.rows).toEqual([{ shop_restocked_at: null }]);
    await pglite.close();
  });
});

describe('20270102120000_updated_at_only_on_change', () => {
  it('dates each count from its latest paid order, or from when the product was added', async () => {
    const FILE = '20270102120000_updated_at_only_on_change.sql';
    const { pglite } = await createDatabase({ migrations: FILES.filter((f) => f < FILE) });
    for (const id of ['SOLD', 'NEVER']) {
      await pglite.query(
        "insert into public.catalog_products (square_item_id, name, source) values ($1, $1, 'square')",
        [id],
      );
      await pglite.query(
        "insert into public.catalog_variations (square_variation_id, square_item_id, price_cents, created_at) values ($1, $1, 1000, '2026-10-01T00:00:00Z')",
        [id],
      );
      await pglite.query(
        'insert into public.inventory_snapshots (square_variation_id, quantity) values ($1, 0)',
        [id],
      );
    }
    for (const paidAt of ['2026-12-05T00:00:00Z', '2026-12-20T00:00:00Z', null])
      await pglite.query(
        `with o as (
           insert into public.orders (status, provider, paid_at, subtotal_cents, shipping_cents, total_cents, shipping_method, billing_email, billing_address, shipping_address)
           values ('paid', 'square', $1, 1000, 0, 1000, 'standard', 'fan@example.com', '{}', '{}') returning id)
         insert into public.order_items (order_id, square_item_id, square_variation_id, name, unit_price_cents, quantity)
         select id, 'SOLD', 'SOLD', 'Sold', 1000, 1 from o`,
        [paidAt],
      );
    const sql = readFileSync(join(SOURCE, FILE), 'utf8');
    await pglite.exec(sql);
    const dates = async () =>
      (
        await pglite.query(
          "select square_variation_id as id, to_char(updated_at at time zone 'UTC', 'YYYY-MM-DD') as day from public.inventory_snapshots order by 1",
        )
      ).rows;
    const expected = [
      { id: 'NEVER', day: '2026-10-01' },
      { id: 'SOLD', day: '2026-12-20' },
    ];
    expect(await dates()).toEqual(expected);
    await pglite.exec(sql); // safe to run twice
    expect(await dates()).toEqual(expected);
    await pglite.close();
  });
});

/** Whether a signed-in or anonymous account may select from the table, and how many policies are there to let one. */
const directReads = async (pglite: PGlite, table: string) =>
  (
    await pglite.query<{ can: boolean; policies: number }>(
      `select has_any_column_privilege('authenticated', 'public.' || $1, 'select')
              or has_any_column_privilege('anon', 'public.' || $1, 'select') as can,
              (select count(*)::int from pg_policies
                where schemaname = 'public' and tablename = $1) as policies`,
      [table],
    )
  ).rows[0];

describe('20261223132500_orders_private_and_proof_index', () => {
  it('ends direct reads of existing orders, indexes the checkout proof, keeps every row, and is safe to run twice', async () => {
    const FILE = '20261223132500_orders_private_and_proof_index.sql';
    const { pglite } = await createDatabase({ migrations: FILES.filter((f) => f < FILE) });
    await pglite.exec(
      `insert into public.orders (status, provider, subtotal_cents, shipping_cents, total_cents, shipping_method, billing_email, billing_address, shipping_address, provider_metadata)
       values ('paid', 'square', 1000, 0, 1000, 'standard', 'fan@example.com', '{}', '{}', '{"hold_token_hash": "abc"}'),
              ('paid', 'square', 2000, 0, 2000, 'standard', 'fan@example.com', '{}', '{}', '{}');
       insert into public.order_items (order_id, square_item_id, square_variation_id, name, unit_price_cents, quantity)
       select id, 'FIG', 'FIG_V', 'Figure', 1000, 1 from public.orders;`,
    );
    const rows = async () => [
      (await pglite.query('select * from public.orders order by id')).rows,
      (await pglite.query('select * from public.order_items order by id')).rows,
    ];
    const before = await rows();
    for (const table of ['orders', 'order_items'])
      expect(await directReads(pglite, table)).toEqual({ can: true, policies: 1 });
    const sql = readFileSync(join(SOURCE, FILE), 'utf8');
    for (const run of ['first', 'second']) {
      await pglite.exec(sql);
      for (const table of ['orders', 'order_items'])
        expect(await directReads(pglite, table), run).toEqual({ can: false, policies: 0 });
      expect(await rows(), run).toEqual(before);
      const index = await pglite.query(
        "select 1 from pg_indexes where tablename = 'orders' and indexname = 'orders_hold_token_idx'",
      );
      expect(index.rows, run).toHaveLength(1);
    }
    await pglite.close();
  });
});

describe('20261225090500_traffic_tests', () => {
  it('adds a table closed to anonymous and signed-in accounts, and is safe to run twice', async () => {
    const FILE = '20261225090500_traffic_tests.sql';
    const { pglite } = await createDatabase({ migrations: FILES.filter((f) => f < FILE) });
    const sql = readFileSync(join(SOURCE, FILE), 'utf8');
    for (const run of ['first', 'second']) {
      await pglite.exec(sql);
      expect(await directReads(pglite, 'analytics_tests_daily'), run).toEqual({
        can: false,
        policies: 0,
      });
      const { rows } = await pglite.query(
        "select relrowsecurity from pg_class where oid = 'public.analytics_tests_daily'::regclass",
      );
      expect(rows, run).toEqual([{ relrowsecurity: true }]);
    }
    await pglite.close();
  });
});

describe('20270102130000_moved_products', () => {
  it('records where products already moved went, is closed to direct reads, and is safe to run twice', async () => {
    const FILE = '20270102130000_moved_products.sql';
    const { pglite } = await createDatabase({ migrations: FILES.filter((f) => f < FILE) });
    const admin = await signUp(pglite, 'mover@example.com', 'staff');
    await seedProduct(pglite, { id: 'SQ1', name: 'Moved', category: 'Other', priceCents: 1000 });
    await seedProduct(pglite, { id: 'SQ2', name: 'Free', category: 'Other', priceCents: 1000 });
    // Square keeps no count for this one
    await pglite.query(
      "insert into public.inventory_snapshots (square_variation_id, quantity) values ('SQ2_V', null)",
    );
    const log = (action: string, target: string, squareId: string, at: string) =>
      pglite.query(
        'insert into public.admin_logs (admin_id, action, target, data, created_at) values ($1, $2, $3, $4, $5)',
        [admin.id, action, target, JSON.stringify({ squareId }), at],
      );
    await log('product.moved_to_square', 'manual-a', 'SQ1', '2026-11-01T10:00:00Z');
    await log('product.moved_to_square', 'manual-b', 'SQ-GONE', '2026-11-02T10:00:00Z'); // no longer here
    await log('product.moved_to_square', 'manual-d', 'SQ2', '2026-11-04T10:00:00Z');
    await log('product.hidden', 'manual-c', 'SQ1', '2026-11-03T10:00:00Z');
    const sql = readFileSync(join(SOURCE, FILE), 'utf8');
    for (const run of ['first', 'second']) {
      await pglite.exec(sql);
      const { rows } = await pglite.query<{ moved_at: Date }>(
        'select * from public.moved_products order by old_item_id',
      );
      expect(
        rows.map((r) => ({ ...r, moved_at: new Date(r.moved_at).toISOString() })),
        run,
      ).toEqual([
        {
          old_item_id: 'manual-a',
          old_variation_id: 'manual-a-v',
          square_item_id: 'SQ1',
          square_variation_id: 'SQ1_V',
          stock_tracked: true,
          moved_at: '2026-11-01T10:00:00.000Z',
        },
        {
          old_item_id: 'manual-d',
          old_variation_id: 'manual-d-v',
          square_item_id: 'SQ2',
          square_variation_id: 'SQ2_V',
          stock_tracked: false,
          moved_at: '2026-11-04T10:00:00.000Z',
        },
      ]);
      expect(await directReads(pglite, 'moved_products'), run).toEqual({ can: false, policies: 0 });
    }
    await pglite.close();
  });
});

/** The whole API starting on such a database: it starts, and GET /health shows the problem without going 503. */
describe('migrations on /health', () => {
  const saved = { ...process.env };
  afterEach(() => {
    for (const key of Object.keys(process.env)) if (!(key in saved)) delete process.env[key];
    Object.assign(process.env, saved);
  });

  async function boot(extra: Record<string, string>) {
    migrationsWith(extra);
    process.env.DATABASE_URL = 'postgresql://unused-in-tests'; // the test DB driver is injected; this switches the runner on
    process.env.AUTH_DEV_LOGIN = 'true'; // no Supabase calls from the health checks
    const { pglite, driver } = await productionLike(FILES.length);
    const app = await createApp(driver);
    return { pglite, app, http: request(app.getHttpServer()) };
  }

  it('shows skipped files as a not-ok migrations check while the shop stays up', async () => {
    const { pglite, app, http } = await boot({
      [GAP]: 'create table public.gap_table (id int);',
      [NEWER]: 'create table public.newer_table (id int);',
    });
    try {
      await http.get('/health/live').expect(200);
      const res = await http.get('/health').expect(200);
      expect(res.body.status).toBe('ok');
      expect(res.body.checks.migrations).toMatchObject({
        ok: false,
        state: 'gaps',
        applied: [NEWER],
        skipped: [GAP],
      });
      expect(res.body.checks.migrations.warning).toContain(
        `SKIPPED, never run automatically: ${GAP}`,
      );
      expect(errorLines().some((l) => l.includes('SKIPPED') && l.includes(GAP))).toBe(true);
    } finally {
      await app.close();
      await pglite.close();
    }
  });

  it('starts anyway after a failed migration and names what did and did not run', async () => {
    const { pglite, app, http } = await boot({
      '20991230000000_first.sql': 'create table public.before_broken (id int);',
      '20991231000000_broken.sql': 'select * from public.does_not_exist;',
      '20991231000001_after.sql': 'create table public.after_broken (id int);',
    });
    try {
      await http.get('/health/live').expect(200); // the API started
      await http.get('/products').expect(200); // and serves the shop on the schema it has
      const res = await http.get('/health').expect(200);
      expect(res.body.checks.migrations).toMatchObject({
        ok: false,
        state: 'failed',
        applied: ['20991230000000_first.sql'],
        failed: '20991231000000_broken.sql',
        notRun: ['20991231000001_after.sql'],
      });
      expect(res.body.checks.migrations.warning).toContain(
        'Migration 20991231000000_broken.sql FAILED and was rolled back; not tried after it: 20991231000001_after.sql.',
      );
    } finally {
      await app.close();
      await pglite.close();
    }
  });
});

describe('orders, their items and their history', () => {
  it.each(['orders', 'order_items', 'order_events'])(
    '%s cannot be read directly by a signed-in account, only through the API',
    async (table) => {
      const { pglite } = await createDatabase();
      expect(await directReads(pglite, table)).toEqual({ can: false, policies: 0 });
      await pglite.close();
    },
  );
});
