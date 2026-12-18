import { mkdtempSync, readdirSync, readFileSync, writeFileSync, copyFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { Db } from '../../src/database/db.service.js';
import { MigrationService } from '../../src/database/migrations/migration.service.js';
import { createDatabase } from '../support/harness.js';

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
  return { pglite, service: new MigrationService(new Db(driver)) };
}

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
    await pglite.close();
  });

  it('stops at a failing migration, keeps earlier ones, and reports it', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'mig-'));
    for (const f of FILES) copyFileSync(join(SOURCE, f), join(dir, f));
    writeFileSync(
      join(dir, '20991231000000_broken.sql'),
      'create table public.oops (id int); select * from public.does_not_exist;',
    );
    writeFileSync(
      join(dir, '20991231000001_after.sql'),
      'create table public.after_broken (id int);',
    );
    process.env.MIGRATIONS_DIR = dir;
    const { pglite, service } = await productionLike(FILES.length);
    const res = await service.run();
    expect(res.state).toBe('failed');
    expect(res.message).toMatch(/^20991231000000_broken\.sql: .*does_not_exist/);
    expect(res.pending).toEqual(['20991231000000_broken.sql', '20991231000001_after.sql']);
    const oops = await pglite.query<{ t: string | null }>(
      "select to_regclass('public.oops')::text as t",
    );
    expect(oops.rows[0].t).toBeNull(); // the failed file was rolled back entirely
    process.env.MIGRATIONS_DIR = SOURCE;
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
