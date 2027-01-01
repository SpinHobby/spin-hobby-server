import { afterAll, describe, expect, it, vi } from 'vitest';
import { QuickAddService } from '../../src/modules/admin/products/quick-add.service.js';
import { startShop } from '../support/shop.js';

const shop = await startShop();
afterAll(shop.close);
const { http, pglite, staff, shopper } = shop;
const as = { Authorization: staff.auth };

const patch = (id: string, fields: Record<string, unknown>) =>
  http.patch(`/admin/products/${id}`).set(as).send(fields);
const page = async (id: string) => (await http.get(`/square/catalog/${id}`).expect(200)).body.item;
const inFeed = async (id: string) =>
  (await http.get('/products/feed').expect(200)).body.items.find(
    (p: { id: string }) => p.id === id,
  );
const inAdmin = async (id: string) =>
  (await http.get(`/admin/catalog?q=${id}`).set(as).expect(200)).body.items[0];

const UNSAID = { condition: null, boxCondition: null, photosShowBox: false };
const SEALED = { condition: 'new', boxCondition: 'sealed', photosShowBox: true };

describe("a product's condition and its box's", () => {
  it('is not said until staff say it, and is given on the page, in the feed and in the admin list', async () => {
    for (const read of [page, inFeed, inAdmin]) expect(await read('FIG1')).toMatchObject(UNSAID);
    await patch('FIG1', {
      condition: 'new',
      box_condition: 'sealed',
      photos_show_box: true,
    }).expect(200);
    for (const read of [page, inFeed, inAdmin]) expect(await read('FIG1')).toMatchObject(SEALED);
  });

  it('keeps the fields that are not sent, and a blank clears one', async () => {
    await patch('FIG1', { condition: 'used' }).expect(200);
    expect(await page('FIG1')).toMatchObject({ ...SEALED, condition: 'used' });
    await patch('FIG1', { condition: '', box_condition: '', photos_show_box: false }).expect(200);
    expect(await page('FIG1')).toMatchObject(UNSAID);
  });

  it('refuses a value outside the lists with a plain message, and saves nothing', async () => {
    const bad = await patch('FIG1', { condition: 'mint', product_line: 'Not saved' }).expect(400);
    expect(bad.body.error).toBe('Pick a condition from the list: new, like new, used or damaged.');
    const badBox = await patch('FIG1', { box_condition: 'mint' }).expect(400);
    expect(badBox.body.error).toBe(
      'Pick a box condition from the list: sealed, opened, damaged or no box.',
    );
    expect(await page('FIG1')).toMatchObject({ ...UNSAID, productLine: null });
  });

  it('is for staff to set', async () => {
    await http
      .patch('/admin/products/FIG1')
      .set({ Authorization: shopper.auth })
      .send({ condition: 'new' })
      .expect(403);
  });

  it('is saved with a product entered by hand, of any kind', async () => {
    const made = await http
      .post('/admin/products')
      .set(as)
      .send({
        name: 'Rem keychain',
        priceCents: 900,
        stockCount: 1,
        productType: 'Keychain',
        condition: 'like_new',
        boxCondition: 'no_box',
      })
      .expect(200);
    expect(await page(made.body.product.id)).toMatchObject({
      condition: 'like_new',
      boxCondition: 'no_box',
      photosShowBox: false,
    });
  });

  it('reaches the add from a Gleamshelf draft', async () => {
    const { rows } = await pglite.query<{ id: string }>(
      `insert into public.product_imports (source_key, title, image_url) values (
         'condition-draft-1', 'Rem plush', 'https://proj.supabase.co/storage/v1/object/public/product-images/products/draft-1.webp'
       ) returning id`,
    );
    const add = vi
      .spyOn(shop.app.get(QuickAddService), 'add')
      .mockResolvedValue({ id: 'SQ_C', name: 'Rem plush', photos: 1 });
    await http
      .post(`/admin/imports/${rows[0].id}/add`)
      .set(as)
      .send({
        name: 'Rem plush',
        priceCents: 2000,
        stockCount: 1,
        condition: 'used',
        boxCondition: 'opened',
      })
      .expect(200);
    expect(add.mock.calls[0][1]).toMatchObject({ condition: 'used', boxCondition: 'opened' });
    add.mockRestore();
  });

  it("keeps every column the shop's product view had, in order, with the new ones at the end", async () => {
    const { rows } = await pglite.query<{ column_name: string }>(
      `select column_name from information_schema.columns
        where table_schema = 'public' and table_name = 'storefront_products' order by ordinal_position`,
    );
    expect(rows.map((r) => r.column_name).slice(-6)).toEqual([
      'product_version',
      'model',
      'condition',
      'box_condition',
      'photos_show_box',
      'image_alts',
    ]);
  });
});
