import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { seedProduct } from '../support/harness.js';
import { startShop } from '../support/shop.js';

const shop = await startShop();
afterAll(async () => {
  delete process.env.FACE_POINTS;
  await shop.close();
});
const { http, owner, staff, shopper, pglite } = shop;
const asStaff = { Authorization: staff.auth };

const FIG = 'https://img/fig1.jpg'; // the main photo startShop gives FIG1
const MIKU = 'https://img/prz1.jpg';
const MIKU_BACK = 'https://img/prz1-back.jpg';
const HIDDEN = 'https://img/hid1.jpg';
const addPhoto = (id: string, url: string, sort: number) =>
  pglite.query(
    'insert into public.product_images (square_item_id, image_url, sort_order) values ($1, $2, $3)',
    [id, url, sort],
  );
await addPhoto('PRZ1', MIKU, 1);
await addPhoto('PRZ1', MIKU_BACK, 2);
await addPhoto('HID1', HIDDEN, 1);

const code = (await http.post('/admin/imports/pairing').set({ Authorization: owner.auth })).body
  .code as string;
const token = (await http.post('/gleamshelf/pair').send({ code, label: 'Studio' })).body
  .token as string;
const asApp = { Authorization: `Bearer ${token}` };

const POINT = { x: 50, y: 20, zoom: 2 };
const claim = async (body: object = {}) =>
  (await http.post('/gleamshelf/face-points/claim').set(asApp).send(body).expect(200)).body
    .photos as { productId: string; imageUrl: string }[];
const send = (productId: string, imageUrl: string, point?: unknown) =>
  http.post('/gleamshelf/face-points/report').set(asApp).send({ productId, imageUrl, point });
const report = async (productId: string, imageUrl: string, point: unknown) =>
  (await send(productId, imageUrl, point).expect(200)).body.saved as boolean;
const setByHand = (id: string, url: string, point: object) =>
  http
    .put(`/admin/products/${id}/photo-focus`)
    .set(asStaff)
    .send({ url, ...point })
    .expect(200);
const clearByHand = (id: string, url: string) =>
  http.delete(`/admin/products/${id}/photo-focus`).query({ url }).set(asStaff).expect(200);
const focusOf = async (id: string) =>
  (await http.get(`/admin/products/${id}/photo-focus`).set(asStaff).expect(200)).body.focus;
const rows = async (table: 'photo_focus' | 'photo_face_looks') =>
  (await pglite.query(`select * from public.${table}`)).rows as Record<string, unknown>[];

beforeEach(async () => {
  process.env.FACE_POINTS = 'on';
  await pglite.exec('delete from public.photo_focus; delete from public.photo_face_looks;');
});

describe('claiming photos to look at', () => {
  it('gives the main photo of each product shoppers can see', async () => {
    expect(await claim()).toEqual([
      { productId: 'FIG1', imageUrl: FIG },
      { productId: 'PRZ1', imageUrl: MIKU },
    ]);
  });

  it('takes a photo kept off the website for what it is: not the main photo', async () => {
    await pglite.query(
      'insert into public.website_hidden_photos (square_item_id, image_id) values ($1, $2)',
      ['PRZ1', MIKU],
    );
    expect(await claim({ after: 'FIG1' })).toEqual([{ productId: 'PRZ1', imageUrl: MIKU_BACK }]);
    await pglite.exec('delete from public.website_hidden_photos');
  });

  it('leaves out a photo that has a point, also one from before points said who set them', async () => {
    await pglite.query(
      'insert into public.photo_focus (square_item_id, image_url, x, y, zoom) values ($1, $2, 40, 30, 1)',
      ['FIG1', FIG],
    );
    expect((await rows('photo_focus'))[0].set_by).toBe('person');
    expect((await claim()).map((p) => p.productId)).toEqual(['PRZ1']);
  });

  it('gives at most 20, and the next ones after the last product', async () => {
    const ids = Array.from({ length: 21 }, (_, i) => `ZZ${String(i).padStart(2, '0')}`);
    for (const id of ids)
      await seedProduct(pglite, {
        id,
        name: `Figure ${id}`,
        category: 'Scale Figures',
        priceCents: 1000,
        image: `https://img/${id}.jpg`,
      });
    const first = await claim();
    expect(first).toHaveLength(20);
    const next = await claim({ after: first[19].productId });
    expect([...first, ...next].map((p) => p.productId)).toEqual(['FIG1', 'PRZ1', ...ids]);
    expect(await claim({ after: 'ZZ20' })).toEqual([]);
    await pglite.query('delete from public.catalog_products where square_item_id = any($1)', [ids]);
  });
});

describe('reporting what was seen', () => {
  it("keeps a point as the app's, and does not ask about the photo again", async () => {
    expect(await report('FIG1', FIG, POINT)).toBe(true);
    expect(await focusOf('FIG1')).toEqual({ [FIG]: POINT });
    expect((await rows('photo_focus'))[0].set_by).toBe('app');
    expect((await claim()).map((p) => p.productId)).toEqual(['PRZ1']);
  });

  it('remembers "no face" for that photo; a new main photo is looked at', async () => {
    expect(await report('PRZ1', MIKU, null)).toBe(true);
    expect(await focusOf('PRZ1')).toEqual({});
    expect((await claim()).map((p) => p.productId)).toEqual(['FIG1']);

    const renewed = 'https://img/prz1-new.jpg';
    await addPhoto('PRZ1', renewed, 0);
    expect(await claim({ after: 'FIG1' })).toEqual([{ productId: 'PRZ1', imageUrl: renewed }]);
    await pglite.query('delete from public.product_images where image_url = $1', [renewed]);
  });

  it('keeps the first answer only', async () => {
    await report('FIG1', FIG, POINT);
    expect(await report('FIG1', FIG, { x: 1, y: 1, zoom: 1 })).toBe(false);
    expect(await report('FIG1', FIG, null)).toBe(false);
    expect(await focusOf('FIG1')).toEqual({ [FIG]: POINT });

    await report('PRZ1', MIKU, null);
    expect(await report('PRZ1', MIKU, POINT)).toBe(false);
    expect(await focusOf('PRZ1')).toEqual({});
  });

  it.each([
    ['x above 100', { ...POINT, x: 101 }],
    ['y below 0', { ...POINT, y: -1 }],
    ['zoom below 1', { ...POINT, zoom: 0.5 }],
    ['zoom above 4', { ...POINT, zoom: 5 }],
    ['no point at all', undefined],
  ])('refuses %s', async (_, point) => {
    await send('FIG1', FIG, point).expect(400);
    expect(await rows('photo_focus')).toEqual([]);
    expect(await rows('photo_face_looks')).toEqual([]);
  });

  it('refuses a photo of another product', async () => {
    await send('PRZ1', FIG, POINT).expect(404);
    await send('PRZ1', FIG, null).expect(404);
    expect(await rows('photo_focus')).toEqual([]);
    expect(await rows('photo_face_looks')).toEqual([]);
  });
});

describe("a person's choice", () => {
  const BY_HAND = { x: 10, y: 11, zoom: 1.5 };

  it('is not changed by a report, also when it was made after the claim', async () => {
    expect((await claim())[0]).toEqual({ productId: 'FIG1', imageUrl: FIG });
    await setByHand('FIG1', FIG, BY_HAND);
    expect(await report('FIG1', FIG, POINT)).toBe(false);
    expect(await focusOf('FIG1')).toEqual({ [FIG]: BY_HAND });
    expect((await rows('photo_focus'))[0].set_by).toBe('person');
  });

  it('is not changed by "no face" either, and the app is told its answer was not used', async () => {
    await setByHand('FIG1', FIG, BY_HAND);
    expect(await report('FIG1', FIG, null)).toBe(false);
    expect(await focusOf('FIG1')).toEqual({ [FIG]: BY_HAND });
  });

  it("replaces the app's point and becomes the person's", async () => {
    await report('FIG1', FIG, POINT);
    await setByHand('FIG1', FIG, BY_HAND);
    expect(await report('FIG1', FIG, POINT)).toBe(false);
    expect(await focusOf('FIG1')).toEqual({ [FIG]: BY_HAND });
    expect((await rows('photo_focus'))[0].set_by).toBe('person');
  });

  it.each([
    ['their own point', () => setByHand('FIG1', FIG, BY_HAND)],
    ["the app's point", () => report('FIG1', FIG, POINT)],
  ])('to clear %s stands: the photo is not filled again', async (_, fill) => {
    await fill();
    await clearByHand('FIG1', FIG);
    expect((await claim()).map((p) => p.productId)).toEqual(['PRZ1']);
    expect(await report('FIG1', FIG, POINT)).toBe(false);
    expect(await focusOf('FIG1')).toEqual({});
    expect((await rows('photo_face_looks')).map((r) => r.outcome)).toEqual(['cleared']);
  });

  it('can still be made after clearing', async () => {
    await setByHand('FIG1', FIG, BY_HAND);
    await clearByHand('FIG1', FIG);
    await setByHand('FIG1', FIG, POINT);
    expect(await focusOf('FIG1')).toEqual({ [FIG]: POINT });
  });

  it('to clear a photo that has no point changes nothing', async () => {
    await clearByHand('FIG1', FIG);
    expect((await claim())[0]).toEqual({ productId: 'FIG1', imageUrl: FIG });
  });
});

describe('who may, and when', () => {
  it('gives nothing and keeps nothing while switched off (the default)', async () => {
    delete process.env.FACE_POINTS;
    expect(await claim()).toEqual([]);
    expect(await report('FIG1', FIG, POINT)).toBe(false);
    expect(await report('PRZ1', MIKU, null)).toBe(false);
    expect(await rows('photo_focus')).toEqual([]);
    expect(await rows('photo_face_looks')).toEqual([]);
  });

  it.each(['claim', 'report'])("needs the app's token to %s", async (route) => {
    const path = `/gleamshelf/face-points/${route}`;
    const body = { productId: 'FIG1', imageUrl: FIG, point: POINT };
    await http.post(path).send(body).expect(401);
    await http.post(path).set({ Authorization: 'Bearer nonsense' }).send(body).expect(401);
    await http.post(path).set({ Authorization: shopper.auth }).send(body).expect(401);
    await http.post(path).set(asStaff).send(body).expect(401);
  });
});
