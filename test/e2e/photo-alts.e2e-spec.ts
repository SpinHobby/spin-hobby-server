import { afterAll, describe, expect, it } from 'vitest';
import { startShop } from '../support/shop.js';

const shop = await startShop();
afterAll(() => shop.close());
const { http, staff, shopper, pglite } = shop;
const asStaff = { Authorization: staff.auth };
const FRONT = 'https://sq.example/rem-front.jpg';
const BACK = 'https://sq.example/rem-back.jpg';

await pglite.query(
  "insert into public.product_images (square_item_id, image_url, sort_order) values ('FIG1', $1, 7), ('FIG1', $2, 8)",
  [FRONT, BACK],
);
const shopAlts = async () =>
  (
    (await http.get('/products').expect(200)).body.items as {
      id: string;
      alts?: Record<string, string>;
    }[]
  ).find((p) => p.id === 'FIG1')!.alts;
const describePhoto = (body: object, item = 'FIG1') =>
  http.put(`/admin/products/${item}/photo-alt`).set(asStaff).send(body);

describe("a product photo's alt text", () => {
  it('is saved for one photo, and the shop gets it with the product', async () => {
    expect(await shopAlts()).toBeUndefined();
    const saved = await describePhoto({ url: BACK, altText: 'The back of the box' }).expect(200);
    expect(saved.body.alts).toEqual({ [BACK]: 'The back of the box' });
    expect(await shopAlts()).toEqual({ [BACK]: 'The back of the box' });
    const listed = await http.get('/admin/products/FIG1/photo-alts').set(asStaff).expect(200);
    expect(listed.body.alts).toEqual({ [BACK]: 'The back of the box' });
  });

  it("is cleaned like a draft's: one line of plain text, 125 characters at most", async () => {
    const messy = `  Rem\n in a\t<b>blue</b> \u202edress ${'x'.repeat(200)}`;
    const { body } = await describePhoto({ url: FRONT, altText: messy }).expect(200);
    expect(body.alts[FRONT]).toBe(`Rem in a <b>blue</b> dress ${'x'.repeat(200)}`.slice(0, 125));
  });

  it('is taken away by a blank one, and the other photo keeps its own', async () => {
    await describePhoto({ url: FRONT, altText: '   ' }).expect(200);
    expect(await shopAlts()).toEqual({ [BACK]: 'The back of the box' });
    await describePhoto({ url: BACK, altText: null }).expect(200);
    expect(await shopAlts()).toBeUndefined();
  });

  it('goes to the edited photo that takes the place of the one it described (a product of our own)', async () => {
    const [old, other, edited] = ['old', 'other', 'edited'].map(
      (n) => `https://img.example/${n}.jpg`,
    );
    const made = await http
      .post('/admin/products')
      .set(asStaff)
      .send({ name: 'Keychain', priceCents: 900, imageUrls: [old, other] })
      .expect(200);
    const id = made.body.product.id as string;
    await describePhoto({ url: old, altText: 'A round keychain' }, id).expect(200);
    const save = (body: object) =>
      http.patch(`/admin/products/${id}/catalog`).set(asStaff).send(body);
    const alts = async () =>
      (await http.get(`/admin/products/${id}/photo-alts`).set(asStaff).expect(200)).body.alts;
    for (const photoReplaces of [null, 'x', [old], { [edited]: 5 }])
      await save({ imageUrls: [edited, other], photoReplaces }).expect(400);
    expect(await alts()).toEqual({ [old]: 'A round keychain' });

    const sent = { imageUrls: [edited, other], photoReplaces: { [edited]: old } };
    await save(sent).expect(200);
    expect(await alts()).toEqual({ [edited]: 'A round keychain' });
    // the same save again (it is sent again when a later step failed) changes nothing, and never undoes newer words
    await describePhoto({ url: edited, altText: null }, id).expect(200);
    await save({ ...sent, photoReplaces: { [edited]: other } }).expect(200);
    expect(await alts()).toEqual({});
    // words of another product's photo are not taken
    await describePhoto({ url: FRONT, altText: 'Rem' }).expect(200);
    await save({ imageUrls: [old], photoReplaces: { [old]: FRONT } }).expect(200);
    expect(await alts()).toEqual({});
    await describePhoto({ url: FRONT, altText: null }).expect(200);
  });

  it('is refused for a photo of another product, when it is not text, and from shoppers', async () => {
    await describePhoto({ url: FRONT, altText: 'Rem' }, 'PRZ1').expect(404);
    await describePhoto({ url: FRONT, altText: 5 }).expect(400);
    await describePhoto({ url: FRONT }).expect(400);
    const asShopper = { Authorization: shopper.auth };
    await http
      .put('/admin/products/FIG1/photo-alt')
      .set(asShopper)
      .send({ url: FRONT, altText: 'Rem' })
      .expect(403);
    await http.get('/admin/products/FIG1/photo-alts').set(asShopper).expect(403);
    expect(await shopAlts()).toBeUndefined();
  });
});
