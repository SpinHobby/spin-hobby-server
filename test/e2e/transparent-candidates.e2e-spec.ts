import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { ProductBackgroundsService } from '../../src/modules/admin/products/product-backgrounds.service.js';
import { seedProduct } from '../support/harness.js';
import { startShop } from '../support/shop.js';

const shop = await startShop();
afterAll(shop.close);
const { app, http, owner, staff, shopper, pglite } = shop;

/** A product with these photos in Square, in Square's order. */
async function product(id: string, images: string[], availability: 'auto' | 'hidden' = 'auto') {
  await seedProduct(pglite, {
    id,
    name: `${id} Figure`,
    category: 'Figures',
    priceCents: 3000,
    stock: 1,
    availability,
  });
  for (const [i, image] of images.entries())
    await pglite.query(
      'insert into public.product_images (square_item_id, square_image_id, image_url, sort_order) values ($1, $2, $3, $4)',
      [id, image, `https://sq.example/${image}.jpg`, i],
    );
}
const cutout = (itemId: string, imageId: string, transparent: boolean) =>
  pglite.query(
    "insert into public.product_cutouts (square_item_id, image_id, cutout_url, transparent) values ($1, $2, 'https://store.example/cut.png', $3)",
    [itemId, imageId, transparent],
  );
const hideOnWebsite = (itemId: string, imageId: string) =>
  pglite.query(
    'insert into public.website_hidden_photos (square_item_id, image_id) values ($1, $2)',
    [itemId, imageId],
  );
let batchId: string;
const job = (itemId: string, imageId: string, status: string, modeUsed = 'product') =>
  pglite.query(
    "insert into public.photo_jobs (batch_id, square_item_id, image_id, source_url, status, details) values ($1, $2, $3, 'https://sq.example/old.jpg', $4, $5)",
    [batchId, itemId, imageId, status, JSON.stringify({ modeUsed })],
  );

type Group = { total: number; items: { itemId: string; name: string; photoUrl: string }[] };
type Kind = 'ready' | 'turnedDown' | 'drawn' | 'bakedIn' | 'otherFirstPhoto' | 'notInSquare';
const list = async () =>
  (
    await http
      .get('/admin/product-backgrounds/transparent-candidates')
      .set({ Authorization: staff.auth })
      .expect(200)
  ).body as { inProgress: number } & Record<Kind, Group>;
const ids = (group: Group) => group.items.map((i) => i.itemId);

beforeAll(async () => {
  // the sample products' photos are not in Square: this file counts its own
  await pglite.exec('delete from public.product_images');
  batchId = (
    await pglite.query<{ id: string }>(
      "insert into public.photo_batches (created_by, options) values ($1, '{}') returning id",
      [owner.id],
    )
  ).rows[0].id;
});

describe('the products whose main photo is not on the shop background yet', () => {
  it('is for staff only', async () => {
    const path = '/admin/product-backgrounds/transparent-candidates';
    await http.get(path).expect(401);
    await http.get(path).set({ Authorization: shopper.auth }).expect(403);
  });

  it('lists shown Square products by their first photo, and leaves out the ones that are done, hidden or without a photo', async () => {
    await product('TC_OLD', ['OLD_1', 'OLD_2']);
    await product('TC_DONE', ['DONE_1', 'DONE_2']);
    await cutout('TC_DONE', 'DONE_1', true);
    // only its second photo is transparent: the first is the one shoppers see in the lists
    await product('TC_SECOND', ['SECOND_1', 'SECOND_2']);
    await cutout('TC_SECOND', 'SECOND_2', true);
    await product('TC_HIDDEN', ['HIDDEN_1'], 'hidden');
    await product('TC_EMPTY', []);

    const got = await list();
    expect(got.ready).toEqual({
      total: 2,
      items: [
        { itemId: 'TC_OLD', name: 'TC_OLD Figure', photoUrl: 'https://sq.example/OLD_1.jpg' },
        {
          itemId: 'TC_SECOND',
          name: 'TC_SECOND Figure',
          photoUrl: 'https://sq.example/SECOND_1.jpg',
        },
      ],
    });
    expect(got.inProgress).toBe(0);
    for (const kind of [
      'turnedDown',
      'drawn',
      'bakedIn',
      'otherFirstPhoto',
      'notInSquare',
    ] as const)
      expect(got[kind]).toEqual({ total: 0, items: [] });
  });

  it('counts products with a photo waiting, being worked on or ready to check, and does not list them', async () => {
    for (const status of ['queued', 'running', 'done']) {
      await product(`TC_${status}`, [`IMG_${status}`]);
      await job(`TC_${status}`, `IMG_${status}`, status);
    }
    // a failed or cancelled photo was never decided on: it can be sent again
    for (const status of ['failed', 'cancelled']) {
      await product(`TC_${status}`, [`IMG_${status}`]);
      await job(`TC_${status}`, `IMG_${status}`, status);
    }
    const got = await list();
    expect(got.inProgress).toBe(3);
    expect(ids(got.ready)).toEqual(['TC_cancelled', 'TC_failed', 'TC_OLD', 'TC_SECOND']);
  });

  it('lists a turned-down photo apart, until it is sent again or the product gets another photo', async () => {
    await product('TC_NO', ['NO_1']);
    await job('TC_NO', 'NO_1', 'rejected');
    let got = await list();
    expect(ids(got.turnedDown)).toEqual(['TC_NO']);
    expect(ids(got.ready)).not.toContain('TC_NO');

    await job('TC_NO', 'NO_1', 'queued');
    got = await list();
    expect(got.turnedDown.total).toBe(0);
    expect(got.inProgress).toBe(4);

    await pglite.exec(
      "delete from public.photo_jobs where image_id = 'NO_1' and status = 'queued'",
    );
    await pglite.exec(
      "update public.product_images set square_image_id = 'NO_2' where square_image_id = 'NO_1'",
    );
    got = await list();
    expect(got.turnedDown.total).toBe(0);
    expect(ids(got.ready)).toContain('TC_NO');
  });

  it('lists a drawn clean photo apart, and an old photo that was brought back with the turned-down ones', async () => {
    await product('TC_DRAWN', ['DRAWN_NEW']);
    await job('TC_DRAWN', 'DRAWN_OLD', 'applied', 'clean');
    await product('TC_BACK', ['BACK_OLD']);
    await job('TC_BACK', 'BACK_OLD', 'applied', 'clean');
    await product('TC_UNDONE', ['UNDONE_OLD']);
    await job('TC_UNDONE', 'UNDONE_OLD', 'applied', 'product');
    // an improved photo from the time before cut-outs were kept is a real photo
    await product('TC_REAL', ['REAL_NEW']);
    await job('TC_REAL', 'REAL_OLD', 'applied', 'product');
    const got = await list();
    expect(ids(got.drawn)).toEqual(['TC_DRAWN']);
    expect(ids(got.turnedDown)).toEqual(['TC_BACK', 'TC_UNDONE']);
    expect(ids(got.ready)).toContain('TC_REAL');
  });

  it('lists apart what a batch cannot help with: a cut-out that is not transparent, another first photo in Square, photos not in Square', async () => {
    await product('TC_BAKED', ['BAKED_1']);
    await cutout('TC_BAKED', 'BAKED_1', false);

    // Square's first photo is kept off the website, so the website's main photo is the second one
    await product('TC_OTHER', ['OTHER_1', 'OTHER_2']);
    await hideOnWebsite('TC_OTHER', 'OTHER_1');
    // the same, but what shoppers see is on the shop background already
    await product('TC_OTHER_DONE', ['OTHER_DONE_1', 'OTHER_DONE_2']);
    await hideOnWebsite('TC_OTHER_DONE', 'OTHER_DONE_1');
    await cutout('TC_OTHER_DONE', 'OTHER_DONE_2', true);

    // photos kept in the shop's own database are known by their address
    for (const id of ['TC_OURS', 'TC_OURS_DONE']) {
      await product(id, []);
      await pglite.query(
        "update public.catalog_products set source = 'manual' where square_item_id = $1",
        [id],
      );
      await pglite.query(
        'insert into public.product_images (square_item_id, image_url) values ($1, $2)',
        [id, `https://store.example/${id}.jpg`],
      );
    }
    await cutout('TC_OURS_DONE', 'https://store.example/TC_OURS_DONE.jpg', true);

    const got = await list();
    expect(ids(got.bakedIn)).toEqual(['TC_BAKED']);
    expect(got.otherFirstPhoto.items).toEqual([
      { itemId: 'TC_OTHER', name: 'TC_OTHER Figure', photoUrl: 'https://sq.example/OTHER_2.jpg' },
    ]);
    expect(got.notInSquare).toEqual({
      total: 1,
      items: [
        {
          itemId: 'TC_OURS',
          name: 'TC_OURS Figure',
          photoUrl: 'https://store.example/TC_OURS.jpg',
        },
      ],
    });
    expect(ids(got.ready).filter((id) => /BAKED|OTHER|OURS/.test(id))).toEqual([]);
  });

  it('counts every product of a kind when it names only some', async () => {
    const all = await list();
    const some = await app.get(ProductBackgroundsService).transparentCandidates(2);
    expect(all.ready.total).toBeGreaterThan(2);
    expect(some.ready.total).toBe(all.ready.total);
    expect(some.ready.items).toEqual(all.ready.items.slice(0, 2));
    expect(some.inProgress).toBe(3);
  });
});
