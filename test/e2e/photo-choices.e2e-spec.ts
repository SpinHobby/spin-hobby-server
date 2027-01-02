import sharp from 'sharp';
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { oneAtATime } from '../../src/common/photo-queue.js';
import { StorageService } from '../../src/integrations/storage/storage.service.js';
import { QuickAddService } from '../../src/modules/admin/products/quick-add.service.js';
import { SquarePhotosService } from '../../src/modules/admin/products/square-photos.service.js';
import { mockFetch } from '../support/harness.js';
import { startShop } from '../support/shop.js';

const shop = await startShop();
/** Our photo storage (Supabase) stands in, keeping what is uploaded so it can be read back. */
const stored = new Map<string, Buffer>();
const storage = mockFetch({
  'https://proj.supabase.co/storage/v1/object/public/product-images/': (_init, url) => {
    const bytes = stored.get(url.split('/public/product-images/')[1]);
    return bytes
      ? new Response(new Uint8Array(bytes), { headers: { 'content-type': 'image/jpeg' } })
      : new Response('missing', { status: 404 });
  },
  'https://proj.supabase.co/storage/v1/object/product-images': (init, url) => {
    if (init?.method === 'POST')
      stored.set(url.split('/object/product-images/')[1], Buffer.from(init.body as Uint8Array));
    return [];
  },
});
afterAll(() => {
  storage.restore();
  return shop.close();
});
const { http, owner, staff, pglite } = shop;
const asStaff = { Authorization: staff.auth };
const photos = shop.app.get(SquarePhotosService);
const quickAdd = shop.app.get(QuickAddService);
const read = (url: string) => stored.get(url.split('/public/product-images/')[1])!;

/** A photo as taken: a green backdrop with a blue box in it, from x 300 to 500 and y 100 to 500 of 800 x 600. */
const photo = () =>
  sharp({ create: { width: 800, height: 600, channels: 3, background: { r: 30, g: 160, b: 60 } } })
    .composite([
      {
        input: {
          create: { width: 200, height: 400, channels: 3, background: { r: 40, g: 60, b: 200 } },
        },
        left: 300,
        top: 100,
      },
    ])
    .jpeg()
    .toBuffer();
const studio = () =>
  sharp({ create: { width: 500, height: 500, channels: 3, background: '#ffffff' } })
    .jpeg()
    .toBuffer();
const cutout = () =>
  sharp({
    create: { width: 200, height: 400, channels: 4, background: { r: 0, g: 0, b: 0, alpha: 0 } },
  })
    .composite([
      {
        input: {
          create: {
            width: 100,
            height: 300,
            channels: 4,
            background: { r: 40, g: 60, b: 200, alpha: 1 },
          },
        },
        left: 50,
        top: 50,
      },
    ])
    .png()
    .toBuffer();

async function worker() {
  const code = (await http.post('/admin/imports/pairing').set({ Authorization: owner.auth })).body
    .code as string;
  const token = (await http.post('/gleamshelf/pair').send({ code, label: 'Choices PC' })).body
    .token as string;
  return { Authorization: `Bearer ${token}` };
}

const BOX = { x: 0.375, y: 1 / 6, width: 0.25, height: 2 / 3 };
type SentFile = { bytes: Buffer; type?: string };

/** Uploads a photo in the admin, lets the photo computer take it, and returns how it answers. */
async function takeUpload(name: string) {
  const as = await worker();
  await http
    .post('/admin/listing-jobs')
    .set(asStaff)
    .attach('photos', await photo(), { filename: name, contentType: 'image/jpeg' })
    .expect(200);
  let job = (
    await http
      .post('/gleamshelf/listing-jobs/claim')
      .set(as)
      .send({ features: ['photo', 'listing'] })
      .expect(200)
  ).body.job;
  while (job && job.fileName !== name)
    job = (
      await http
        .post('/gleamshelf/listing-jobs/claim')
        .set(as)
        .send({ features: ['photo', 'listing'] })
    ).body.job;
  const draft = {
    sourceKey: `choices-${name}`.replace(/[^a-z0-9-]/gi, '-'),
    title: 'Sheryl Nome Figure (Macross Frontier)',
    description: null,
    category: null,
    series: null,
    flags: [],
    sources: [],
    lookup: null,
    generator: 'gleamshelf 0.2.0',
  };
  return async (productRect: unknown, cropped?: SentFile) => {
    const r = http
      .post(`/gleamshelf/listing-jobs/${job.id}/result`)
      .set(as)
      .field('draft', JSON.stringify(draft))
      .field('details', JSON.stringify({ flags: [], seconds: 9, productRect }))
      .attach('photo', await studio(), { filename: 'p.jpg', contentType: 'image/jpeg' })
      .attach('cutout', await cutout(), { filename: 'c.png', contentType: 'image/png' });
    if (cropped)
      r.attach('cropped', cropped.bytes, {
        filename: 'crop.jpg',
        contentType: cropped.type ?? 'image/jpeg',
      });
    return await r;
  };
}

/** Uploads a photo in the admin, lets the photo computer finish it, and returns the draft. */
async function draftFromUpload(name: string, productRect: unknown = BOX, cropped?: SentFile) {
  const r = await (await takeUpload(name))(productRect, cropped);
  expect(r.status).toBe(200);
  return (await http.get(`/admin/imports/${r.body.draftId}`).set(asStaff).expect(200)).body
    .draft as {
    id: string;
    photos: { key: string; url: string }[];
  };
}

beforeEach(() => vi.restoreAllMocks());

describe('the photos a draft offers', () => {
  it('keeps the photo as taken and adds it cropped to the product (no AI), next to the studio photo and the cut-out', async () => {
    const d = await draftFromUpload('choices-1.jpg');
    expect(d.photos.map((p) => p.key)).toEqual(['studio', 'background', 'cropped', 'original']);
    const crop = await sharp(read(d.photos.find((p) => p.key === 'cropped')!.url)).metadata();
    // the box (200 x 400) with 4% of its size around it
    expect(Math.abs(crop.width - 216)).toBeLessThanOrEqual(1);
    expect(Math.abs(crop.height - 432)).toBeLessThanOrEqual(1);
    const original = await sharp(read(d.photos.find((p) => p.key === 'original')!.url)).metadata();
    expect([original.width, original.height]).toEqual([800, 600]);
  });

  it('offers no crop when the photo computer did not say where the product is', async () => {
    const d = await draftFromUpload('choices-2.jpg', null);
    expect(d.photos.map((p) => p.key)).toEqual(['studio', 'background', 'original']);
  });
});

describe('the photo cropped by the photo computer', () => {
  const crop = (width = 216, height = 432) =>
    sharp({ create: { width, height, channels: 3, background: { r: 40, g: 60, b: 200 } } }).jpeg();
  const urlOf = (d: { photos: { key: string; url: string }[] }, key: string) =>
    d.photos.find((p) => p.key === key)!.url;

  it('is kept byte for byte, and the server neither reads the photo as taken nor makes a crop', async () => {
    const bytes = await crop().toBuffer();
    const reads = storage.calls.length;
    const d = await draftFromUpload('sent-crop-1.jpg', BOX, { bytes });
    expect(d.photos.map((p) => p.key)).toEqual(['studio', 'background', 'cropped', 'original']);
    expect(urlOf(d, 'cropped')).toContain('/imports/');
    expect(read(urlOf(d, 'cropped')).equals(bytes)).toBe(true);
    const readBack = storage.calls.slice(reads).filter((c) => c.url.includes('/object/public/'));
    expect(readBack).toEqual([]);
  });

  it('is kept when the photo computer did not say where the product is', async () => {
    const bytes = await crop().toBuffer();
    const d = await draftFromUpload('sent-crop-2.jpg', null, { bytes });
    expect(read(urlOf(d, 'cropped')).equals(bytes)).toBe(true);
  });

  it('never carries the place a photo was taken, and is turned upright', async () => {
    const bytes = await crop(432, 216)
      .withExif({ IFD3: { GPSLatitudeRef: 'N', GPSLatitude: '51/1 2/1 0/1' } })
      .withMetadata({ orientation: 6 })
      .toBuffer();
    expect((await sharp(bytes).metadata()).exif).toBeDefined();
    const d = await draftFromUpload('sent-crop-3.jpg', BOX, { bytes });
    const kept = await sharp(read(urlOf(d, 'cropped'))).metadata();
    expect([kept.format, kept.width, kept.height]).toEqual(['jpeg', 216, 432]);
    expect([kept.exif, kept.xmp, kept.iptc, kept.orientation]).toEqual(Array(4).fill(undefined));
  });

  it('is refused when it is not a usable JPEG, storing nothing and keeping the job', async () => {
    const send = await takeUpload('sent-crop-4.jpg');
    const jpeg = await crop().toBuffer();
    const before = stored.size;
    const refused: [SentFile, number, RegExp][] = [
      [{ bytes: jpeg, type: 'image/heic' }, 400, /must be a JPEG/],
      [{ bytes: await crop().png().toBuffer() }, 400, /must be a JPEG/],
      [{ bytes: Buffer.from('not a photo') }, 400, /must be a JPEG/],
      [{ bytes: Buffer.alloc(0) }, 400, /must be a JPEG/],
      [{ bytes: await crop(300, 15).toBuffer() }, 400, /at least 16 pixels/],
      [{ bytes: Buffer.alloc(6 * 1024 * 1024 + 1, jpeg) }, 413, /large/i],
    ];
    for (const [file, status, error] of refused) {
      const r = await send(BOX, file);
      expect([r.status, r.body.error]).toEqual([status, expect.stringMatching(error)]);
    }
    expect(stored.size).toBe(before);
    expect((await send(BOX, { bytes: jpeg })).status).toBe(200);
  });

  it('is taken with a listing only: the other routes refuse it as before', async () => {
    const r = await http
      .post('/gleamshelf/imports')
      .set(await worker())
      .field('draft', '{}')
      .attach('photo', await studio(), { filename: 'p.jpg', contentType: 'image/jpeg' })
      .attach('cropped', await studio(), { filename: 'c.jpg', contentType: 'image/jpeg' });
    expect(r.status).toBe(400);
    expect(r.body.error).toBe('Unexpected file field - cropped');
  });
});

describe("the maker's other photos", () => {
  it("offers each as its own choice, only from makers' sites", async () => {
    const as = await worker();
    const draft = {
      sourceKey: 'choices-official-more',
      title: 'Rem Figure',
      description: null,
      category: null,
      series: null,
      flags: [],
      sources: [],
      lookup: null,
      generator: 'gleamshelf 0.2.0',
      official: {
        imageUrl: 'https://assets.1kuji.com/up/rem_01.jpg',
        pageUrl: 'https://1kuji.com/products/re-zero14',
        more: [
          'https://assets.1kuji.com/up/rem_02.jpg',
          'https://evil.example/x.jpg',
          'https://assets.1kuji.com/up/rem_03.jpg',
        ],
      },
    };
    const r = await http
      .post('/gleamshelf/imports')
      .set(as)
      .field('draft', JSON.stringify(draft))
      .attach('photo', await studio(), { filename: 'p.jpg', contentType: 'image/jpeg' })
      .expect(200);
    const d = (await http.get(`/admin/imports/${r.body.id}`).set(asStaff).expect(200)).body.draft;
    expect(d.photos.map((p: { key: string; url: string }) => [p.key, p.url])).toEqual([
      ['studio', expect.any(String)],
      ['official', 'https://assets.1kuji.com/up/rem_01.jpg'],
      ['official2', 'https://assets.1kuji.com/up/rem_02.jpg'],
      ['official3', 'https://assets.1kuji.com/up/rem_03.jpg'],
    ]);
  });
});

describe("downloading the maker's photo", () => {
  it('names the maker’s page it is from, as some makers’ sites ask, for the editor and when it is added', async () => {
    const bytes = await studio();
    const asked: { url: string; referer: string | null }[] = [];
    const storageFetch = globalThis.fetch;
    const maker = vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const url = String(input);
      if (!url.includes('furyuprize.com') && !url.includes('one-piece.com'))
        return storageFetch(input, init);
      expect(init?.redirect).toBe('error');
      asked.push({ url, referer: new Headers(init?.headers).get('referer') });
      return new Response(new Uint8Array(bytes), { headers: { 'content-type': 'image/jpeg' } });
    });
    const add = vi
      .spyOn(quickAdd, 'add')
      .mockResolvedValue({ id: 'SQ_MAKER', name: 'x', photos: 1 });
    vi.spyOn(photos, 'list').mockResolvedValue({ shown: [], hidden: [] });
    try {
      const as = await worker();
      const imageUrl = 'https://img.one-piece.com/a.jpg';
      const r = await http
        .post('/gleamshelf/imports')
        .set(as)
        .field(
          'draft',
          JSON.stringify({
            sourceKey: 'choices-official-page',
            title: 'Rem Figure',
            official: {
              imageUrl,
              pageUrl: 'https://furyuprize.com/item/レム',
              more: ['https://furyuprize.com/b.jpg'],
            },
          }),
        )
        .attach('photo', bytes, { filename: 'p.jpg', contentType: 'image/jpeg' })
        .expect(200);
      await http.get(`/admin/imports/${r.body.id}/photos/official2/file`).set(asStaff).expect(200);
      await http
        .post(`/admin/imports/${r.body.id}/add`)
        .set(asStaff)
        .send({
          name: 'Rem',
          priceCents: 1000,
          stockCount: 1,
          hidden: true,
          photos: [{ key: 'official', square: true }],
        })
        .expect(200);
      const referer = 'https://furyuprize.com/item/%E3%83%AC%E3%83%A0';
      expect(asked).toEqual([
        { url: 'https://furyuprize.com/b.jpg', referer },
        { url: imageUrl, referer },
      ]);
      expect(add).toHaveBeenCalledTimes(1);
    } finally {
      maker.mockRestore();
      vi.restoreAllMocks();
    }
  });
});

describe('choosing which photos go where', () => {
  it('sends the ones for Square in order, keeps eBay copies of the ones for eBay, and keeps the cut-out behind its Square photo', async () => {
    const d = await draftFromUpload('choices-3.jpg');
    let sent: string[] = [];
    vi.spyOn(quickAdd, 'add').mockImplementation(async (_a, dto) => {
      sent = dto.imageUrls;
      return { id: 'SQ_CHOICE', name: dto.name, photos: dto.imageUrls.length };
    });
    vi.spyOn(photos, 'list').mockResolvedValue({
      shown: [
        { id: 'IMG_CROP', url: 'https://sq.example/1.jpg' },
        { id: 'IMG_STUDIO', url: 'https://sq.example/2.jpg' },
      ],
      hidden: [],
    });
    await http
      .post(`/admin/imports/${d.id}/add`)
      .set(asStaff)
      .send({
        name: 'Sheryl Nome Figure',
        priceCents: 4000,
        stockCount: 1,
        hidden: true,
        photos: [
          { key: 'cropped', square: true, ebay: true },
          { key: 'studio', square: true },
          { key: 'original', ebay: true },
        ],
      })
      .expect(200);
    const url = (k: string) => d.photos.find((p) => p.key === k)!.url;
    expect(sent).toEqual([url('cropped'), url('studio')]);
    const ebay = (
      await pglite.query<{ image_url: string; position: number }>(
        "select image_url, position from public.channel_photos where square_item_id = 'SQ_CHOICE' and channel = 'ebay' order by position",
      )
    ).rows;
    expect(ebay).toHaveLength(2);
    expect(ebay.every((r) => r.image_url.includes('/channels/'))).toBe(true);
    // the eBay copy of the photo as taken is the whole photo
    expect((await sharp(read(ebay[1].image_url)).metadata()).width).toBe(800);
    const kept = (
      await pglite.query<{ image_id: string; background_id: string | null }>(
        "select image_id, background_id from public.product_cutouts where square_item_id = 'SQ_CHOICE'",
      )
    ).rows;
    expect(kept).toEqual([{ image_id: 'IMG_STUDIO', background_id: null }]);
  });

  it('makes the eBay copy only when no other photo is being worked on', async () => {
    const d = await draftFromUpload('choices-queue.jpg');
    // a photo that is not finished yet (a PNG): a finished JPEG goes to eBay as it is, and has nothing to wait for
    const { url } = d.photos.find((p) => p.key === 'studio')!;
    stored.set(url.split('/public/product-images/')[1], await sharp(read(url)).png().toBuffer());
    vi.spyOn(quickAdd, 'add').mockImplementation(async (_a, dto) => ({
      id: 'SQ_QUEUE',
      name: dto.name,
      photos: dto.imageUrls.length,
    }));
    vi.spyOn(photos, 'list').mockResolvedValue({ shown: [], hidden: [] });
    const copies = () => [...stored.keys()].filter((k) => k.startsWith('channels/')).length;
    const before = copies();
    let finish = () => {};
    const working = oneAtATime(() => new Promise<void>((done) => (finish = done)));
    let added: Promise<unknown>;
    try {
      added = http
        .post(`/admin/imports/${d.id}/add`)
        .set(asStaff)
        .send({
          name: 'Queued',
          priceCents: 4000,
          stockCount: 1,
          hidden: true,
          photos: [{ key: 'studio', square: true, ebay: true }],
        })
        .expect(200)
        .then((r) => r);
      await new Promise((r) => setTimeout(r, 3000));
      expect(copies()).toBe(before);
    } finally {
      finish();
    }
    await Promise.all([working, added]);
    expect(copies()).toBe(before + 1);
  });

  it('gives eBay a finished photo as it is, byte for byte', async () => {
    const d = await draftFromUpload('choices-finished.jpg');
    vi.spyOn(quickAdd, 'add').mockImplementation(async (_a, dto) => ({
      id: 'SQ_FINISHED',
      name: dto.name,
      photos: dto.imageUrls.length,
    }));
    vi.spyOn(photos, 'list').mockResolvedValue({ shown: [], hidden: [] });
    const finished = read(d.photos.find((p) => p.key === 'studio')!.url);
    await http
      .post(`/admin/imports/${d.id}/add`)
      .set(asStaff)
      .send({
        name: 'Finished',
        priceCents: 4000,
        stockCount: 1,
        hidden: true,
        photos: [{ key: 'studio', square: true, ebay: true }],
      })
      .expect(200);
    const [copy] = (
      await pglite.query<{ image_url: string }>(
        "select image_url from public.channel_photos where square_item_id = 'SQ_FINISHED'",
      )
    ).rows;
    expect(read(copy.image_url).equals(finished)).toBe(true);
  });

  it('refuses a photo the draft does not have, and a choice of nothing', async () => {
    const d = await draftFromUpload('choices-4.jpg', null);
    const body = { name: 'X', priceCents: 1000, stockCount: 1, hidden: true };
    expect(
      (
        await http
          .post(`/admin/imports/${d.id}/add`)
          .set(asStaff)
          .send({ ...body, photos: [{ key: 'cropped', square: true }] })
          .expect(409)
      ).body.error,
    ).toMatch(/no "cropped" photo/);
    await http
      .post(`/admin/imports/${d.id}/add`)
      .set(asStaff)
      .send({ ...body, photos: [{ key: 'studio' }] })
      .expect(400);
    await http
      .post(`/admin/imports/${d.id}/add`)
      .set(asStaff)
      .send({ ...body, photos: [{ key: 'nonsense', square: true }] })
      .expect(400);
  });
});

describe('a draft made again after one of its photos was edited', () => {
  type Draft = {
    id: string;
    status: string;
    title: string;
    photos: { key: string; url: string; edited: boolean }[];
  };
  const now = async (id: string) =>
    (await http.get(`/admin/imports/${id}`).set(asStaff).expect(200)).body.draft as Draft;
  const photoOf = async (id: string, key: string) =>
    (await now(id)).photos.find((p) => p.key === key);
  /** Edits one photo, and gives the address of the edit. */
  const edit = async (id: string, key: string) => {
    await http
      .put(`/admin/imports/${id}/photos/${key}`)
      .set(asStaff)
      .send({ contentType: 'image/jpeg', data: (await studio()).toString('base64') })
      .expect(200);
    const edited = (await photoOf(id, key))!;
    expect(edited.edited).toBe(true);
    return edited.url;
  };
  /** The draft as the app sends it by itself, with a clean photo. */
  const send = async (as: Record<string, string>, sourceKey: string, title = 'Rem Figure') =>
    (
      await http
        .post('/gleamshelf/imports')
        .set(as)
        .field('draft', JSON.stringify({ sourceKey, title }))
        .attach('photo', await studio(), { filename: 'p.jpg', contentType: 'image/jpeg' })
        .attach('clean', await studio(), { filename: 'c.jpg', contentType: 'image/jpeg' })
        .expect(200)
    ).body as { id: string; status: string; created: boolean };
  const wasDeleted = (url: string) =>
    storage.calls.some((c) =>
      JSON.stringify(c.body?.prefixes ?? []).includes(url.split('/product-images/')[1]),
    );

  it('shows and sends the new photos, and removes the edits of the old ones', async () => {
    const as = await worker();
    const { id } = await send(as, 'choices-remade-1');
    const before = (await photoOf(id, 'clean'))!.url;
    const edits = [await edit(id, 'clean'), await edit(id, 'studio')];
    await send(as, 'choices-remade-1');
    const clean = (await photoOf(id, 'clean'))!;
    expect(clean.edited).toBe(false);
    expect([before, ...edits]).not.toContain(clean.url);
    expect((await photoOf(id, 'studio'))!.edited).toBe(false);
    expect(edits.map(wasDeleted)).toEqual([true, true]);

    const add = vi
      .spyOn(quickAdd, 'add')
      .mockResolvedValue({ id: 'SQ_REMADE', name: 'x', photos: 1 });
    await http
      .post(`/admin/imports/${id}/add`)
      .set(asStaff)
      .send({
        name: 'Remade',
        priceCents: 1000,
        stockCount: 1,
        hidden: true,
        photos: [{ key: 'clean', square: true }],
      })
      .expect(200);
    expect(add.mock.calls[0][1].imageUrls).toEqual([clean.url]);
    add.mockRestore();
  });

  it('keeps the edit of the photo as taken while that photo is the same one', async () => {
    const d = await draftFromUpload('choices-remade-original.jpg');
    const kept = await edit(d.id, 'original');
    const gone = await edit(d.id, 'cropped');
    await http
      .post(`/admin/listing-jobs/drafts/${d.id}`)
      .set(asStaff)
      .send({ fullDraft: true })
      .expect(200);
    const as = await worker();
    const { job } = (
      await http
        .post('/gleamshelf/listing-jobs/claim')
        .set(as)
        .send({ features: ['photo', 'listing'] })
        .expect(200)
    ).body;
    const sourceKey = 'choices-choices-remade-original-jpg';
    await http
      .post(`/gleamshelf/listing-jobs/${job.id}/result`)
      .set(as)
      .field('draft', JSON.stringify({ sourceKey, title: 'Remade' }))
      .field('details', JSON.stringify({ flags: [], seconds: 9, productRect: BOX }))
      .attach('photo', await studio(), { filename: 'p.jpg', contentType: 'image/jpeg' })
      .expect(200);
    expect((await now(d.id)).title).toBe('Remade');
    expect(await photoOf(d.id, 'original')).toMatchObject({ url: kept, edited: true });
    expect((await photoOf(d.id, 'cropped'))!.edited).toBe(false);
    expect([kept, gone].map(wasDeleted)).toEqual([false, true]);
    // sent again without the photo as taken: its edit goes with it
    await send(as, sourceKey);
    expect(await photoOf(d.id, 'original')).toBeUndefined();
    expect(wasDeleted(kept)).toBe(true);
  });

  it('is left alone when a person handles it at that moment, and the new files are removed', async () => {
    const as = await worker();
    const { id } = await send(as, 'choices-remade-2', 'Handled');
    const files = shop.app.get(StorageService);
    const upload = files.uploadImage.bind(files);
    const uploaded: string[] = [];
    const spy = vi.spyOn(files, 'uploadImage').mockImplementation(async (...args) => {
      await pglite.query("update public.product_imports set status = 'rejected' where id = $1", [
        id,
      ]);
      const up = await upload(...args);
      uploaded.push(up.url);
      return up;
    });
    try {
      expect(await send(as, 'choices-remade-2', 'Too late')).toMatchObject({
        id,
        created: false,
        status: 'rejected',
      });
    } finally {
      spy.mockRestore();
    }
    expect(await now(id)).toMatchObject({ title: 'Handled', status: 'rejected' });
    expect(uploaded).toHaveLength(2);
    expect(uploaded.every(wasDeleted)).toBe(true);
  });
});

describe('editing a draft photo before it is used', () => {
  it('keeps the edit (the photo as offered stays, so it can be undone), and sends the edit to Square', async () => {
    const d = await draftFromUpload('choices-edit.jpg');
    // the editor reads the photo through the server
    const file = await http
      .get(`/admin/imports/${d.id}/photos/cropped/file`)
      .set(asStaff)
      .buffer(true)
      .parse((res, cb) => {
        const chunks: Buffer[] = [];
        res.on('data', (c: Buffer) => chunks.push(c));
        res.on('end', () => cb(null, Buffer.concat(chunks)));
      })
      .expect(200);
    expect((await sharp(file.body as Buffer).metadata()).width).toBeGreaterThan(200);
    await http.get(`/admin/imports/${d.id}/photos/background/file`).set(asStaff).expect(404);

    const edit = await sharp({
      create: { width: 300, height: 300, channels: 3, background: { r: 250, g: 10, b: 10 } },
    })
      .webp()
      .toBuffer();
    const edited = (
      await http
        .put(`/admin/imports/${d.id}/photos/cropped`)
        .set(asStaff)
        .send({ contentType: 'image/webp', data: edit.toString('base64') })
        .expect(200)
    ).body.draft;
    const cropped = edited.photos.find((p: { key: string }) => p.key === 'cropped');
    expect(cropped.edited).toBe(true);
    expect(cropped.url).not.toBe(d.photos.find((p) => p.key === 'cropped')!.url);

    // undo, then edit again
    const undone = (
      await http.delete(`/admin/imports/${d.id}/photos/cropped/edit`).set(asStaff).expect(200)
    ).body.draft;
    expect(undone.photos.find((p: { key: string }) => p.key === 'cropped')).toMatchObject({
      edited: false,
      url: d.photos.find((p) => p.key === 'cropped')!.url,
    });
    const again = (
      await http
        .put(`/admin/imports/${d.id}/photos/cropped`)
        .set(asStaff)
        .send({ contentType: 'image/webp', data: edit.toString('base64') })
        .expect(200)
    ).body.draft;
    const editedUrl = again.photos.find((p: { key: string }) => p.key === 'cropped').url as string;

    let sentUrls: string[] = [];
    vi.spyOn(quickAdd, 'add').mockImplementation(async (_a, dto) => {
      sentUrls = dto.imageUrls;
      return { id: 'SQ_EDITED', name: dto.name, photos: 1 };
    });
    vi.spyOn(photos, 'list').mockResolvedValue({
      shown: [{ id: 'IMG_E', url: 'https://sq.example/e.jpg' }],
      hidden: [],
    });
    await http
      .post(`/admin/imports/${d.id}/add`)
      .set(asStaff)
      .send({
        name: 'Edited',
        priceCents: 1000,
        stockCount: 1,
        hidden: true,
        photos: [{ key: 'cropped', square: true }],
      })
      .expect(200);
    expect(sentUrls).toEqual([editedUrl]);
  });
});

describe("a product's eBay photos (eBay not connected yet)", () => {
  it("keeps the photos picked for eBay, in order, only from the product's own photos", async () => {
    await pglite.query(
      "insert into public.catalog_products (square_item_id, name, source) values ('SQ_EBAY', 'Rem Figure', 'square') on conflict do nothing",
    );
    vi.spyOn(photos, 'list').mockResolvedValue({
      shown: [
        { id: 'A', url: 'https://sq.example/a.jpg' },
        { id: 'B', url: 'https://sq.example/b.jpg' },
      ],
      hidden: [],
    });
    expect(
      (await http.get('/admin/products/SQ_EBAY/photos').set(asStaff).expect(200)).body.ebay,
    ).toEqual([]);
    const r = await http
      .put('/admin/products/SQ_EBAY/channel-photos/ebay')
      .set(asStaff)
      .send({ urls: ['https://sq.example/b.jpg', 'https://sq.example/a.jpg'] })
      .expect(200);
    expect(r.body.ebay).toEqual(['https://sq.example/b.jpg', 'https://sq.example/a.jpg']);
    expect((await http.get('/admin/products/SQ_EBAY/photos').set(asStaff)).body.ebay).toEqual([
      'https://sq.example/b.jpg',
      'https://sq.example/a.jpg',
    ]);
    await http
      .put('/admin/products/SQ_EBAY/channel-photos/ebay')
      .set(asStaff)
      .send({ urls: ['https://elsewhere.example/x.jpg'] })
      .expect(400);
  });
});
