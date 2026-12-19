import 'reflect-metadata';
import { afterEach, describe, expect, it } from 'vitest';
import { Db, type DbDriver } from '../../database/db.service.js';
import { setLiveSales, shownPrice, type LiveSales, type SaleRow } from '../sales/live-sales.js';
import { isLive, saleOffer, type SaleRule } from '../sales/sale-price.js';
import { CatalogService } from './catalog.service.js';
import type { ProductQuery } from './dto/product-query.dto.js';
import { RecommendationsService } from './recommendations.service.js';
import { SalePricesService, salePriceSql } from './sale-prices.service.js';

/*
 * The catalog compares a live sale's price, and only while one is live: with no sale (or the switch off, which registers no
 * LiveSales at all) every statement and value it sends is the same as before; with one, the only change is the price column
 * read through the sale prices, which come from shownPrice(), the call that prices the products in the answer.
 */

const hour = 3_600_000;
const rule = (over: Partial<SaleRule>): SaleRule => ({
  id: 's1',
  name: 'Boxing Week',
  percentOff: 20,
  scope: 'all',
  excludePreorders: true,
  excludeOwnSale: true,
  startsAt: new Date(Date.now() - hour),
  endsAt: new Date(Date.now() + hour),
  ...over,
});

/** The pricing facts the fake database holds: a figure, a badge with odd cents, a pre-order and one with its own sale price. */
const ROWS: SaleRow[] = [
  {
    id: 'FIG',
    price_cents: 10000,
    compare_at_cents: null,
    status: 'in',
    series: 'Vocaloid',
    category: 'Prize Figures',
    category_id: null,
  },
  {
    id: 'BDG',
    price_cents: 1999,
    compare_at_cents: null,
    status: 'in',
    series: null,
    category: 'Badges',
    category_id: null,
  },
  {
    id: 'PRE',
    price_cents: 22900,
    compare_at_cents: null,
    status: 'pre',
    series: 'Vocaloid',
    category: 'Scale Figures',
    category_id: null,
  },
  {
    id: 'OWN',
    price_cents: 6400,
    compare_at_cents: 7900,
    status: 'in',
    series: null,
    category: 'Chibi Figures',
    category_id: null,
  },
];

/** A LiveSales over fixed rules, priced by THE rule (sale-price.ts), as SalesService does. */
function liveSales(rules: SaleRule[]): LiveSales {
  const offer = (row: SaleRow) =>
    saleOffer(
      {
        id: row.id,
        priceCents: row.price_cents,
        compareAtCents: row.compare_at_cents,
        preorder: row.status === 'pre' || row.status === 'closed',
        series: row.series,
        categoryLineage: [],
        sectionText: row.category ?? '',
      },
      rules,
      Date.now(),
    );
  return {
    live: () => rules.some((r) => isLive(r, Date.now())),
    offer,
    ids: () => ROWS.filter((r) => offer(r)).map((r) => r.id),
    maxPercent: () => 0,
    fingerprint: () => '',
  };
}

type Sent = [string, unknown[]];

/** Runs the catalog's comparing queries against a database that records what it is sent. */
async function record() {
  const sent: Sent[] = [];
  const driver: DbDriver = {
    query: <T extends object>(sql: string, params: unknown[] = []) => {
      sent.push([sql, params]);
      const rows = sql.includes('select id, price_cents, compare_at_cents') ? ROWS : [];
      return Promise.resolve({ rows: rows as unknown as T[] });
    },
    transaction: () => Promise.reject(new Error('not used')),
    close: () => Promise.resolve(),
  };
  const db = new Db(driver);
  const prices = new SalePricesService(db);
  const catalog = new CatalogService(db, prices);
  const queries: ProductQuery[] = [
    {},
    { sort: 'price_asc' },
    { sort: 'price_desc', min: '25', max: '75' },
    { min: '0', max: '25', group: 'figures' },
    { group: 'sale', sort: 'price_asc' },
    { q: 'miku under $50' },
    { q: 'figure', sort: 'price_desc', min: '10' },
    { sort: 'variety', max: '80' },
    { status: 'in,low', min: '150' },
    // a number that is no price ("1/7 scale") compares nothing: what parseSearch read decides, not the digits
    { q: 'miku 1/7 scale 2024' },
  ];
  for (const q of queries) await catalog.productPage(q);
  await catalog.facets();
  await new RecommendationsService(db, prices).addOns(['A1']);
  return sent;
}

/** A statement sent during a sale, with the sale prices put back to the plain column and their value taken out. */
function withoutSale([sql, params]: Sent, json: string): Sent {
  const at = params.indexOf(json);
  if (at < 0) return [sql, params];
  const n = at + 1;
  const plain = sql
    .split(salePriceSql(`$${n}`))
    .join('price_cents')
    .split(salePriceSql(`$${n}`, 'p'))
    .join('p.price_cents')
    .replace(/\$(\d+)/g, (m, d: string) => (Number(d) > n ? `$${Number(d) - 1}` : m));
  return [plain, params.filter((_, i) => i !== at)];
}

afterEach(() => setLiveSales(null));

describe('sale prices in the catalog', () => {
  it('with no sale running, or the switch off, sends exactly the SQL and values it sent before', async () => {
    setLiveSales(null); // SALE_EVENTS off: nothing registers
    const off = await record();
    setLiveSales(
      liveSales([
        rule({ startsAt: new Date(Date.now() + hour), endsAt: new Date(Date.now() + 2 * hour) }),
      ]),
    );
    const scheduled = await record();
    setLiveSales(
      liveSales([
        rule({ startsAt: new Date(Date.now() - 2 * hour), endsAt: new Date(Date.now() - hour) }),
      ]),
    );
    const ended = await record();
    expect(scheduled).toEqual(off);
    expect(ended).toEqual(off);
    // and nothing is read to price the products
    expect(off.some(([sql]) => sql.includes('select id, price_cents, compare_at_cents'))).toBe(
      false,
    );
  });

  it('during a sale reads the prices once per question, and only swaps the price compared and sorted by', async () => {
    setLiveSales(null);
    const off = await record();
    setLiveSales(liveSales([rule({})]));
    const json = JSON.stringify({ FIG: 8000, BDG: 1600 });
    const live = await record();
    const pricing = live.filter(([sql]) =>
      sql.includes('select id, price_cents, compare_at_cents'),
    );
    // one read per question that compares prices (8 of the 9 lists, the add-ons; the facets price their own rows), never one
    // per product; plain browsing (the first list: no bound, no price sort) reads none
    expect(pricing).toHaveLength(9);
    expect(live[0]).toEqual(off[0]);
    const rest = live.filter((s) => !pricing.includes(s));
    expect(rest).toHaveLength(off.length);
    // the facets' read takes the fields a sale price needs
    const facets = rest.findIndex(([sql]) => sql.includes('series, price_cents, compare_at_cents'));
    expect(facets).toBeGreaterThan(-1);
    rest.forEach((s, i) => {
      if (i === facets) return;
      const plain = withoutSale(s, json);
      // the Sale section also lists what the sale prices name, instead of the sales' own list of ids
      if (plain[0].includes('compare_at_cents > price_cents or')) {
        expect(plain[0]).toContain('(compare_at_cents > price_cents or ($');
        return;
      }
      expect(plain).toEqual(off[i]);
    });
    // a price sort, filter and search bound all read the sale price
    const sorted = rest.find(([sql]) => sql.includes('asc, id limit'))!;
    expect(sorted[0]).toContain(`${salePriceSql('$1')} asc, id`);
    expect(sorted[1]).toEqual([json]);
  });

  it('prices each product as shownPrice does: best of overlapping sales, the exclusions, cents rounded down', async () => {
    const rules = [
      rule({ id: 'a', percentOff: 20 }),
      rule({ id: 'b', percentOff: 30, scope: 'series', series: ' vocaloid ' }),
    ];
    setLiveSales(liveSales(rules));
    const db = new Db({
      query: <T extends object>() => Promise.resolve({ rows: ROWS as unknown as T[] }),
      transaction: () => Promise.reject(new Error('not used')),
      close: () => Promise.resolve(),
    });
    const prices = await new SalePricesService(db).current();
    // FIG: 30% (the series sale beats 20%); BDG: 20% of $19.99 takes $3.99 off; PRE (pre-order) and OWN (own sale) left out
    expect(JSON.parse(prices!.json)).toEqual({ FIG: 7000, BDG: 1600 });
    for (const row of ROWS) {
      expect(JSON.parse(prices!.json)[row.id] ?? row.price_cents).toBe(shownPrice(row).priceCents);
    }
    // a sale that leaves nothing lowered sends no prices at all
    setLiveSales(liveSales([rule({ scope: 'products', productIds: ['PRE'] })]));
    expect(await new SalePricesService(db).current()).toBeNull();
  });
});
