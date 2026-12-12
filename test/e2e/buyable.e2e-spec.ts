import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { seedProduct } from '../support/harness.js';
import { startShop } from '../support/shop.js';

const shop = await startShop();
afterAll(() => {
  delete process.env.HOME_COUNTS;
  return shop.close();
});
const { http, pglite } = shop;

const SERIES = 'Buyable Test';
const ids = (res: { body: { items: { id: string }[] } }) => res.body.items.map((p) => p.id);

beforeAll(async () => {
  const base = { category: 'Prize Figures', series: SERIES };
  const photo = (id: string) => ({ image: `https://img/${id}.jpg` });
  await seedProduct(pglite, {
    ...base,
    id: 'B1',
    name: 'In stock',
    priceCents: 1200,
    stock: 12,
    ...photo('B1'),
  });
  await seedProduct(pglite, {
    ...base,
    id: 'B2',
    name: 'Low stock',
    priceCents: 2000,
    stock: 2,
    ...photo('B2'),
  });
  await seedProduct(pglite, {
    ...base,
    id: 'B3',
    name: 'Over 35',
    priceCents: 5000,
    stock: 9,
    ...photo('B3'),
  });
  // none of these can be bought now
  await seedProduct(pglite, {
    ...base,
    id: 'X1',
    name: 'Sold out',
    priceCents: 1000,
    stock: 0,
    ...photo('X1'),
  });
  await seedProduct(pglite, {
    ...base,
    id: 'X2',
    name: 'No price',
    priceCents: 0,
    stock: 5,
    ...photo('X2'),
  });
  await seedProduct(pglite, { ...base, id: 'X3', name: 'No photo', priceCents: 1000, stock: 5 });
  await seedProduct(pglite, {
    ...base,
    id: 'X4',
    name: 'Pre-order',
    priceCents: 1500,
    availability: 'preorder',
    orderBy: new Date(Date.now() + 20 * 86_400_000).toISOString(),
    ...photo('X4'),
  });
});

describe('buyable filter', () => {
  it('never returns sold-out, unpriced, photo-less or pre-order items', async () => {
    const all = await http.get('/products?series=buyable-test&limit=60').expect(200);
    expect(ids(all).sort()).toEqual(['B1', 'B2', 'B3', 'X1', 'X2', 'X3', 'X4']);
    const res = await http.get('/products?buyable=true&limit=60').expect(200);
    expect(ids(res).sort()).toEqual(['B1', 'B2', 'B3']);
    expect(res.body.total).toBe(3);
  });

  it('is no filter when false or left out', async () => {
    const off = await http.get('/products?series=buyable-test&buyable=false&limit=60').expect(200);
    expect(off.body.total).toBe(7);
  });

  it('composes with max (dollars), series and sort', async () => {
    expect(ids(await http.get('/products?buyable=true&max=35&sort=price_desc'))).toEqual([
      'B2',
      'B1',
    ]);
    expect(ids(await http.get('/products?buyable=true&max=35&sort=price_asc'))).toEqual([
      'B1',
      'B2',
    ]);
    expect(
      ids(await http.get('/products?buyable=true&max=35&series=buyable-test&sort=price_desc')),
    ).toEqual(['B2', 'B1']);
    expect(ids(await http.get('/products?buyable=true&series=nothing-here'))).toEqual([]);
    expect(ids(await http.get('/products?buyable=true&max=15'))).toEqual(['B1']);
  });

  it('refuses a value that is not true or false', async () => {
    await http.get('/products?buyable=maybe').expect(400);
  });
});

describe('since filter', () => {
  const DAY = 86_400_000;
  const stamp = (id: string, offsetMs: number) =>
    pglite.query(
      'update public.catalog_products set square_created_at = $2 where square_item_id = $1',
      [id, new Date(Date.now() + offsetMs).toISOString()],
    );

  beforeAll(async () => {
    // the other three are 30 days old; B1 is 3 days old, B2 is just inside 7 days, B3 is just outside 7 days, X1 (sold out) is new
    await stamp('B1', -3 * DAY);
    await stamp('B2', -7 * DAY + 60_000);
    await stamp('B3', -7 * DAY - 60_000);
    await stamp('X1', -1 * DAY);
    for (const id of ['X2', 'X3', 'X4']) await stamp(id, -30 * DAY);
  });

  it('keeps items first added within N days, and the day boundary is exact', async () => {
    const res = await http
      .get('/products?series=buyable-test&since=7&sort=new&limit=60')
      .expect(200);
    expect(ids(res)).toEqual(['X1', 'B1', 'B2']);
    expect(res.body.total).toBe(3);
    expect(ids(await http.get('/products?series=buyable-test&since=3&limit=60'))).toEqual(['X1']);
    expect(ids(await http.get('/products?series=buyable-test&since=1&limit=60'))).toEqual([]);
    expect(ids(await http.get('/products?series=buyable-test&since=8&limit=60'))).toContain('B3');
  });

  it('composes with buyable and sorts newest first', async () => {
    expect(ids(await http.get('/products?buyable=true&since=7&sort=new&limit=60'))).toEqual([
      'B1',
      'B2',
    ]);
    expect(ids(await http.get('/products?buyable=true&since=14&sort=new&limit=60'))).toEqual([
      'B1',
      'B2',
      'B3',
    ]);
  });

  it('is no filter when left out, and does not add a date to the list items', async () => {
    const res = await http.get('/products?series=buyable-test&limit=60').expect(200);
    expect(res.body.total).toBe(7);
    expect(res.body.items[0]).not.toHaveProperty('createdAt');
  });

  it('refuses a value that is not a whole number of days from 1 to 60', async () => {
    for (const bad of ['0', '61', '-1', '7.5', 'abc', ''])
      await http.get(`/products?since=${bad}`).expect(400);
  });
});

describe('since filter and bulk imports', () => {
  it('leaves out products created in a minute that made ten or more (an import), keeps the rest', async () => {
    const at = new Date(Date.now() - 2 * 86_400_000).toISOString();
    for (let i = 0; i < 10; i++) {
      await seedProduct(pglite, {
        category: 'Prize Figures',
        series: 'Import Batch',
        id: `M${i}`,
        name: `Imported ${i}`,
        priceCents: 1000,
        stock: 0,
        image: `https://img/M${i}.jpg`,
      });
      await pglite.query(
        'update public.catalog_products set square_created_at = $2 where square_item_id = $1',
        [`M${i}`, at],
      );
    }
    expect(ids(await http.get('/products?series=import-batch&limit=60')).sort()).toHaveLength(10);
    expect(ids(await http.get('/products?series=import-batch&since=7&limit=60'))).toEqual([]);
    // a real arrival the same days is still there
    expect(ids(await http.get('/products?series=buyable-test&since=7&limit=60'))).toContain('B1');
  });
});

describe('homepage buyableCount', () => {
  it('is left out while HOME_COUNTS is off', async () => {
    delete process.env.HOME_COUNTS;
    const res = await http.get('/homepage').expect(200);
    expect(res.body).not.toHaveProperty('buyableCount');
  });

  it('counts the same items as the buyable filter while HOME_COUNTS is on', async () => {
    process.env.HOME_COUNTS = 'on';
    const res = await http.get('/homepage').expect(200);
    const listed = await http.get('/products?buyable=true&limit=60').expect(200);
    expect(res.body.buyableCount).toBe(listed.body.total);
    expect(res.body.buyableCount).toBe(3);
  });
});
