import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { startShop } from '../support/shop.js';

/*
 * A live sale's price is the price the catalog compares: the price range filter, "under $X" in a search, both price sorts, the
 * Sale section, the facets' price buckets and the cart's add-ons. Every check below compares the price used to filter and sort
 * with the price the catalog shows for the very same product, and fails if any differ.
 */

process.env.SALE_EVENTS = 'on';
const shop = await startShop();
afterAll(async () => {
  delete process.env.SALE_EVENTS;
  await shop.close();
});
const { http, pglite, staff } = shop;

// The sample shop (test/support/shop.ts): PRZ1 Miku Prize Figure $39.00 in stock, CHB1 Chibi Figure $64.00 with its own
// struck-out $79.00, FIG1 a $229.00 pre-order figure, BDG1 a sold-out badge set (made $19.99 here, for the rounding),
// OLD1 a closed pre-order plush $55.00.
const iso = (ms: number) => new Date(ms).toISOString();
const sale = (over: Record<string, unknown> = {}) => ({
  name: 'Boxing Week',
  percentOff: 20,
  scope: 'all',
  startsAt: iso(Date.now() - 60_000),
  endsAt: iso(Date.now() + 3_600_000),
  ...over,
});
const create = async (body: Record<string, unknown>) =>
  (await http.post('/admin/sales').set('Authorization', staff.auth).send(body).expect(200)).body
    .sale;

interface Item {
  id: string;
  priceCents: number;
  compareAtCents: number | null;
  status: string;
}
const list = async (query: string): Promise<{ items: Item[]; total: number }> =>
  (await http.get(`/products?limit=60&${query}`).expect(200)).body;
/** Every product the catalog lists, with the price it shows. */
const shown = async () => {
  const { items, total } = await list('sort=new');
  expect(items.length).toBe(total);
  return new Map(items.map((p) => [p.id, p.priceCents]));
};
const dollars = (cents: number) => (cents / 100).toFixed(2);

/** The queries a shopper's price choices make: the filter's rows, a search's "under $30", the Sale section, both sorts. */
const QUERIES: { query: string; min?: number; max?: number; sale?: boolean }[] = [
  { query: 'max=25', max: 2500 },
  { query: 'min=25&max=75', min: 2500, max: 7500 },
  { query: 'min=75&max=150', min: 7500, max: 15000 },
  { query: 'min=150', min: 15000 },
  { query: 'max=80&sort=price_asc', max: 8000 },
  { query: 'min=20&sort=price_desc', min: 2000 },
  { query: 'q=under%20%2430', max: 3000 },
  { query: 'q=over%2030%20dollars', min: 3000 },
  { query: 'q=%2420%20to%20%2460', min: 2000, max: 6000 },
  { query: 'group=sale&sort=price_asc', sale: true },
  { query: 'sort=price_asc' },
  { query: 'sort=price_desc' },
];

/**
 * For every query: the products listed are exactly the ones whose SHOWN price is inside the bounds, and a price sort orders
 * them by their shown price. Then, for every product, a range of one cent around its shown price finds it and the cents on
 * either side of it do not: the price the filter compares is the shown price, to the cent.
 */
async function filtersAgreeWithShownPrices(onSale: (id: string) => boolean) {
  const prices = await shown();
  for (const { query, min, max, sale: saleOnly } of QUERIES) {
    const { items } = await list(query);
    for (const p of items) expect(p.priceCents, `${query}: ${p.id}`).toBe(prices.get(p.id));
    const expected = [...prices]
      .filter(([, cents]) => (min == null || cents >= min) && (max == null || cents < max))
      .filter(([id]) => !saleOnly || onSale(id))
      .map(([id]) => id);
    expect(items.map((p) => p.id).sort(), query).toEqual(expected.sort());
    if (query.includes('sort=price_')) {
      const dir = query.includes('price_asc') ? 1 : -1;
      const order = [...items].sort(
        (a, b) => dir * (a.priceCents - b.priceCents) || a.id.localeCompare(b.id),
      );
      expect(
        items.map((p) => `${p.id} ${p.priceCents}`),
        query,
      ).toEqual(order.map((p) => `${p.id} ${p.priceCents}`));
    }
  }
  for (const [id, cents] of prices) {
    const ids = async (q: string) => (await list(q)).items.map((p) => p.id);
    expect(await ids(`min=${dollars(cents)}&max=${dollars(cents + 1)}`), id).toContain(id);
    expect(await ids(`min=${dollars(cents + 1)}`), id).not.toContain(id);
    expect(await ids(`max=${dollars(cents)}`), id).not.toContain(id);
  }
  // the facets put each product in the bucket of the price it shows
  const facets = (await http.get('/products/facets').expect(200)).body.price as {
    min: number;
    max: number | null;
    count: number;
  }[];
  for (const b of facets) {
    const inside = [...prices.values()].filter(
      (c) => c / 100 >= b.min && (b.max === null || c / 100 < b.max),
    );
    expect(b.count, `bucket ${b.min}-${b.max}`).toBe(inside.length);
  }
  return prices;
}

const addOns = async () =>
  (await http.get('/products/add-ons?ids=FIG1').expect(200)).body.items.map((p: Item) => p.id);

let before: Map<string, number>;
const answers = async () =>
  Promise.all([
    ...QUERIES.map(async ({ query }) => (await list(query)).items.map((p) => [p.id, p.priceCents])),
    http.get('/products/facets').then((r) => r.body),
    addOns(),
  ]);
let plain: unknown;

beforeAll(async () => {
  await pglite.query(
    "update public.catalog_variations set price_cents = 1999 where square_item_id = 'BDG1'",
  );
  before = await shown();
  plain = await answers();
});

afterEach(async () => {
  process.env.SALE_EVENTS = 'on';
  const all = (await http.get('/admin/sales').set('Authorization', staff.auth).expect(200)).body;
  for (const s of all.sales)
    await http.delete(`/admin/sales/${s.id}`).set('Authorization', staff.auth).expect(200);
});

describe('sale prices: filters, sorts and price ranges', () => {
  it('with no sale the shop compares its own prices', async () => {
    expect(Object.fromEntries(before)).toEqual({
      FIG1: 22900,
      PRZ1: 3900,
      CHB1: 6400,
      BDG1: 1999,
      OLD1: 5500,
    });
    await filtersAgreeWithShownPrices((id) => id === 'CHB1');
    expect(await addOns()).not.toContain('PRZ1'); // $39.00 is no add-on
  });

  it('during a sale the filter, the sorts, the search, the buckets and the Sale section use the sale price', async () => {
    // overlapping: 20% off everything (pre-orders and own sale prices left out) and 40% off the figures section
    await create(sale());
    await create(
      sale({ name: 'Figure week', percentOff: 40, scope: 'section', section: 'figures' }),
    );
    const prices = await filtersAgreeWithShownPrices((id) => ['PRZ1', 'BDG1', 'CHB1'].includes(id));
    expect(Object.fromEntries(prices)).toEqual({
      PRZ1: 2340, // the better of the two: 40% off $39.00
      BDG1: 1600, // 20% off $19.99 takes $3.99 off (cents rounded down)
      CHB1: 6400, // has its own sale price: left out
      FIG1: 22900, // a pre-order: left out
      OLD1: 5500, // a closed pre-order: left out
    });
    // $39.00 at 40% off is $23.40: under $25, and the first of the price sort
    expect((await list('max=25')).items.map((p) => p.id).sort()).toEqual(['BDG1', 'PRZ1']);
    expect((await list('sort=price_desc')).items.at(-1)?.id).toBe('BDG1');
    // and cheap enough now to be offered as a cart add-on (at most $30.00)
    expect(await addOns()).toContain('PRZ1');
    // the shop's away reply (no Gleamshelf computer answering) quotes the price it sells at now
    const reply = (
      await http
        .post('/assistant/ask')
        .send({ question: 'Do you have the Miku prize figure?' })
        .expect(200)
    ).body;
    expect(reply.by).toBe('shop');
    expect(reply.answer).toContain('Miku Prize Figure ($23.40, in stock)');
    expect(reply.answer).not.toContain('$39');
    expect(reply.products).toEqual([expect.objectContaining({ id: 'PRZ1', price: '$23.40' })]);
  });

  it('holds when the exclusions are off and a hand-picked sale overlaps an all-shop one', async () => {
    await create(sale({ percentOff: 10, excludePreorders: false, excludeOwnSale: false }));
    await create(
      sale({
        name: 'Chibi',
        percentOff: 25,
        scope: 'products',
        productIds: ['CHB1'],
        excludeOwnSale: false,
      }),
    );
    const prices = await filtersAgreeWithShownPrices(() => true);
    expect(Object.fromEntries(prices)).toEqual({
      PRZ1: 3510,
      BDG1: 1800, // 10% of $19.99 is $1.999: $1.99 off
      CHB1: 4800, // 25% beats 10%, off its own $64.00
      FIG1: 20610,
      OLD1: 4950,
    });
  });

  it('during a sale an item without an online price still comes last from low to high, and is in no price range', async () => {
    const setPrice = (cents: number) =>
      pglite.query(
        "update public.catalog_variations set price_cents = $1 where square_item_id = 'PRZ1'",
        [cents],
      );
    await setPrice(0);
    try {
      await create(sale());
      const ids = async (q: string) => (await list(q)).items.map((p) => p.id);
      expect(await ids('sort=price_asc')).toEqual(['BDG1', 'OLD1', 'CHB1', 'FIG1', 'PRZ1']);
      expect(await ids('min=0&max=25')).toEqual(['BDG1']);
    } finally {
      await setPrice(3900);
    }
  });

  it('with the switch off, or once the sale is over, every answer is what it was before', async () => {
    const live = await create(sale({ percentOff: 50 }));
    process.env.SALE_EVENTS = 'off';
    expect(await answers()).toEqual(plain);
    process.env.SALE_EVENTS = 'on';
    expect(await answers()).not.toEqual(plain);
    await http.post(`/admin/sales/${live.id}/end`).set('Authorization', staff.auth).expect(200);
    expect(await answers()).toEqual(plain);
  });
});
