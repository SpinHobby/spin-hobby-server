import { afterAll, describe, expect, it } from 'vitest';
import { startShop } from '../support/shop.js';

const shop = await startShop();
afterAll(() => shop.close());
const { http, staff, shopper, pglite } = shop;
const asStaff = { Authorization: staff.auth };
const MODEL = {
  url: 'https://files.example/models/fig1-box.glb',
  kind: 'box',
  label: 'Built from photos of the box: the box only, not what is inside.',
  heightMm: 230,
  posterUrl: 'https://files.example/models/fig1-box.jpg',
};
const SHOWN = {
  url: MODEL.url,
  kind: MODEL.kind,
  label: MODEL.label,
  heightMm: MODEL.heightMm,
  posterUrl: MODEL.posterUrl,
};

const onPage = async (id = 'FIG1') =>
  (await http.get(`/square/catalog/${id}`).expect(200)).body.item as {
    model?: unknown;
    images: string[];
  };
const inList = async (id = 'FIG1') =>
  ((await http.get('/products').expect(200)).body.items as { id: string; model?: unknown }[]).find(
    (p) => p.id === id,
  )!;

describe("a product's 3D model", () => {
  it('is not there until staff give one', async () => {
    expect((await onPage()).model).toBeUndefined();
    expect((await inList()).model).toBeUndefined();
    const got = await http.get('/admin/products/FIG1/model').set(asStaff).expect(200);
    expect(got.body.model).toBeNull();
  });

  it('shows on the product page and in the list once set, beside the photos (never one of them)', async () => {
    const before = (await onPage()).images;
    const saved = await http.put('/admin/products/FIG1/model').set(asStaff).send(MODEL).expect(200);
    expect(saved.body.model).toMatchObject({ ...SHOWN, hidden: false });
    expect((await onPage()).model).toEqual(SHOWN);
    expect((await onPage()).images).toEqual(before);
    expect((await inList()).model).toEqual(SHOWN);
    // other products are unchanged
    expect((await inList('PRZ1')).model).toBeUndefined();
    const got = await http.get('/admin/products/FIG1/model').set(asStaff).expect(200);
    expect(got.body.model).toMatchObject({ ...SHOWN, hidden: false });
  });

  it('gives null for a height or picture that is not known', async () => {
    await http
      .put('/admin/products/FIG1/model')
      .set(asStaff)
      .send({ url: MODEL.url, kind: 'scan', label: MODEL.label })
      .expect(200);
    expect((await onPage()).model).toEqual({
      url: MODEL.url,
      kind: 'scan',
      label: MODEL.label,
      heightMm: null,
      posterUrl: null,
    });
  });

  it('is kept but not shown when hidden', async () => {
    await http
      .put('/admin/products/FIG1/model')
      .set(asStaff)
      .send({ ...MODEL, hidden: true })
      .expect(200);
    expect((await onPage()).model).toBeUndefined();
    expect((await inList()).model).toBeUndefined();
    const got = await http.get('/admin/products/FIG1/model').set(asStaff).expect(200);
    expect(got.body.model).toMatchObject({ ...SHOWN, hidden: true });
  });

  it('refuses bad addresses, kinds, sentences and heights, and a product that does not exist', async () => {
    for (const bad of [
      { url: 'http://files.example/m.glb' },
      { url: 'https://files.example/m.gltf' },
      { url: 'https://files.example/m.glb.zip' },
      { url: `https://files.example/${'a'.repeat(2000)}.glb` },
      { url: undefined },
      { posterUrl: 'http://files.example/m.jpg' },
      { posterUrl: `https://files.example/${'a'.repeat(2000)}.jpg` },
      { kind: 'photo' },
      { kind: undefined },
      { label: 'too short' },
      { label: 'x'.repeat(301) },
      { label: '🎁🎁🎁🎁🎁' },
      { label: undefined },
      { heightMm: 4 },
      { heightMm: 3001 },
      { heightMm: 12.5 },
      { hidden: 'yes' },
    ])
      await http
        .put('/admin/products/FIG1/model')
        .set(asStaff)
        .send({ ...MODEL, ...bad })
        .expect(400);
    await http.put('/admin/products/NOPE/model').set(asStaff).send(MODEL).expect(404);
    // what was stored before is untouched
    const got = await http.get('/admin/products/FIG1/model').set(asStaff).expect(200);
    expect(got.body.model).toMatchObject({ ...SHOWN, hidden: true });
  });

  it('can be removed', async () => {
    await http.put('/admin/products/FIG1/model').set(asStaff).send(MODEL).expect(200);
    expect((await onPage()).model).toEqual(SHOWN);
    const gone = await http.delete('/admin/products/FIG1/model').set(asStaff).expect(200);
    expect(gone.body.removed).toBe(true);
    expect((await onPage()).model).toBeUndefined();
    const again = await http.delete('/admin/products/FIG1/model').set(asStaff).expect(200);
    expect(again.body.removed).toBe(false);
    const rows = await pglite.query('select 1 from public.product_models');
    expect(rows.rows).toHaveLength(0);
  });

  it('is managed by staff only', async () => {
    const asShopper = { Authorization: shopper.auth };
    await http.get('/admin/products/FIG1/model').set(asShopper).expect(403);
    await http.put('/admin/products/FIG1/model').set(asShopper).send(MODEL).expect(403);
    await http.delete('/admin/products/FIG1/model').set(asShopper).expect(403);
    await http.get('/admin/products/FIG1/model').expect(401);
    await http.put('/admin/products/FIG1/model').send(MODEL).expect(401);
    await http.delete('/admin/products/FIG1/model').expect(401);
  });
});
