import 'reflect-metadata';
import { afterEach, describe, expect, it } from 'vitest';
import { Db, type DbDriver } from '../../database/db.service.js';
import { setLiveSales } from '../sales/live-sales.js';
import { BUYABLE_SQL, CatalogService } from './catalog.service.js';
import { SalePricesService } from './sale-prices.service.js';

/*
 * The category counts of the facets. Which product can be bought from stock, and whether a pre-order is still open, is decided by
 * the database (BUYABLE_SQL and the status; the end-to-end tests cover those rules), so the fake rows carry the answers and these
 * tests cover the counting.
 */

const category = (id: string, parent_id: string | null = null) => ({
  id,
  parent_id,
  name: id,
  sort_order: 0,
});
const product = (
  category_id: string | null,
  status: string,
  buyable: boolean,
  price_cents = 1000,
) => ({
  category: null,
  category_id,
  status,
  price_cents,
  buyable,
});

/** The facets of a shop holding these visible categories and products, and the statement that read the products. */
async function facetsOf(categories: object[], products: object[]) {
  let read = '';
  const driver: DbDriver = {
    query: <T extends object>(sql: string) => {
      const forCategories = sql.includes('store_categories');
      if (!forCategories) read = sql;
      return Promise.resolve({ rows: (forCategories ? categories : products) as unknown as T[] });
    },
    transaction: () => Promise.reject(new Error('not used')),
    close: () => Promise.resolve(),
  };
  const db = new Db(driver);
  const facets = await new CatalogService(db, new SalePricesService(db)).facets();
  const counts = Object.fromEntries(
    facets.shopCategories.map((c) => [c.id, { total: c.total, buyable: c.buyable }]),
  );
  return { counts, read };
}

afterEach(() => setLiveSales(null));

describe('facets: what can be bought now in each category', () => {
  it('counts open pre-orders, and is 0 for a category with only sold-out items or closed pre-orders', async () => {
    const { counts } = await facetsOf(
      [
        category('sold'),
        category('closed'),
        category('pre'),
        category('unpriced'),
        category('mixed'),
        category('empty'),
      ],
      [
        product('sold', 'out', false),
        product('closed', 'closed', false),
        product('pre', 'pre', false),
        product('unpriced', 'pre', false, 0),
        product('mixed', 'out', false),
        product('mixed', 'closed', false),
        product('mixed', 'pre', false),
        product('mixed', 'in', true),
        product('mixed', 'low', true),
        product(null, 'in', true),
      ],
    );
    expect(counts).toEqual({
      sold: { total: 1, buyable: 0 },
      closed: { total: 1, buyable: 0 },
      pre: { total: 1, buyable: 1 },
      unpriced: { total: 1, buyable: 0 },
      mixed: { total: 5, buyable: 3 },
    });
  });

  it('counts a subcategory in every category above it', async () => {
    const { counts } = await facetsOf(
      [category('top'), category('mid', 'top'), category('leaf', 'mid')],
      [product('leaf', 'in', true), product('mid', 'out', false), product('top', 'low', true)],
    );
    expect(counts).toEqual({
      top: { total: 3, buyable: 2 },
      mid: { total: 2, buyable: 1 },
      leaf: { total: 1, buyable: 1 },
    });
  });

  it('asks the database by the one buyable rule, also while a sale is live', async () => {
    const shop = [[category('a')], [product('a', 'in', true)]] as const;
    const usual = await facetsOf([...shop[0]], [...shop[1]]);
    setLiveSales({
      live: () => true,
      offer: () => null,
      ids: () => [],
      maxPercent: () => 0,
      fingerprint: () => '',
    });
    const sale = await facetsOf([...shop[0]], [...shop[1]]);
    expect(sale.read).not.toBe(usual.read);
    for (const { counts, read } of [usual, sale]) {
      expect(read).toContain(`(${BUYABLE_SQL}) as buyable`);
      expect(counts).toEqual({ a: { total: 1, buyable: 1 } });
    }
  });
});
