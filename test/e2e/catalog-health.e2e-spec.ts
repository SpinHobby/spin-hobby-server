import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { seedProduct } from '../support/harness.js';
import { startShop } from '../support/shop.js';

const shop = await startShop();
afterAll(shop.close);
const { http, pglite, staff, shopper } = shop;
const as = { Authorization: staff.auth };

interface Item {
  id: string;
  units: number;
  valueCents: number;
  nameSays?: string | null;
  suggestion?: { id: string; name: string; confidence: string } | null;
  descriptionIssue?: string;
  misspellings?: { field: string; word: string; suggestion: string; corrected: string }[];
}
interface Problem {
  key: string;
  owner: string;
  count: number;
  units: number;
  valueCents: number;
  items: Item[];
}

const report = async () => (await http.get('/admin/catalog-health').set(as).expect(200)).body;
const problem = async (key: string): Promise<Problem> =>
  (await report()).problems.find((p: Problem) => p.key === key);
const ids = (p: Problem) => p.items.map((i) => i.id).sort();
const apply = (items: { id: string; series: string }[]) =>
  http.post('/admin/catalog-health/series').set(as).send({ items });

// The shop's own copy of what Square owns, to show none of it is ever written here.
const squareFields = () =>
  pglite.query(
    `select c.square_item_id, c.name, c.description, c.category, v.price_cents,
            (select count(*)::int from public.product_images i where i.square_item_id = c.square_item_id) as photos
       from public.catalog_products c join public.catalog_variations v on v.square_item_id = c.square_item_id
      order by 1`,
  );
const productLogs = async () =>
  (
    await pglite.query<{ target: string; data: { series?: string } }>(
      "select target, data from public.admin_logs where action = 'product.updated' order by created_at, target",
    )
  ).rows;

beforeAll(async () => {
  await http.post('/admin/series').set(as).send({ name: 'Re:Zero' }).expect(200);
  await http.post('/admin/series').set(as).send({ name: 'Hololive' }).expect(200);
  const goods = { priceCents: 2500, stock: 3, image: 'https://img/x.jpg' };
  // Square's category misspelled, so it is in no menu section and has no shop category
  await seedProduct(pglite, {
    id: 'TWL1',
    name: '[Towel] Hololive <Pekora>',
    category: 'Towle',
    ...goods,
  });
  await seedProduct(pglite, {
    id: 'ACR1',
    name: '[Acrylic Stand] Re zero <Rem>',
    category: 'Acrylic Stands',
    ...goods,
  });
  await seedProduct(pglite, {
    id: 'NRB1',
    name: '[Badge] Hololve <Kanata>',
    category: 'Badges',
    ...goods,
  });
  await seedProduct(pglite, {
    id: 'WRB1',
    name: '[Re:Zero] Ram figure',
    category: 'Figures',
    ...goods,
  });
  await seedProduct(pglite, {
    id: 'ZRO1',
    name: '[Figure] Evangelion <Asuka>',
    category: 'Figures',
    priceCents: 0,
    stock: 1,
    image: 'https://img/z.jpg',
  });
  await pglite.query(
    `insert into public.product_images (square_item_id, image_url, sort_order) values ('ACR1', 'https://img/x2.jpg', 1)`,
  );
  await pglite.query(
    `update public.catalog_products set description = case square_item_id
       when 'TWL1' then 'Y'
       when 'ACR1' then 'An acrylic stand of Rem from Re:Zero, about 15 cm tall, with a clear base.'
       when 'NRB1' then 'Can badge'
       else description end`,
  );
});

describe('catalog health report', () => {
  it('is for staff only', async () => {
    await http.get('/admin/catalog-health').expect(401);
    await http.get('/admin/catalog-health').set({ Authorization: shopper.auth }).expect(403);
    await http
      .post('/admin/catalog-health/series')
      .set({ Authorization: shopper.auth })
      .send({ items: [{ id: 'ACR1', series: 'Re:Zero' }] })
      .expect(403);
  });

  it('checks only what is for sale: in stock, low or pre-order, and shown on the website', async () => {
    const r = await report();
    const seen = new Set(r.problems.flatMap((p: Problem) => p.items.map((i) => i.id)));
    for (const gone of ['BDG1', 'OLD1', 'HID1']) expect(seen.has(gone)).toBe(false);
    // FIG1 (pre-order, untracked stock: one unit), PRZ1 12, CHB1 2, and the five seeded here with 3, 3, 3, 3 and 1
    expect(r).toMatchObject({ success: true, products: 8, units: 1 + 12 + 2 + 3 * 4 + 1 });
    expect(r.valueCents).toBe(22900 + 12 * 3900 + 2 * 6400 + 4 * 3 * 2500);
  });

  it('lists products with no photo and with one photo, with units and stock value', async () => {
    expect(await problem('noPhoto')).toMatchObject({
      owner: 'square',
      count: 2,
      units: 14,
      valueCents: 12 * 3900 + 2 * 6400,
    });
    expect(ids(await problem('noPhoto'))).toEqual(['CHB1', 'PRZ1']);
    expect(ids(await problem('onePhoto'))).toEqual(['FIG1', 'NRB1', 'TWL1', 'WRB1', 'ZRO1']);
  });

  it('lists products priced at zero', async () => {
    const p = await problem('zeroPrice');
    expect(p).toMatchObject({ owner: 'square', count: 1, units: 1, valueCents: 0 });
    expect(ids(p)).toEqual(['ZRO1']);
  });

  it('lists empty, code-like and too-short descriptions', async () => {
    const p = await problem('noDescription');
    expect(p.owner).toBe('square');
    const issue = Object.fromEntries(p.items.map((i) => [i.id, i.descriptionIssue]));
    expect(issue).toEqual({
      FIG1: 'none',
      PRZ1: 'none',
      CHB1: 'none',
      TWL1: 'code',
      NRB1: 'short',
      WRB1: 'none',
      ZRO1: 'none',
    });
  });

  it('lists products with no shop category and none in a menu section', async () => {
    const noCategory = await problem('noCategory');
    expect(noCategory.owner).toBe('shop');
    expect(noCategory.count).toBe(8);
    // "Chibi Figures", "Prize Figures", "Scale Figures", "Figures", "Acrylic Stands" and "Badges" match a menu section
    expect(ids(await problem('noMenuSection'))).toEqual(['TWL1']);
  });

  it('suggests a series from the name: exact, near, none, and wrong brackets', async () => {
    const p = await problem('noSeries');
    expect(p.owner).toBe('shop');
    const by = Object.fromEntries(p.items.map((i) => [i.id, i]));
    expect(Object.keys(by).sort()).toEqual(['ACR1', 'CHB1', 'NRB1', 'TWL1', 'WRB1', 'ZRO1']);
    expect(by.ACR1).toMatchObject({
      nameSays: 'Re zero',
      suggestion: { name: 'Re:Zero', confidence: 'exact' },
    });
    expect(by.TWL1.suggestion).toMatchObject({ name: 'Hololive', confidence: 'exact' });
    expect(by.NRB1.suggestion).toMatchObject({ name: 'Hololive', confidence: 'near' });
    expect(by.ZRO1).toMatchObject({ nameSays: 'Evangelion', suggestion: null });
    expect(by.WRB1).toMatchObject({ nameSays: 'Ram figure', suggestion: null });
    expect(by.CHB1).toMatchObject({ nameSays: null, suggestion: null });
  });

  it('lists likely misspellings in names and Square categories with the correction', async () => {
    const p = await problem('misspelling');
    expect(p.owner).toBe('square');
    const by = Object.fromEntries(p.items.map((i) => [i.id, i.misspellings]));
    expect(by.TWL1).toEqual([
      { field: 'category', word: 'Towle', suggestion: 'Towel', corrected: 'Towel' },
    ]);
    expect(by.NRB1).toEqual([
      {
        field: 'name',
        word: 'Hololve',
        suggestion: 'Hololive',
        corrected: '[Badge] Hololive <Kanata>',
      },
    ]);
  });
});

describe('accepting suggested series', () => {
  it('refuses an empty or malformed list', async () => {
    await apply([]).expect(400);
    await http
      .post('/admin/catalog-health/series')
      .set(as)
      .send({ items: [{ id: 'ACR1' }] })
      .expect(400);
    await apply([
      { id: 'ACR1', series: 'Re:Zero' },
      { id: 'ACR1', series: 'Re:Zero' },
    ]).expect(400);
  });

  it('changes exactly the ticked products, through the product update path, and never a Square field', async () => {
    const before = (await squareFields()).rows;
    const logsBefore = (await productLogs()).length;
    const res = await apply([
      { id: 'ACR1', series: 'Re:Zero' },
      { id: 'NRB1', series: 'hololive' },
      { id: 'FIG1', series: 'Hololive' }, // already has a series
      { id: 'WRB1', series: 'Not A Series' }, // not in the list: never created from here
      { id: 'NOPE', series: 'Re:Zero' },
    ]).expect(200);
    expect(res.body.changed).toEqual([
      { id: 'ACR1', series: 'Re:Zero' },
      { id: 'NRB1', series: 'Hololive' },
    ]);
    expect(res.body.skipped).toEqual([
      { id: 'FIG1', reason: 'It already has a series.' },
      { id: 'WRB1', reason: '"Not A Series" is not in the series list.' },
      { id: 'NOPE', reason: 'Product not found.' },
    ]);

    const series = await pglite.query<{ square_item_id: string; series: string | null }>(
      `select square_item_id, series from public.product_metadata
        where square_item_id in ('ACR1', 'NRB1', 'FIG1', 'WRB1', 'TWL1', 'CHB1') order by 1`,
    );
    expect(series.rows).toEqual([
      { square_item_id: 'ACR1', series: 'Re:Zero' },
      { square_item_id: 'CHB1', series: null },
      { square_item_id: 'FIG1', series: 'Re:Zero' },
      { square_item_id: 'NRB1', series: 'Hololive' },
      { square_item_id: 'TWL1', series: null },
      { square_item_id: 'WRB1', series: null },
    ]);
    const list = (await http.get('/admin/series').set(as).expect(200)).body.series;
    expect(list.map((s: { name: string }) => s.name)).toEqual(['Hololive', 'Re:Zero']);

    // one audit entry per product from the update path, plus one for the batch
    const logs = (await productLogs()).slice(logsBefore);
    expect(logs.map((l) => [l.target, l.data.series])).toEqual([
      ['ACR1', 'Re:Zero'],
      ['NRB1', 'Hololive'],
    ]);
    const batch = await pglite.query<{ data: { count: number; ids: string[] } }>(
      "select data from public.admin_logs where action = 'catalog_health.series_applied'",
    );
    expect(batch.rows).toEqual([{ data: { count: 2, ids: ['ACR1', 'NRB1'] } }]);

    expect((await squareFields()).rows).toEqual(before);
    expect(ids(await problem('noSeries'))).toEqual(['CHB1', 'TWL1', 'WRB1', 'ZRO1']);
  });

  it('changes nothing more when the same request is sent again', async () => {
    const logsBefore = (await productLogs()).length;
    const res = await apply([
      { id: 'ACR1', series: 'Re:Zero' },
      { id: 'NRB1', series: 'Hololive' },
    ]).expect(200);
    expect(res.body.changed).toEqual([]);
    expect(res.body.skipped.map((s: { reason: string }) => s.reason)).toEqual([
      'It already has a series.',
      'It already has a series.',
    ]);
    expect((await productLogs()).length).toBe(logsBefore);
    const batches = await pglite.query(
      "select 1 from public.admin_logs where action = 'catalog_health.series_applied'",
    );
    expect(batches.rows).toHaveLength(1);
  });
});

// Last in this file: it adds items of its own, so the counts above stay as they are.
describe('the Google Shopping part of the report', () => {
  const google = async () => (await report()).google;
  const itemIn = async (key: string, id: string) =>
    (await google()).problems
      .find((p: Problem) => p.key === key)
      .items.find((i: Item) => i.id === id);

  beforeAll(async () => {
    const goods = { category: 'Figures', priceCents: 9000, stock: 1, image: 'https://img/g.jpg' };
    await seedProduct(pglite, { id: 'GOK1', name: 'Good figure', jan: '4580416940252', ...goods });
    // the shop's own code comes before the one Square holds, good or not, as in the feed
    await seedProduct(pglite, { id: 'GBAD1', name: 'Bad code', jan: '4580416940253', ...goods });
    await seedProduct(pglite, { id: 'GUPC1', name: 'Square code', ...goods });
    await seedProduct(pglite, { id: 'GNONE1', name: 'No code', ...goods });
    await seedProduct(pglite, { id: 'GBOX1', name: 'Figure open box', ...goods });
    await seedProduct(pglite, { id: 'GBOX2', name: 'Figure open box, seen', ...goods });
    await seedProduct(pglite, { id: 'GDEAR1', name: 'Dear figure', ...goods, priceCents: 30000 });
    await pglite.query(`update public.catalog_variations set upc = '012345678905'
                         where square_item_id in ('GBAD1', 'GUPC1')`);
    await pglite.query(`update public.product_metadata set manufacturer = 'SEGA', box_condition = case
                          when square_item_id = 'GBOX2' then 'opened' end
                         where square_item_id in ('GOK1', 'GBOX2')`);
  });

  it('lists barcodes, makers, thin valuable items and guessed conditions', async () => {
    expect(await itemIn('noBarcode', 'GNONE1')).toBeDefined();
    for (const id of ['GOK1', 'GBAD1', 'GUPC1'])
      expect(await itemIn('noBarcode', id)).toBeUndefined();
    expect(await itemIn('badBarcode', 'GBAD1')).toMatchObject({
      barcode: '4580416940253',
      barcodeIssue: 'checkDigit',
    });
    expect(await itemIn('badBarcode', 'GUPC1')).toBeUndefined();
    expect(await itemIn('noMaker', 'GOK1')).toBeUndefined();
    expect(await itemIn('noMaker', 'GNONE1')).toBeDefined();
    expect(await itemIn('valuableThin', 'GDEAR1')).toMatchObject({
      thin: ['photos', 'description'],
      descriptionLength: 0,
    });
    expect(await itemIn('conditionGuess', 'GBOX1')).toMatchObject({
      conditionGuess: { label: 'Open box', matched: 'open box', field: 'boxCondition' },
    });
    expect(await itemIn('conditionGuess', 'GBOX2')).toBeUndefined();
  });

  it('counts what reaches Google as the feed does', async () => {
    const feed = (await http.get('/products/feed').expect(200)).body.items as {
      status: string;
      images: string[];
      priceCents: number;
    }[];
    const forSale = feed.filter((p) => ['in', 'low', 'pre'].includes(p.status));
    const sent = forSale.filter((p) => p.images.length > 0 && p.priceCents > 0);
    const g = await google();
    expect(g).toMatchObject({ reach: sent.length, leftOut: forSale.length - sent.length });
    expect(g.leftOut).toBe(g.noPhoto + g.noPrice - g.neither);
    expect(g.leftOut).toBeGreaterThan(0);
  });
});
