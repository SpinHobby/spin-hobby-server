import ExcelJS from 'exceljs';
import { afterAll, describe, expect, it } from 'vitest';
import { ProductListsService } from '../../src/modules/admin/product-lists/product-lists.service.js';
import { mockFetch, seedProduct } from '../support/harness.js';
import { ORIGIN, startShop } from '../support/shop.js';

const shop = await startShop();
afterAll(shop.close);
const { app, http, pglite, staff, shopper } = shop;
const as = (who: { auth: string }) => ({ Authorization: who.auth });

// Photos in the spreadsheet are fetched through this; no network in tests.
const thumbnails: string[] = [];
app.get(ProductListsService).thumbnail = async (url) => {
  thumbnails.push(url);
  return null;
};

const sql = (text: string, params: unknown[] = []) => pglite.query(text, params);
const variation = async (id: string) =>
  (
    await pglite.query<{ sku: string | null; upc: string | null }>(
      'select sku, upc from public.catalog_variations where square_variation_id = $1',
      [id],
    )
  ).rows[0];
const janOf = async (item: string) =>
  (
    await pglite.query<{ jan_code: string | null }>(
      'select jan_code from public.product_metadata where square_item_id = $1',
      [item],
    )
  ).rows[0]?.jan_code;

// A second colour of the Miku figure, a product deleted in Square, a hand-entered product and a category tree.
await sql(
  `insert into public.catalog_variations (square_variation_id, square_item_id, name, price_cents) values ('PRZ1_V2', 'PRZ1', 'Blue', 4100)`,
);
await sql(
  `insert into public.inventory_snapshots (square_variation_id, quantity) values ('PRZ1_V2', 4)`,
);
await sql(
  `update public.catalog_variations set name = 'Green' where square_variation_id = 'PRZ1_V'`,
);
await seedProduct(pglite, {
  id: 'GONE1',
  name: 'Retired Keychain',
  category: 'Other',
  priceCents: 900,
});
await sql(`update public.catalog_products set is_active = false where square_item_id = 'GONE1'`);
await seedProduct(pglite, {
  id: 'manual-tote',
  name: 'Spin Hobby Tote',
  category: 'Merch',
  priceCents: 2500,
  stock: 9,
});
await sql(
  `update public.catalog_products set source = 'manual' where square_item_id = 'manual-tote'`,
);
const figures = (
  await pglite.query<{ id: string }>(
    `insert into public.store_categories (name) values ('Figures') returning id`,
  )
).rows[0].id;
const scale = (
  await pglite.query<{ id: string }>(
    `insert into public.store_categories (name, parent_id) values ('Scale Figures', $1) returning id`,
    [figures],
  )
).rows[0].id;
await sql(`update public.product_metadata set category_id = $1 where square_item_id = 'FIG1'`, [
  scale,
]);

/** Square as the tests see it: the variations it holds (sku, upc) and every write it was sent; `upsert` answers writes. */
function fakeSquare(
  stored: Record<string, { sku?: string; upc?: string }> = {},
  upsert: (init: RequestInit | undefined) => unknown = () => ({ objects: [] }),
) {
  return mockFetch({
    '/v2/catalog/list': () => ({
      objects: Object.entries(stored).map(([id, data]) => ({
        type: 'ITEM_VARIATION',
        id,
        item_variation_data: data,
      })),
    }),
    '/v2/catalog/batch-retrieve': (init) => {
      const { object_ids } = JSON.parse(String(init?.body));
      return {
        objects: (object_ids as string[])
          .filter((id) => /_V\d*$/.test(id))
          .map((id) => ({
            type: 'ITEM_VARIATION',
            id,
            version: 5,
            updated_at: '2026-12-01T00:00:00Z',
            item_variation_data: {
              item_id: id.replace(/_V\d*$/, ''),
              name: 'Regular',
              track_inventory: true,
              ...stored[id],
            },
          })),
      };
    },
    '/v2/catalog/batch-upsert': upsert,
    '/v2/catalog/search': () => ({ objects: [] }),
  });
}

/** Square refusing every write, with its reason. */
const refused = () =>
  new Response(JSON.stringify({ errors: [{ code: 'INVALID_VALUE', detail: 'Bad SKU.' }] }), {
    status: 400,
  });

/** The SKUs in the latest "SKUs assigned" audit entry. */
const lastSkuLog = async () =>
  (
    await pglite.query<{ data: { skus: Record<string, string> } }>(
      `select data from public.admin_logs where action = 'products.skus_assigned' order by created_at desc limit 1`,
    )
  ).rows[0]?.data.skus;

/** A hand-entered product, for a test of its own. */
async function seedManual(id: string, name: string) {
  await seedProduct(pglite, { id, name, category: 'Merch', priceCents: 1500 });
  await sql(`update public.catalog_products set source = 'manual' where square_item_id = $1`, [id]);
}

/** Makes the update of one variation's SKU do nothing (as if another write got there first) or fail outright. */
async function interfere(variationId: string, how: 'skip' | 'fail') {
  const name = `test_${how}_${variationId.replace(/\W/g, '_')}`;
  const body = how === 'skip' ? 'return null;' : `raise exception 'disk full';`;
  await sql(
    `create function ${name}() returns trigger language plpgsql as $$ begin ${body} end $$`,
  );
  await sql(
    `create trigger ${name} before update of sku on public.catalog_variations
     for each row when (old.square_variation_id = '${variationId}') execute function ${name}()`,
  );
  return async () => {
    await sql(`drop trigger ${name} on public.catalog_variations`);
    await sql(`drop function ${name}()`);
  };
}

describe('GET /admin/product-lists/items', () => {
  it('lists one row per sellable variation, in stock by default, sorted by name', async () => {
    const res = await http.get('/admin/product-lists/items').set(as(staff)).expect(200);
    expect(res.body.success).toBe(true);
    expect(res.body.truncated).toBe(false);
    const ids = res.body.items.map((r: { variationId: string }) => r.variationId);
    // Can Badge Set (0 in stock) and the retired keychain are left out; uncounted stock counts as in stock
    expect(ids).toEqual([
      'CHB1_V',
      'OLD1_V',
      'HID1_V',
      'PRZ1_V2',
      'PRZ1_V',
      'FIG1_V',
      'manual-tote_V',
    ]);
    const rem = res.body.items.find((r: { itemId: string }) => r.itemId === 'FIG1');
    expect(rem).toEqual({
      variationId: 'FIG1_V',
      itemId: 'FIG1',
      name: 'Rem 1/7 Scale Figure',
      variationName: null,
      variationCount: 1,
      series: 'Re:Zero',
      category: 'Scale Figures',
      priceCents: 22900,
      stock: null,
      sku: null,
      upc: '4580000000001', // the product's JAN, as it has a single variation
      imageUrl: 'https://img/fig1.jpg',
      source: 'square',
      visible: true,
    });
    const blue = res.body.items.find((r: { variationId: string }) => r.variationId === 'PRZ1_V2');
    expect(blue).toMatchObject({ name: 'Miku Prize Figure', variationName: 'Blue', stock: 4 });
    expect(blue.variationCount).toBe(2);
  });

  it('filters by text, category branch and stock', async () => {
    const all = await http.get('/admin/product-lists/items?inStock=false').set(as(staff));
    expect(all.body.items.map((r: { itemId: string }) => r.itemId)).toContain('BDG1');

    const miku = await http.get('/admin/product-lists/items?q=miku blue').set(as(staff));
    expect(miku.body.items.map((r: { variationId: string }) => r.variationId)).toEqual(['PRZ1_V2']);
    const byJan = await http.get('/admin/product-lists/items?q=4580000000001').set(as(staff));
    expect(byJan.body.items.map((r: { itemId: string }) => r.itemId)).toEqual(['FIG1']);

    const branch = await http
      .get(`/admin/product-lists/items?categoryId=${figures}`)
      .set(as(staff))
      .expect(200);
    expect(branch.body.items.map((r: { itemId: string }) => r.itemId)).toEqual(['FIG1']);

    await http.get('/admin/product-lists/items?categoryId=nope').set(as(staff)).expect(400);
    await http.get('/admin/product-lists/items?inStock=maybe').set(as(staff)).expect(400);
  });

  it('filters by whether a row has a UPC / JAN, by the same rule as the UPC column', async () => {
    type Row = { variationId: string; itemId: string; upc: string | null };
    const get = async (upc: string) =>
      (
        await http
          .get(`/admin/product-lists/items?inStock=false&upc=${upc}`)
          .set(as(staff))
          .expect(200)
      ).body.items as Row[];
    const all = (await http.get('/admin/product-lists/items?inStock=false').set(as(staff))).body
      .items as Row[];
    const has = await get('has');
    const missing = await get('missing');

    // FIG1 has only its JAN (one variation), which counts as its barcode
    expect(has.map((r) => r.itemId)).toContain('FIG1');
    expect(has.length).toBeGreaterThan(0);
    expect(missing.length).toBeGreaterThan(0);
    expect(has.every((r) => r.upc)).toBe(true);
    expect(missing.every((r) => !r.upc)).toBe(true);
    expect([...has, ...missing].map((r) => r.variationId).sort()).toEqual(
      all.map((r) => r.variationId).sort(),
    );

    await http.get('/admin/product-lists/items?upc=some').set(as(staff)).expect(400);
  });

  it('is for staff only', async () => {
    await http.get('/admin/product-lists/items').set(as(shopper)).expect(403);
    await http.get('/admin/product-lists/items').expect(401);
    await http
      .post('/admin/product-lists/skus/preview')
      .set(as(shopper))
      .send({ variationIds: ['FIG1_V'] })
      .expect(403);
    await http.get('/admin/product-lists/saved').set(as(shopper)).expect(403);
  });
});

describe('SKUs', () => {
  it('previews the lowest free 5-digit SKUs, unique across our variations, eBay and Square', async () => {
    await sql(
      `update public.catalog_variations set sku = 'MIKU-01' where square_variation_id = 'PRZ1_V'`,
    );
    await sql(
      `update public.catalog_variations set sku = '10000' where square_variation_id = 'GONE1_V'`,
    );
    await sql(
      `insert into public.ebay_listings (square_item_id, variation_id, sku, title, category_id, condition, price_cents)
       values ('HID1', 'HID1_V', '10001', 'Hidden one-off', '1', 'NEW', 1000)`,
    );
    await seedProduct(pglite, {
      id: 'GONE2',
      name: 'Retired Strap',
      category: 'Other',
      priceCents: 500,
    });
    await sql(
      `update public.catalog_products set is_active = false where square_item_id = 'GONE2'`,
    );
    const square = fakeSquare({ OTHER_V: { sku: ' 10002 ' }, OTHER2_V: { sku: 'sh-abc' } });
    try {
      const res = await http
        .post('/admin/product-lists/skus/preview')
        .set(as(staff))
        .send({
          variationIds: ['FIG1_V', 'PRZ1_V', 'manual-tote_V', 'GONE1_V', 'GONE2_V', 'NOPE'],
        })
        .expect(200);
      expect(res.body).toEqual({
        success: true,
        assignments: [
          { variationId: 'FIG1_V', itemId: 'FIG1', name: 'Rem 1/7 Scale Figure', sku: '10003' },
          {
            variationId: 'manual-tote_V',
            itemId: 'manual-tote',
            name: 'Spin Hobby Tote',
            sku: '10004',
          },
        ],
        skipped: [
          {
            variationId: 'PRZ1_V',
            name: 'Miku Prize Figure – Green',
            reason: 'Already has a SKU.',
            sku: 'MIKU-01',
          },
          {
            variationId: 'GONE1_V',
            name: 'Retired Keychain',
            reason: 'Already has a SKU.',
            sku: '10000',
          },
          { variationId: 'GONE2_V', name: 'Retired Strap', reason: 'Retired.', sku: null },
          { variationId: 'NOPE', name: 'NOPE', reason: 'Not found.', sku: null },
        ],
      });
      expect(square.calls.some((c) => c.url.includes('batch-upsert'))).toBe(false); // nothing saved
      expect((await variation('FIG1_V')).sku).toBeNull();
    } finally {
      square.restore();
    }
  });

  it('refuses the whole save when a previewed SKU was taken since, and saves nothing', async () => {
    const square = fakeSquare({ OTHER_V: { sku: '10003' } }); // someone used 10003 at the till meanwhile
    try {
      const res = await http
        .post('/admin/product-lists/skus/apply')
        .set(as(staff))
        .send({
          assignments: [
            { variationId: 'FIG1_V', sku: '10003' },
            { variationId: 'manual-tote_V', sku: '10004' },
          ],
        })
        .expect(409);
      expect(res.body).toEqual({
        success: false,
        error: 'Some SKUs were taken since the preview. Preview again.',
      });
      expect(square.calls.some((c) => c.url.includes('batch-upsert'))).toBe(false);
      expect((await variation('manual-tote_V')).sku).toBeNull();
    } finally {
      square.restore();
    }
  });

  it('saves in Square first, then here, never overwriting a SKU', async () => {
    const square = fakeSquare({ CHB1_V: { sku: 'TILL-9' } }); // has a SKU in Square our copy doesn't know yet
    try {
      const res = await http
        .post('/admin/product-lists/skus/apply')
        .set(as(staff))
        .send({
          assignments: [
            { variationId: 'FIG1_V', sku: '10003' },
            { variationId: 'manual-tote_V', sku: '10004' },
            { variationId: 'CHB1_V', sku: '10005' },
            { variationId: 'PRZ1_V', sku: '10006' },
          ],
        })
        .expect(200);
      expect(res.body.saved).toEqual([
        { variationId: 'FIG1_V', sku: '10003' },
        { variationId: 'manual-tote_V', sku: '10004' },
      ]);
      expect(res.body.failed).toEqual([
        {
          variationId: 'PRZ1_V',
          name: 'Miku Prize Figure – Green',
          error: 'Already has the SKU MIKU-01.',
        },
        { variationId: 'CHB1_V', name: 'Chibi Figure', error: 'Already has a SKU in Square.' },
      ]);
      // only the Square product without a SKU was written to Square, everything else sent back as read
      const upsert = square.calls.find((c) => c.url.includes('batch-upsert'))!;
      expect(upsert.body.batches[0].objects).toEqual([
        {
          type: 'ITEM_VARIATION',
          id: 'FIG1_V',
          version: 5,
          item_variation_data: {
            item_id: 'FIG1',
            name: 'Regular',
            track_inventory: true,
            sku: '10003',
          },
        },
      ]);
      expect((await variation('FIG1_V')).sku).toBe('10003');
      expect((await variation('manual-tote_V')).sku).toBe('10004');
      expect((await variation('CHB1_V')).sku).toBeNull();
      expect((await variation('PRZ1_V')).sku).toBe('MIKU-01');
      const log = await pglite.query<{ data: { skus: Record<string, string> } }>(
        `select data from public.admin_logs where action = 'products.skus_assigned' order by created_at desc limit 1`,
      );
      expect(log.rows[0].data.skus).toEqual({ FIG1_V: '10003', 'manual-tote_V': '10004' });
    } finally {
      square.restore();
    }
  });

  it('counts a SKU Square saved as saved, even when our copy got another write first', async () => {
    await seedManual('mug', 'Shop Mug');
    // stands in for a sync or an edit writing the rows first: the update finds nothing to change
    const undoBadge = await interfere('BDG1_V', 'skip');
    const undoMug = await interfere('mug_V', 'skip');
    const square = fakeSquare({}, () => {
      // a sync copies the SKU Square now holds before our update gets there (queued: the test database has one
      // connection, held by the locked transaction until it ends)
      void sql(
        `update public.catalog_variations set sku = '10011' where square_variation_id = 'PRZ1_V2'`,
      );
      return { objects: [] };
    });
    try {
      const res = await http
        .post('/admin/product-lists/skus/apply')
        .set(as(staff))
        .send({
          assignments: [
            { variationId: 'BDG1_V', sku: '10007' },
            { variationId: 'OLD1_V', sku: '10008' },
            { variationId: 'NOPE', sku: '10009' },
            { variationId: 'GONE2_V', sku: '10010' },
            { variationId: 'PRZ1_V2', sku: '10011' },
            { variationId: 'mug_V', sku: '10012' },
          ],
        })
        .expect(200);
      // Square holds BDG1's SKU, so it is saved: the refresh from Square brings it into our copy
      expect(res.body.saved).toEqual([
        { variationId: 'BDG1_V', sku: '10007' },
        { variationId: 'OLD1_V', sku: '10008' },
        { variationId: 'PRZ1_V2', sku: '10011' },
      ]);
      expect(res.body.failed).toEqual([
        { variationId: 'NOPE', name: 'NOPE', error: 'Not found.' },
        { variationId: 'GONE2_V', name: 'Retired Strap', error: 'Retired.' },
        { variationId: 'mug_V', name: 'Shop Mug', error: 'Already has a SKU.' },
      ]);
      const upsert = square.calls.find((c) => c.url.includes('batch-upsert'))!;
      expect(
        upsert.body.batches[0].objects.map(
          (o: { id: string; item_variation_data: { sku: string } }) => [
            o.id,
            o.item_variation_data.sku,
          ],
        ),
      ).toEqual([
        ['BDG1_V', '10007'],
        ['OLD1_V', '10008'],
        ['PRZ1_V2', '10011'],
      ]);
      expect(await lastSkuLog()).toEqual({ BDG1_V: '10007', OLD1_V: '10008', PRZ1_V2: '10011' });
      // the items Square changed are refreshed from it
      const refreshed = square.calls
        .filter((c) => c.url.includes('batch-retrieve'))
        .flatMap((c) => c.body.object_ids as string[]);
      expect(refreshed).toEqual(expect.arrayContaining(['BDG1', 'OLD1', 'PRZ1']));
      expect((await variation('GONE2_V')).sku).toBeNull();
      expect((await variation('mug_V')).sku).toBeNull();
    } finally {
      square.restore();
      await undoBadge();
      await undoMug();
      await sql(
        `update public.catalog_variations set sku = null where square_variation_id in ('OLD1_V', 'PRZ1_V2')`,
      );
    }
  });

  it('keeps and logs the SKUs Square saved when saving here fails afterwards', async () => {
    await seedManual('mug2', 'Shop Mug 2');
    const undo = await interfere('mug2_V', 'fail'); // the transaction fails after Square saved
    const square = fakeSquare();
    try {
      const res = await http
        .post('/admin/product-lists/skus/apply')
        .set(as(staff))
        .send({
          assignments: [
            { variationId: 'OLD1_V', sku: '10013' },
            { variationId: 'mug2_V', sku: '10014' },
          ],
        })
        .expect(200);
      expect(res.body.saved).toEqual([{ variationId: 'OLD1_V', sku: '10013' }]);
      expect(res.body.failed).toEqual([
        { variationId: 'mug2_V', name: 'Shop Mug 2', error: 'Not saved: disk full' },
      ]);
      expect((await variation('OLD1_V')).sku).toBe('10013');
      expect((await variation('mug2_V')).sku).toBeNull();
      expect(await lastSkuLog()).toEqual({ OLD1_V: '10013' });
    } finally {
      square.restore();
      await undo();
      await sql(
        `update public.catalog_variations set sku = null where square_variation_id = 'OLD1_V'`,
      );
    }
  });

  it('saves nothing here for a variation Square refuses, and says why', async () => {
    const before = await lastSkuLog();
    const square = fakeSquare({}, refused);
    try {
      const res = await http
        .post('/admin/product-lists/skus/apply')
        .set(as(staff))
        .send({ assignments: [{ variationId: 'HID1_V', sku: '10015' }] })
        .expect(200);
      expect(res.body).toEqual({
        success: true,
        saved: [],
        failed: [{ variationId: 'HID1_V', name: 'Hidden Convention One-off', error: 'Bad SKU.' }],
      });
      expect((await variation('HID1_V')).sku).toBeNull();
      expect(await lastSkuLog()).toEqual(before);
    } finally {
      square.restore();
    }
  });

  it('checks the SKUs sent', async () => {
    for (const assignments of [
      [],
      [{ variationId: 'FIG1_V', sku: '9999' }],
      [{ variationId: 'FIG1_V', sku: 'SH-ABCDEF' }],
      [
        { variationId: 'FIG1_V', sku: '10010' },
        { variationId: 'CHB1_V', sku: '10010' },
      ],
    ])
      await http
        .post('/admin/product-lists/skus/apply')
        .set(as(staff))
        .send({ assignments })
        .expect(400);
    await http
      .post('/admin/product-lists/skus/preview')
      .set(as(staff))
      .send({ variationIds: [] })
      .expect(400);
  });
});

describe('PUT /admin/product-lists/upc', () => {
  it('saves a barcode in Square first, and as the JAN of a single-variation product', async () => {
    const square = fakeSquare();
    try {
      const res = await http
        .put('/admin/product-lists/upc')
        .set(as(staff))
        .send({ variationId: 'CHB1_V', upc: '4901-2345-67894' })
        .expect(200);
      expect(res.body).toEqual({ success: true, upc: '4901234567894', warnings: [] });
      const upsert = square.calls.find((c) => c.url.includes('batch-upsert'))!;
      expect(upsert.body.batches[0].objects[0]).toMatchObject({
        id: 'CHB1_V',
        version: 5,
        item_variation_data: { upc: '4901234567894', track_inventory: true },
      });
      expect((await variation('CHB1_V')).upc).toBe('4901234567894');
      expect(await janOf('CHB1')).toBe('4901234567894');
    } finally {
      square.restore();
    }
  });

  it('warns about a wrong check digit and a code another product has, but saves it', async () => {
    const square = fakeSquare();
    try {
      // the Rem figure's JAN, whose last digit is off
      const res = await http
        .put('/admin/product-lists/upc')
        .set(as(staff))
        .send({ variationId: 'BDG1_V', upc: '4580000000001' })
        .expect(200);
      expect(res.body.upc).toBe('4580000000001');
      expect(res.body.warnings).toEqual([
        "The last digit (check digit) doesn't match: check the number was typed or scanned right.",
        'Another product already has this code: Rem 1/7 Scale Figure.',
        "Not saved as the product's JAN: Rem 1/7 Scale Figure already has it.",
      ]);
      expect((await variation('BDG1_V')).upc).toBe('4580000000001');
      expect(await janOf('BDG1')).toBeNull();
      expect(await janOf('FIG1')).toBe('4580000000001');
    } finally {
      square.restore();
    }
  });

  it('finds a duplicate written as UPC-A or EAN-13', async () => {
    await sql(
      `update public.catalog_variations set upc = '0012345678905' where square_variation_id = 'OLD1_V'`,
    );
    const square = fakeSquare();
    try {
      const res = await http
        .put('/admin/product-lists/upc')
        .set(as(staff))
        .send({ variationId: 'HID1_V', upc: '012345678905' })
        .expect(200);
      expect(res.body.warnings).toEqual([
        'Another product already has this code: Closed Pre-order Plush.',
      ]);
    } finally {
      square.restore();
    }
  });

  it('saves a hand-entered product here only, and clears a barcode with an empty value', async () => {
    const square = fakeSquare();
    try {
      await http
        .put('/admin/product-lists/upc')
        .set(as(staff))
        .send({ variationId: 'manual-tote_V', upc: '96385074' })
        .expect(200);
      expect(square.calls).toHaveLength(0);
      expect((await variation('manual-tote_V')).upc).toBe('96385074');
      expect(await janOf('manual-tote')).toBe('96385074');
      const cleared = await http
        .put('/admin/product-lists/upc')
        .set(as(staff))
        .send({ variationId: 'manual-tote_V', upc: '' })
        .expect(200);
      expect(cleared.body).toEqual({ success: true, upc: null, warnings: [] });
      expect((await variation('manual-tote_V')).upc).toBeNull();
      expect(await janOf('manual-tote')).toBeNull();
    } finally {
      square.restore();
    }
  });

  it("leaves a product's JAN alone when it has more than one variation, and warns about an 8-digit code in Square", async () => {
    const jan = await janOf('PRZ1');
    const square = fakeSquare();
    try {
      const res = await http
        .put('/admin/product-lists/upc')
        .set(as(staff))
        .send({ variationId: 'PRZ1_V2', upc: '40170725' })
        .expect(200);
      expect(res.body.upc).toBe('40170725');
      expect(res.body.warnings).toEqual([
        "Saved as the 8-digit code, so the till finds it when scanned. Square's Dashboard and POS can't edit an 8-digit barcode: change or clear it here.",
      ]);
      const upsert = square.calls.find((c) => c.url.includes('batch-upsert'))!;
      expect(upsert.body.batches[0].objects[0]).toMatchObject({
        id: 'PRZ1_V2',
        item_variation_data: { upc: '40170725' },
      });
      expect((await variation('PRZ1_V2')).upc).toBe('40170725');
      expect(await janOf('PRZ1')).toBe(jan); // one colour's barcode is not the product's JAN
    } finally {
      square.restore();
    }
  });

  it('changes nothing here when Square refuses the barcode', async () => {
    const before = await variation('OLD1_V');
    const jan = await janOf('OLD1');
    const logs = async () =>
      (
        await pglite.query<{ n: number }>(
          `select count(*)::int as n from public.admin_logs where action = 'products.upc_set'`,
        )
      ).rows[0].n;
    const logged = await logs();
    const square = fakeSquare({}, refused);
    try {
      const res = await http
        .put('/admin/product-lists/upc')
        .set(as(staff))
        .send({ variationId: 'OLD1_V', upc: '4006381333931' })
        .expect(502);
      expect(res.body.error).toBe('Square refused the barcode: Bad SKU.');
      expect((await variation('OLD1_V')).upc).toBe(before.upc);
      expect(await janOf('OLD1')).toBe(jan);
      expect(await logs()).toBe(logged);
    } finally {
      square.restore();
    }
  });

  it('refuses codes that are not 8, 12 or 13 digits, and unknown variations', async () => {
    for (const upc of ['12345', '12345678901234', 'ABCDEFGH'])
      await http
        .put('/admin/product-lists/upc')
        .set(as(staff))
        .send({ variationId: 'CHB1_V', upc })
        .expect(400);
    await http
      .put('/admin/product-lists/upc')
      .set(as(staff))
      .send({ variationId: 'NOPE', upc: '96385074' })
      .expect(404);
  });
});

describe('POST /admin/product-lists/export', () => {
  it('returns the catalogue as an .xlsx file with the rows in the order given', async () => {
    thumbnails.length = 0;
    const res = await http
      .post('/admin/product-lists/export')
      .set(as(staff))
      .set('Origin', ORIGIN)
      .send({
        variationIds: ['PRZ1_V2', 'FIG1_V', 'GONE1_V'],
        partner: 'Oomomo Calgary',
        sharePercent: 65,
      })
      .buffer(true)
      .parse((response, done) => {
        const parts: Buffer[] = [];
        response.on('data', (part: Buffer) => parts.push(part));
        response.on('end', () => done(null, Buffer.concat(parts)));
      })
      .expect(200);
    expect(res.headers['content-type']).toBe(
      'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
    );
    expect(res.headers['cache-control']).toBe('private, no-store');
    expect(res.headers['x-skipped-count']).toBe('1'); // the retired product
    expect(res.headers['access-control-expose-headers']).toContain('x-skipped-count');
    expect(res.headers['content-disposition']).toMatch(
      /^attachment; filename="Spin Hobby - Oomomo Calgary Product Catalogue - \d{4}-\d{2}-\d{2}\.xlsx"/,
    );
    const workbook = new ExcelJS.Workbook();
    await workbook.xlsx.load(res.body as ExcelJS.Buffer);
    const sheet = workbook.worksheets[0];
    expect(sheet.getCell('A1').value).toBe('Spin Hobby – Product Catalogue for Oomomo Calgary');
    expect(sheet.getRow(7).getCell(4).value).toBe('Miku Prize Figure – Blue');
    expect(sheet.getRow(8).getCell(2).value).toBe('10003');
    expect(sheet.getRow(8).getCell(9).value).toEqual({
      formula: 'ROUND(H8*$B$3,2)',
      result: 148.85,
    });
    expect(sheet.getRow(9).getCell(6).value).toBe('Total'); // the retired product is not listed
    expect(thumbnails).toEqual(['https://img/fig1.jpg']);
  });

  it('exports only the columns asked for', async () => {
    const res = await http
      .post('/admin/product-lists/export')
      .set(as(staff))
      .send({
        variationIds: ['FIG1_V'],
        partner: 'X',
        sharePercent: 65,
        columns: ['name', 'upc', 'srp'],
      })
      .buffer(true)
      .parse((r, cb) => {
        const chunks: Buffer[] = [];
        r.on('data', (c: Buffer) => chunks.push(c));
        r.on('end', () => cb(null, Buffer.concat(chunks)));
      })
      .expect(200);
    const wb = new ExcelJS.Workbook();
    await wb.xlsx.load(res.body as ExcelJS.Buffer);
    const header = wb.worksheets[0].getRow(6);
    expect([1, 2, 3, 4].map((i) => header.getCell(i).value)).toEqual([
      'UPC / JAN',
      'Product Name',
      'SRP (CAD)',
      null,
    ]);
  });

  it('sends no skipped count when every product is listed', async () => {
    const res = await http
      .post('/admin/product-lists/export')
      .set(as(staff))
      .send({ variationIds: ['FIG1_V'], partner: 'X', sharePercent: 65 })
      .expect(200);
    expect(res.headers['x-skipped-count']).toBeUndefined();
  });

  it('checks the partner, share and selection', async () => {
    for (const body of [
      { variationIds: ['FIG1_V'], partner: '', sharePercent: 65 },
      { variationIds: ['FIG1_V'], partner: 'X', sharePercent: 0 },
      { variationIds: ['FIG1_V'], partner: 'X', sharePercent: 100.5 },
      { variationIds: ['FIG1_V'], partner: 'X', sharePercent: 65.555 },
      { variationIds: [], partner: 'X', sharePercent: 65 },
      { variationIds: ['FIG1_V'], partner: 'X', sharePercent: 65, columns: [] },
      { variationIds: ['FIG1_V'], partner: 'X', sharePercent: 65, columns: ['name', 'secret'] },
      { variationIds: ['FIG1_V'], partner: 'X', sharePercent: 65, columns: 'name' },
    ])
      await http.post('/admin/product-lists/export').set(as(staff)).send(body).expect(400);
    await http
      .post('/admin/product-lists/export')
      .set(as(staff))
      .send({ variationIds: ['NOPE'], partner: 'X', sharePercent: 65 })
      .expect(404);
  });
});

describe('saved lists', () => {
  it('saves, reopens with live figures, updates and deletes a list', async () => {
    const created = await http
      .post('/admin/product-lists/saved')
      .set(as(staff))
      .send({
        name: 'Oomomo – Dec 2026',
        partner: 'Oomomo Calgary',
        sharePercent: 62.5,
        variationIds: ['BDG1_V', 'FIG1_V', 'GONE1_V'],
      })
      .expect(200);
    const list = created.body.list;
    expect(list).toMatchObject({
      name: 'Oomomo – Dec 2026',
      partner: 'Oomomo Calgary',
      sharePercent: 62.5,
      variationIds: ['BDG1_V', 'FIG1_V', 'GONE1_V'],
    });

    const all = await http.get('/admin/product-lists/saved').set(as(staff)).expect(200);
    expect(all.body.lists).toEqual([
      {
        id: list.id,
        name: 'Oomomo – Dec 2026',
        partner: 'Oomomo Calgary',
        sharePercent: 62.5,
        itemCount: 3,
        updatedAt: expect.any(String),
      },
    ]);

    await sql(
      `update public.catalog_variations set price_cents = 24900 where square_variation_id = 'FIG1_V'`,
    );
    const opened = await http
      .get(`/admin/product-lists/saved/${list.id}`)
      .set(as(staff))
      .expect(200);
    // today's price; out-of-stock rows kept; the retired product reported, not dropped silently
    expect(opened.body.rows.map((r: { variationId: string }) => r.variationId)).toEqual([
      'BDG1_V',
      'FIG1_V',
    ]);
    expect(opened.body.rows[0].stock).toBe(0);
    expect(opened.body.rows[1].priceCents).toBe(24900);
    expect(opened.body.missing).toEqual(['GONE1_V']);
    expect(opened.body.list.variationIds).toEqual(['BDG1_V', 'FIG1_V', 'GONE1_V']);

    const updated = await http
      .put(`/admin/product-lists/saved/${list.id}`)
      .set(as(staff))
      .send({ name: 'Oomomo – Jan 2027', partner: '', sharePercent: 65, variationIds: ['FIG1_V'] })
      .expect(200);
    expect(updated.body.list).toMatchObject({
      id: list.id,
      name: 'Oomomo – Jan 2027',
      partner: '',
      sharePercent: 65,
      variationIds: ['FIG1_V'],
    });

    await http.delete(`/admin/product-lists/saved/${list.id}`).set(as(staff)).expect(200);
    await http.get(`/admin/product-lists/saved/${list.id}`).set(as(staff)).expect(404);
    await http.delete(`/admin/product-lists/saved/${list.id}`).set(as(staff)).expect(404);
    const logged = await pglite.query<{ action: string }>(
      `select action from public.admin_logs where target = $1 order by created_at`,
      [list.id],
    );
    expect(logged.rows.map((r) => r.action)).toEqual([
      'product_list.saved',
      'product_list.saved',
      'product_list.deleted',
    ]);
  });

  it('checks the list sent and the id', async () => {
    await http
      .post('/admin/product-lists/saved')
      .set(as(staff))
      .send({ name: '', variationIds: ['FIG1_V'] })
      .expect(400);
    await http
      .post('/admin/product-lists/saved')
      .set(as(staff))
      .send({ name: 'X', variationIds: [] })
      .expect(400);
    await http.get('/admin/product-lists/saved/not-a-uuid').set(as(staff)).expect(400);
    await http
      .put('/admin/product-lists/saved/00000000-0000-4000-8000-000000000000')
      .set(as(staff))
      .send({ name: 'X', variationIds: ['FIG1_V'] })
      .expect(404);
  });
});
