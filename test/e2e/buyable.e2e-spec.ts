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
