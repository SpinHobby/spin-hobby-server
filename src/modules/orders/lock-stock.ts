import type { Db, Queryable } from '../../database/db.service.js';

/**
 * Makes everything that sells these variations (checkouts, charges, moving a product to Square) take turns until `tx` ends. Taken in
 * sorted order, so two of them can never wait for each other, and before any order's row is locked.
 */
export async function lockStock(db: Db, variationIds: string[], tx: Queryable): Promise<void> {
  for (const id of [...variationIds].sort())
    await db.exec('select pg_advisory_xact_lock(hashtext($1))', [`stock:${id}`], tx);
}
