import sharp from 'sharp';
import { afterAll, afterEach, describe, expect, it, vi } from 'vitest';
import { SquareCatalogClient } from '../../src/integrations/square/square-catalog.client.js';
import { PHOTO_SIZE } from '../../src/modules/admin/products/compose-photo.js';
import { PhotoBackgroundsService } from '../../src/modules/admin/products/photo-backgrounds.service.js';
import { QuickAddService } from '../../src/modules/admin/products/quick-add.service.js';
import { SquarePhotosService } from '../../src/modules/admin/products/square-photos.service.js';
import { SquareSyncService } from '../../src/modules/square-sync/square-sync.service.js';
import { mockFetch, seedProduct } from '../support/harness.js';
import { startShop } from '../support/shop.js';

/** The finished transparent photo the photo computer can send beside its cut-out (docs/GLEAMSHELF.md): used as it is, made here without it. */

const shop = await startShop();
/** Our photo storage stands in, keeping what is uploaded until it is deleted. */
const stored = new Map<string, Buffer>();
const pathOf = (url: string) => url.split('/product-images/')[1];
const storage = mockFetch({
  'https://proj.supabase.co/storage/v1/object/public/product-images/': (_init, url) =>
    new Response(new Uint8Array(stored.get(pathOf(url))!)),
  'https://proj.supabase.co/storage/v1/object/product-images': (init, url) => {
    if (init?.method === 'DELETE')
      for (const p of (JSON.parse(init.body as string) as { prefixes: string[] }).prefixes)
        stored.delete(p);
    else stored.set(pathOf(url), Buffer.from(init?.body as Uint8Array));
    return [];
  },
});
const { http, owner, staff, pglite } = shop;
const asStaff = { Authorization: staff.auth };
const made = vi.spyOn(shop.app.get(PhotoBackgroundsService), 'transparent');

/** Square stands in: what it is sent for a new product's photos, and the product read back from it. */
const square = shop.app.get(SquareCatalogClient);
const sent: Buffer[] = [];
let items = 0;
vi.spyOn(square, 'createLocationItem').mockImplementation(async () => {
  const id = `SQ_T${++items}`;
  return { id, item_data: { variations: [{ id: `${id}_V` }] } } as never;
});
vi.spyOn(square, 'setInitialInventoryCount').mockImplementation(async (_id, n) => n);
vi.spyOn(square, 'deleteItem').mockResolvedValue(undefined);
const images = (
  square as unknown as {
    client: { catalog: { images: { create: (r: { imageFile: Blob }) => Promise<unknown> } } };
  }
).client.catalog.images;
const upload = vi.spyOn(images, 'create').mockImplementation(async ({ imageFile }) => {
  sent.push(Buffer.from(await imageFile.arrayBuffer()));
  return {};
});
vi.spyOn(shop.app.get(SquareSyncService), 'syncItems').mockImplementation(async ([id]) => {
  await seedProduct(pglite, {
    id,
    name: 'Blue Box',
    category: 'Other',
    priceCents: 4000,
    image: `https://sq.example/${id}.png`,
  });
  return { products: 1, variations: 1 };
});
const photos = shop.app.get(SquarePhotosService);
vi.spyOn(photos, 'list').mockResolvedValue({
  shown: [{ id: 'IMG_1', url: 'https://sq.example/1.jpg' }],
  hidden: [],
});
const replaced = vi
  .spyOn(photos, 'add')
  .mockResolvedValue({ created: 'NEW', saved: { width: 1, height: 1 }, shown: [], hidden: [] });

afterEach(() => {
  made.mockClear();
  replaced.mockClear();
  sent.length = 0;
});
afterAll(() => {
  storage.restore();
  return shop.close();
});

const clear = { r: 0, g: 0, b: 0, alpha: 0 };
const box = (width: number, height: number) =>
  ({ create: { width, height, channels: 4, background: '#283cc8' } }) as const;
const square4 = (width: number, height = width) =>
  sharp({ create: { width, height, channels: 4, background: clear } }).composite([
    { input: box(Math.ceil(width / 4), Math.ceil(height / 2)) },
  ]);
const studio = await sharp({
  create: { width: 200, height: 200, channels: 3, background: '#ffffff' },
})
  .jpeg()
  .toBuffer();
const cutout = await square4(200).png().toBuffer();
/** What the photo computer sends. Not quite the picture the server makes, so the two can be told apart. */
const finished = await square4(PHOTO_SIZE).png().toBuffer();

const token = await (async () => {
  const code = (await http.post('/admin/imports/pairing').set({ Authorization: owner.auth })).body
    .code as string;
  const paired = await http.post('/gleamshelf/pair').send({ code, label: 'Photo PC' });
  return paired.body.token as string;
})();
const asWorker = { Authorization: `Bearer ${token}` };

type File = { bytes: Buffer; type?: string };
type Sent = { transparent?: File | null; cutout?: boolean };
const attach = (r: ReturnType<typeof http.post>, { transparent, cutout: withCutout }: Sent) => {
  r.attach('photo', studio, { filename: 'p.jpg', contentType: 'image/jpeg' });
  if (withCutout !== false)
    r.attach('cutout', cutout, { filename: 'c.png', contentType: 'image/png' });
  if (transparent)
    r.attach('transparent', transparent.bytes, {
      filename: 't.png',
      contentType: transparent.type ?? 'image/png',
    });
  return r;
};
const WITH = { transparent: { bytes: finished } };

const listingDraft = (sourceKey: string) =>
  JSON.stringify({
    sourceKey,
    title: 'Blue Box',
    description: null,
    category: null,
    series: null,
    flags: [],
    sources: [],
    lookup: null,
    generator: 'gleamshelf 0.2.0',
  });
/** An uploaded photo the photo computer holds: returns how it sends its result. */
async function listingJob(sourceKey: string) {
  await http
    .post('/admin/listing-jobs')
    .set(asStaff)
    .attach('photos', studio, { filename: 'up.jpg', contentType: 'image/jpeg' })
    .expect(200);
  const { job } = (
    await http
      .post('/gleamshelf/listing-jobs/claim')
      .set(asWorker)
      .send({ features: ['photo', 'listing'] })
  ).body;
  return async (files: Sent) =>
    attach(
      http
        .post(`/gleamshelf/listing-jobs/${job.id}/result`)
        .set(asWorker)
        .field('draft', listingDraft(sourceKey))
        .field('details', JSON.stringify({ flags: [], seconds: 9 })),
      files,
    );
}
/** A photo of a product that the photo computer holds. */
async function photoJob() {
  await pglite.exec(
    "update public.photo_jobs set status = 'cancelled' where status in ('queued', 'running', 'done', 'failed')",
  );
  await http
    .post('/admin/photo-batches')
    .set(asStaff)
    .send({ productIds: ['PRZ1'] });
  const { job } = (
    await http
      .post('/gleamshelf/jobs/claim')
      .set(asWorker)
      .send({ features: ['photo'] })
  ).body;
  return {
    id: job.id as string,
    send: async (files: Sent) =>
      attach(
        http
          .post(`/gleamshelf/jobs/${job.id}/result`)
          .set(asWorker)
          .field('details', JSON.stringify({ flags: [], seconds: 9 })),
        files,
      ),
  };
}
const keptUrl = async (table: 'product_imports' | 'photo_jobs', id: string) =>
  (
    await pglite.query<{ transparent_url: string | null }>(
      `select transparent_url from public.${table} where id = $1`,
      [id],
    )
  ).rows[0].transparent_url;
const draftOf = async (sourceKey: string, files: Sent) => {
  const r = await (await listingJob(sourceKey))(files);
  expect(r.body.error).toBeUndefined();
  return r.body.draftId as string;
};
const ADD = { name: 'Blue Box', priceCents: 4000, stockCount: 1, hidden: true };
const add = (id: string, chosen: object[] = [{ key: 'background', square: true }]) =>
  http
    .post(`/admin/imports/${id}/add`)
    .set(asStaff)
    .send({ ...ADD, photos: chosen });
const TIMEOUT = 60_000;

describe('the finished transparent photo of a draft', () => {
  it(
    'goes to Square byte for byte when the draft is added, and the server makes none',
    async () => {
      const id = await draftOf('transparent-1', WITH);
      const url = (await keptUrl('product_imports', id))!;
      expect(stored.get(pathOf(url))!.equals(finished)).toBe(true);
      const r = await add(id);
      expect(r.body.error).toBeUndefined();
      expect(sent).toHaveLength(1);
      expect(sent[0].equals(finished)).toBe(true);
      expect(made).not.toHaveBeenCalled();
      // the file is gone, and the cut-out stays with the product as before
      expect(await keptUrl('product_imports', id)).toBeNull();
      expect(stored.has(pathOf(url))).toBe(false);
      const [kept] = (
        await pglite.query<{ cutout_url: string; transparent: boolean }>(
          'select cutout_url, transparent from public.product_cutouts where square_item_id = $1',
          [r.body.product?.id ?? `SQ_T${items}`],
        )
      ).rows;
      expect(kept.transparent).toBe(true);
      expect(stored.get(pathOf(kept.cutout_url))!.equals(cutout)).toBe(true);
    },
    TIMEOUT,
  );

  it(
    'is made by the server from the cut-out when none was sent, as before',
    async () => {
      const id = await draftOf('transparent-2', {});
      expect(await keptUrl('product_imports', id)).toBeNull();
      expect((await add(id)).body.error).toBeUndefined();
      expect(made).toHaveBeenCalledOnce();
      const { width, height, hasAlpha } = await sharp(sent[0]).metadata();
      expect([width, height, hasAlpha]).toEqual([PHOTO_SIZE, PHOTO_SIZE, true]);
      expect(sent[0].equals(finished)).toBe(false);
    },
    TIMEOUT,
  );

  it(
    'stays when Square refuses it, so the draft can be added again',
    async () => {
      const id = await draftOf('transparent-3', WITH);
      upload.mockRejectedValueOnce(new Error('busy'));
      await add(id).expect(502);
      const url = (await keptUrl('product_imports', id))!;
      expect(stored.has(pathOf(url))).toBe(true);
      expect((await add(id)).body.error).toBeUndefined();
      expect(sent.at(-1)!.equals(finished)).toBe(true);
    },
    TIMEOUT,
  );

  it(
    'is deleted when another photo is used, the draft is rejected or restocked, or the photo is sent again',
    async () => {
      const studioOnly = await draftOf('transparent-4', WITH);
      let url = (await keptUrl('product_imports', studioOnly))!;
      expect((await add(studioOnly, [{ key: 'studio', square: true }])).body.error).toBeUndefined();
      expect(stored.has(pathOf(url))).toBe(false);

      const again = await draftOf('transparent-5', WITH);
      url = (await keptUrl('product_imports', again))!;
      // made again by an older photo computer: the old picture must not stay with the new cut-out
      expect(await draftOf('transparent-5', {})).toBe(again);
      expect(await keptUrl('product_imports', again)).toBeNull();
      expect(stored.has(pathOf(url))).toBe(false);

      expect(await draftOf('transparent-5', WITH)).toBe(again);
      url = (await keptUrl('product_imports', again))!;
      await http.post(`/admin/imports/${again}/reject`).set(asStaff).send({}).expect(200);
      expect(await keptUrl('product_imports', again)).toBeNull();
      expect(stored.has(pathOf(url))).toBe(false);

      const more = await draftOf('transparent-6', WITH);
      url = (await keptUrl('product_imports', more))!;
      vi.spyOn(shop.app.get(QuickAddService), 'addStock').mockResolvedValue(13);
      await http
        .post(`/admin/imports/${more}/restock`)
        .set(asStaff)
        .send({ productId: 'PRZ1', quantity: 1 })
        .expect(200);
      expect(await keptUrl('product_imports', more)).toBeNull();
      expect(stored.has(pathOf(url))).toBe(false);
    },
    TIMEOUT,
  );
});

describe('the finished transparent photo of a photo job', () => {
  const apply = (id: string, body: object = {}) =>
    http.post(`/admin/photo-batches/photos/${id}/apply`).set(asStaff).send(body).expect(200);

  it('takes the place of the old photo as it is, and is deleted once used', async () => {
    const job = await photoJob();
    expect((await job.send(WITH)).body).toEqual({ success: true });
    const url = (await keptUrl('photo_jobs', job.id))!;
    await apply(job.id);
    expect(replaced.mock.calls[0][2].equals(finished)).toBe(true);
    expect(made).not.toHaveBeenCalled();
    expect(await keptUrl('photo_jobs', job.id)).toBeNull();
    expect(stored.has(pathOf(url))).toBe(false);
  });

  it('is made by the server when none was sent', async () => {
    const job = await photoJob();
    await job.send({});
    await apply(job.id);
    expect(made).toHaveBeenCalledOnce();
    expect((await sharp(replaced.mock.calls[0][2]).metadata()).width).toBe(PHOTO_SIZE);
  });

  it('is not used for a white photo, nor kept after a rejection', async () => {
    const white = await photoJob();
    await white.send(WITH);
    let url = (await keptUrl('photo_jobs', white.id))!;
    await apply(white.id, { backgroundId: null });
    expect(replaced.mock.calls[0][2].equals(studio)).toBe(true);
    expect(stored.has(pathOf(url))).toBe(false);

    const rejected = await photoJob();
    await rejected.send(WITH);
    url = (await keptUrl('photo_jobs', rejected.id))!;
    await http.post(`/admin/photo-batches/photos/${rejected.id}/reject`).set(asStaff).expect(200);
    expect(await keptUrl('photo_jobs', rejected.id)).toBeNull();
    expect(stored.has(pathOf(url))).toBe(false);
  });
});

describe('a transparent photo that is not right', () => {
  it(
    'is refused by name, with nothing stored and the job still held',
    async () => {
      const text = await square4(PHOTO_SIZE)
        .withExif({ IFD0: { Make: 'x' } })
        .png()
        .toBuffer();
      const bad: [Sent, RegExp][] = [
        [{ ...WITH, cutout: false }, /must come with its cut-out/],
        [{ transparent: { bytes: finished, type: 'image/webp' } }, /must be a PNG image/],
        [{ transparent: { bytes: studio } }, /must be a PNG image/],
        [{ transparent: { bytes: Buffer.from('not a picture') } }, /must be a PNG image/],
        [{ transparent: { bytes: await square4(2048).png().toBuffer() } }, /must be 3072 by 3072/],
        [
          { transparent: { bytes: await square4(3072, 3000).png().toBuffer() } },
          /must be 3072 by 3072/,
        ],
        [
          { transparent: { bytes: await square4(PHOTO_SIZE).removeAlpha().png().toBuffer() } },
          /no transparent background/,
        ],
        [{ transparent: { bytes: text } }, /the picture only/],
        // half a file
        [{ transparent: { bytes: finished.subarray(0, finished.length / 2) } }, /whole/],
        [{ transparent: { bytes: Buffer.alloc(5.5 * 1024 * 1024) } }, /must be under 5 MB/],
      ];
      const routes = [await listingJob('transparent-bad'), (await photoJob()).send];
      for (const send of routes) {
        const before = stored.size;
        for (const [files, why] of bad) {
          const r = await send(files);
          expect(r.status, String(why)).toBe(400);
          expect(r.body.error).toMatch(/^The transparent photo /);
          expect(r.body.error).toMatch(why);
        }
        expect(stored.size).toBe(before);
        // the job is still held: the same result without the file is taken
        expect((await send({})).status).toBe(200);
      }
    },
    TIMEOUT,
  );

  it('is not taken with a draft sent without a job', async () => {
    const r = await attach(
      http
        .post('/gleamshelf/imports')
        .set(asWorker)
        .field('draft', listingDraft('transparent-push')),
      WITH,
    );
    expect(r.status).toBe(400);
    expect(r.body.error).toBe('Unexpected file field - transparent');
  });
});
