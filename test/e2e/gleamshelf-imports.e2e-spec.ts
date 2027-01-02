import { afterAll, describe, expect, it, vi } from 'vitest';
import { Db } from '../../src/database/db.service.js';
import { SquareCatalogClient } from '../../src/integrations/square/square-catalog.client.js';
import { QuickAddService } from '../../src/modules/admin/products/quick-add.service.js';
import { SquareSyncService } from '../../src/modules/square-sync/square-sync.service.js';
import { mockFetch, seedProduct } from '../support/harness.js';
import { startShop } from '../support/shop.js';

const shop = await startShop();
/** Our photo storage (Supabase) stands in; the draft routes talk to nothing else. */
const storage = mockFetch({
  'https://proj.supabase.co/storage/v1/object/product-images': () => [],
  // a maker's official photo (the only outside address a draft may name)
  'https://assets.1kuji.com/up/': () =>
    new Response(Buffer.from('official-jpeg'), { headers: { 'content-type': 'image/jpeg' } }),
});
afterAll(() => {
  storage.restore();
  return shop.close();
});
const { http, owner, staff, shopper } = shop;
const quickAdd = shop.app.get(QuickAddService);
const square = shop.app.get(SquareCatalogClient);

/** A tiny JPEG-typed upload; the storage is local in tests (no network). */
const PHOTO = Buffer.from(
  '/9j/4AAQSkZJRgABAQEASABIAAD/2wBDAP//////////////////////////////////////////////////////////////////////////////////////wgALCAABAAEBAREA/8QAFBABAAAAAAAAAAAAAAAAAAAAAP/aAAgBAQABPxA=',
  'base64',
);
const draft = (over: Record<string, unknown> = {}) => ({
  sourceKey: 'a1b2c3d4e5f6a7b8',
  title: 'Yukihana Lamy Figure (hololive)',
  description: 'A prize figure of Yukihana Lamy.',
  category: 'Bishoujo Figures',
  series: 'hololive',
  flags: ['the product match is weak'],
  sources: ['https://shop.example/p/1', 'http://insecure.example/x'],
  lookup: {
    state: 'found',
    read: '雪花ラミィ / Relax time',
    detail: '1 of 30 pictures show this cover',
  },
  generator: 'gleamshelf 0.0.1',
  ...over,
});
const send = (token: string, d: unknown, photo: Buffer | null = PHOTO, type = 'image/jpeg') => {
  const r = http
    .post('/gleamshelf/imports')
    .set({ Authorization: `Bearer ${token}` })
    .field('draft', JSON.stringify(d));
  return photo ? r.attach('photo', photo, { filename: 'p.jpg', contentType: type }) : r;
};

async function connectedApp() {
  const code = (
    await http.post('/admin/imports/pairing').set({ Authorization: owner.auth }).expect(200)
  ).body.code as string;
  const paired = await http
    .post('/gleamshelf/pair')
    .send({ code, label: 'Back office Mac' })
    .expect(200);
  return { code, token: paired.body.token as string };
}

describe('connecting a Gleamshelf app', () => {
  it('lets only the owner show a code, and the code is eight digits that work once', async () => {
    await http.post('/admin/imports/pairing').set({ Authorization: staff.auth }).expect(403);
    await http.post('/admin/imports/pairing').expect(401);
    const { code, token } = await connectedApp();
    expect(code).toMatch(/^\d{4}-\d{4}$/);
    expect(token).toMatch(/^gst_/);
    const reuse = await http.post('/gleamshelf/pair').send({ code }).expect(400);
    expect(reuse.body.error).toMatch(/wrong or has expired/);
  });

  it("refuses a wrong code, and a new code replaces the person's earlier unused one", async () => {
    await http.post('/gleamshelf/pair').send({ code: '0000-0000' }).expect(400);
    const first = (await http.post('/admin/imports/pairing').set({ Authorization: owner.auth }))
      .body.code;
    const second = (await http.post('/admin/imports/pairing').set({ Authorization: owner.auth }))
      .body.code;
    await http.post('/gleamshelf/pair').send({ code: first }).expect(400);
    await http.post('/gleamshelf/pair').send({ code: second }).expect(200);
  });

  it('needs the token for everything else, and a disconnected app stops working', async () => {
    await http.get('/gleamshelf/ping').expect(401);
    await http.get('/gleamshelf/ping').set({ Authorization: 'Bearer gst_nonsense' }).expect(401);
    await http.get('/gleamshelf/ping').set({ Authorization: shopper.auth }).expect(401); // a shopper's sign-in is not an app token
    const { token } = await connectedApp();
    await http
      .get('/gleamshelf/ping')
      .set({ Authorization: `Bearer ${token}` })
      .expect(200);
    const list = (
      await http.get('/admin/imports/connections').set({ Authorization: owner.auth }).expect(200)
    ).body.connections as { id: string; label: string }[];
    const mine = list.find((c) => c.label === 'Back office Mac')!;
    await http
      .delete(`/admin/imports/connections/${mine.id}`)
      .set({ Authorization: staff.auth })
      .expect(403);
    await http
      .delete(`/admin/imports/connections/${mine.id}`)
      .set({ Authorization: owner.auth })
      .expect(200);
    await http
      .get('/gleamshelf/ping')
      .set({ Authorization: `Bearer ${token}` })
      .expect(401);
  });

  it("tells the app the shop's own categories and series", async () => {
    const { token } = await connectedApp();
    await http
      .post('/admin/series')
      .set({ Authorization: staff.auth })
      .send({ name: 'hololive' })
      .expect(200);
    const config = (
      await http
        .get('/gleamshelf/config')
        .set({ Authorization: `Bearer ${token}` })
        .expect(200)
    ).body;
    expect(config.categories).toContain('Bishoujo Figures');
    expect(config.categories.at(-1)).toBe('Other');
    expect(config.series).toContain('hololive');
  });
});

describe('a product the shop already has', () => {
  it('shows the listing the draft most likely is, with its stock, and adds the units to it instead of making a second listing', async () => {
    await seedProduct(shop.pglite, {
      id: 'REM_AP',
      name: 'Rem Animal Parade Figure',
      category: 'Bishoujo Figures',
      priceCents: 4500,
      stock: 2,
      series: 'Re:Zero',
    });
    const { token } = await connectedApp();
    const id = (
      await send(
        token,
        draft({
          sourceKey: 'already-there-01',
          title: 'Rem Animal Parade Figure (Re:Zero)',
          series: 'Re:Zero',
        }),
      ).expect(200)
    ).body.id as string;
    const other = (
      await send(
        token,
        draft({
          sourceKey: 'not-there-0001',
          title: 'Shirahoshi Figure (One Piece)',
          series: 'One Piece',
        }),
      ).expect(200)
    ).body.id as string;
    const inbox = (await http.get('/admin/imports').set({ Authorization: staff.auth }).expect(200))
      .body.imports as {
      id: string;
      matches: { id: string; name: string; stockCount: number | null }[];
    }[];
    expect(inbox.find((d) => d.id === id)!.matches[0]).toMatchObject({
      id: 'REM_AP',
      name: 'Rem Animal Parade Figure',
      stockCount: 2,
    });
    expect(inbox.find((d) => d.id === other)!.matches).toEqual([]);

    const addStock = vi.spyOn(quickAdd, 'addStock').mockResolvedValue(5);
    await http
      .post(`/admin/imports/${id}/restock`)
      .set({ Authorization: shopper.auth })
      .send({ productId: 'REM_AP', quantity: 3 })
      .expect(403);
    await http
      .post(`/admin/imports/${id}/restock`)
      .set({ Authorization: staff.auth })
      .send({ productId: 'REM_AP', quantity: 0 })
      .expect(400);
    const done = await http
      .post(`/admin/imports/${id}/restock`)
      .set({ Authorization: staff.auth })
      .send({ productId: 'REM_AP', quantity: 3 })
      .expect(200);
    expect(done.body).toMatchObject({ productId: 'REM_AP', stockCount: 5 });
    expect(addStock.mock.calls[0].slice(1)).toEqual(['REM_AP', 3, `draft-${id}`]);
    const after = (await http.get(`/admin/imports/${id}`).set({ Authorization: staff.auth })).body
      .draft;
    expect(after).toMatchObject({ status: 'added', productId: 'REM_AP', imageUrl: null });
    await http
      .post(`/admin/imports/${id}/restock`)
      .set({ Authorization: staff.auth })
      .send({ productId: 'REM_AP', quantity: 3 })
      .expect(409);
    addStock.mockRestore();
  });

  it('leaves the draft a draft when the stock cannot be added', async () => {
    const { token } = await connectedApp();
    const id = (
      await send(
        token,
        draft({ sourceKey: 'restock-fails-1', title: 'Rem Animal Parade Figure (Re:Zero)' }),
      ).expect(200)
    ).body.id as string;
    const addStock = vi
      .spyOn(quickAdd, 'addStock')
      .mockRejectedValueOnce(new Error('Square is down'));
    await http
      .post(`/admin/imports/${id}/restock`)
      .set({ Authorization: staff.auth })
      .send({ productId: 'REM_AP', quantity: 1 })
      .expect(500);
    const after = (await http.get(`/admin/imports/${id}`).set({ Authorization: staff.auth })).body
      .draft;
    expect(after).toMatchObject({ status: 'draft', productId: null });
    addStock.mockRestore();
  });

  it('adds a draft’s units once, also when it is tried again after an error', async () => {
    const { token } = await connectedApp();
    const id = (
      await send(
        token,
        draft({ sourceKey: 'restock-again-1', title: 'Rem Animal Parade Figure (Re:Zero)' }),
      ).expect(200)
    ).body.id as string;
    const restock = () =>
      http
        .post(`/admin/imports/${id}/restock`)
        .set({ Authorization: staff.auth })
        .send({ productId: 'REM_AP', quantity: 1 });
    const status = async () =>
      (await http.get(`/admin/imports/${id}`).set({ Authorization: staff.auth })).body.draft.status;
    const adjust = vi
      .spyOn(square, 'adjustStock')
      .mockRejectedValueOnce(new Error('timeout'))
      .mockResolvedValue(3);
    const sync = vi
      .spyOn(shop.app.get(SquareSyncService), 'syncItems')
      .mockRejectedValue(new Error('Too many requests'));
    try {
      await restock().expect(502);
      expect(await status()).toBe('draft');
      // Square has the units now: the draft is done, although reading the product back fails
      await restock().expect(200);
      expect(await status()).toBe('added');
      expect(adjust).toHaveBeenCalledTimes(2);
      expect(adjust.mock.calls[1]).toEqual(adjust.mock.calls[0]);
    } finally {
      adjust.mockRestore();
      sync.mockRestore();
    }
  });
});

describe("the maker's official photo", () => {
  const official = {
    imageUrl: 'https://assets.1kuji.com/up/rem-a.jpg',
    pageUrl: 'https://1kuji.com/products/re-zero14',
    site: 'ignored',
  };
  const body = { name: 'Rem Figure (Re:Zero)', priceCents: 4500, stockCount: 1 };
  const addDraft = async (key: string, extra: Record<string, unknown>) => {
    const { token } = await connectedApp();
    const id = (await send(token, draft({ sourceKey: key, ...extra })).expect(200)).body
      .id as string;
    const d = (await http.get(`/admin/imports/${id}`).set({ Authorization: staff.auth })).body
      .draft as { imageUrl: string; details: { official: unknown } };
    return { id, d };
  };

  it("keeps a photo from a maker's site, and drops one from anywhere else", async () => {
    const kept = await addDraft('official-key-01', { official });
    expect(kept.d.details.official).toEqual({ ...official, site: '1kuji.com' });
    const elsewhere = await addDraft('official-key-02', {
      official: { ...official, imageUrl: 'https://jp.mercari.com/photo.jpg' },
    });
    expect(elsewhere.d.details.official).toBeNull();
    const plain = await addDraft('official-key-03', {
      official: { ...official, imageUrl: 'http://assets.1kuji.com/up/a.jpg' },
    });
    expect(plain.d.details.official).toBeNull();
  });

  it('adds with the official photo, or with both (own first), or with our own by default', async () => {
    const add = vi.spyOn(quickAdd, 'add').mockResolvedValue({ id: 'SQ_O', name: 'x', photos: 1 });
    const one = await addDraft('official-key-04', { official });
    await http
      .post(`/admin/imports/${one.id}/add`)
      .set({ Authorization: staff.auth })
      .send({ ...body, photo: 'official' })
      .expect(200);
    const used = add.mock.calls[0][1].imageUrls;
    expect(used).toHaveLength(1);
    expect(used[0]).not.toBe(one.d.imageUrl); // a copy in our own storage, not the maker's address
    expect(used[0]).toMatch(/^https:\/\/proj\.supabase\.co\//);
    const both = await addDraft('official-key-05', { official });
    await http
      .post(`/admin/imports/${both.id}/add`)
      .set({ Authorization: staff.auth })
      .send({ ...body, photo: 'both' })
      .expect(200);
    expect(add.mock.calls[1][1].imageUrls[0]).toBe(both.d.imageUrl);
    expect(add.mock.calls[1][1].imageUrls).toHaveLength(2);
    const own = await addDraft('official-key-06', { official });
    await http
      .post(`/admin/imports/${own.id}/add`)
      .set({ Authorization: staff.auth })
      .send(body)
      .expect(200);
    expect(add.mock.calls[2][1].imageUrls).toEqual([own.d.imageUrl]);
    add.mockRestore();
  });

  it('refuses the official photo when the draft has none, and leaves the draft a draft when it cannot be downloaded', async () => {
    const none = await addDraft('official-key-07', {});
    const refused = await http
      .post(`/admin/imports/${none.id}/add`)
      .set({ Authorization: staff.auth })
      .send({ ...body, photo: 'official' })
      .expect(409);
    expect(refused.body.error).toMatch(/no official photo/);
    const gone = await addDraft('official-key-08', {
      official: { ...official, imageUrl: 'https://assets.1kuji.com/gone/x.jpg' },
    });
    await http
      .post(`/admin/imports/${gone.id}/add`)
      .set({ Authorization: staff.auth })
      .send({ ...body, photo: 'official' })
      .expect(502);
    const after = (await http.get(`/admin/imports/${gone.id}`).set({ Authorization: staff.auth }))
      .body.draft;
    expect(after.status).toBe('draft');
  });
});

describe('market prices on a draft', () => {
  const market = {
    low: 38.38,
    median: 39.69,
    high: 41,
    count: 2,
    canadian: 1,
    rate: 1.4,
    rateIsEstimate: false,
    note: 'Only 2 matching listings found.',
    listings: [
      {
        title: 'Relax Time Prize Figure',
        url: 'https://otakuowlet.com/p/1',
        site: 'otakuowlet.com',
        price: 41,
        currency: 'CAD',
        cad: 41,
        condition: 'new',
        canadian: true,
      },
      {
        title: 'Relax Time',
        url: 'https://otakumode.com/p/2',
        site: 'otakumode.com',
        price: 26.99,
        currency: 'USD',
        cad: 37.79,
        condition: null,
        canadian: false,
      },
      {
        title: 'not https',
        url: 'http://insecure.example/x',
        site: 'x',
        price: 5,
        currency: 'USD',
        cad: 7,
        condition: null,
        canadian: false,
      },
      {
        title: 'no price',
        url: 'https://nope.example/x',
        site: 'x',
        price: 0,
        currency: 'USD',
        cad: 0,
        condition: null,
        canadian: false,
      },
    ],
  };
  const stored = async (token: string, key: string, extra: Record<string, unknown>) => {
    await send(token, draft({ sourceKey: key, ...extra })).expect(200);
    const list = (await http.get('/admin/imports').set({ Authorization: staff.auth }).expect(200))
      .body.imports as { details: { market: unknown }; title: string }[];
    return list.find((d) => d.title === 'Yukihana Lamy Figure (hololive)') ?? list[0];
  };

  it('keeps the listings with a price and an https link, and drops the rest', async () => {
    const { token } = await connectedApp();
    const d = (await stored(token, 'market-key-0001', { market })).details.market as {
      listings: { url: string }[];
      median: number;
      count: number;
    };
    expect(d.median).toBe(39.69);
    expect(d.count).toBe(2);
    expect(d.listings.map((l) => l.url)).toEqual([
      'https://otakuowlet.com/p/1',
      'https://otakumode.com/p/2',
    ]);
  });

  it("keeps the app's cut-out confidence, how much is as photographed, and the listing health, and drops what does not read", async () => {
    const { token } = await connectedApp();
    const good = await stored(token, 'quality-key-0001', {
      quality: {
        cutout: { score: 0.94, reasons: ['the edge is unsure in places'] },
        original: 0.97,
      },
      health: {
        score: 91,
        level: 'good',
        fixes: ['Add key facts as a list.', 'Add by hand: size.', 'Third.', 'Fourth is dropped.'],
      },
    });
    const details = good.details as unknown as { quality: unknown; health: { fixes: string[] } };
    expect(details.quality).toEqual({
      cutout: 0.94,
      cutoutReasons: ['the edge is unsure in places'],
      original: 0.97,
    });
    expect(details.health).toMatchObject({ score: 91, level: 'good' });
    expect(details.health.fixes).toHaveLength(3);
    const bad = await stored(token, 'quality-key-0002', {
      quality: { cutout: { score: 7 }, original: 'all' },
      health: { score: 'great' },
    });
    expect((bad.details as unknown as { quality: unknown; health: unknown }).quality).toBeNull();
    expect((bad.details as unknown as { quality: unknown; health: unknown }).health).toBeNull();
  });

  it('keeps no market when it is missing or unreadable', async () => {
    const { token } = await connectedApp();
    expect((await stored(token, 'market-key-0002', {})).details.market).toBeNull();
    expect((await stored(token, 'market-key-0003', { market: 'cheap' })).details.market).toBeNull();
    expect(
      (await stored(token, 'market-key-0004', { market: { ...market, listings: [] } })).details
        .market,
    ).toBeNull();
  });
});

describe('drafts', () => {
  it('stores a draft with its photo, keeps only what it understands, and shows it to staff', async () => {
    const { token } = await connectedApp();
    const sent = await send(
      token,
      draft({
        maker: 'Banpresto',
        line: 'Relax Time',
        productType: 'Prize Figure',
        character: 'Yukihana Lamy',
        version: 'Relax Time',
      }),
    ).expect(200);
    expect(sent.body).toMatchObject({ success: true, created: true, status: 'draft' });
    const got = (
      await http
        .get(`/admin/imports/${sent.body.id}`)
        .set({ Authorization: staff.auth })
        .expect(200)
    ).body.draft;
    expect(got).toMatchObject({
      status: 'draft',
      title: 'Yukihana Lamy Figure (hololive)',
      category: 'Bishoujo Figures',
      series: 'hololive',
    });
    expect(got.imageUrl).toMatch(/^https?:\/\//);
    expect(got.details.sources).toEqual(['https://shop.example/p/1']); // the insecure address is dropped
    expect(got.details).toMatchObject({
      maker: 'Banpresto',
      line: 'Relax Time',
      productType: 'Prize Figure',
      character: 'Yukihana Lamy',
      version: 'Relax Time',
    });
    expect(got.details.lookup.state).toBe('found');
    await http
      .get(`/admin/imports/${sent.body.id}`)
      .set({ Authorization: shopper.auth })
      .expect(403);
  });

  it('lists a draft with all its card shows, a handled one with its line only, and reads no more than that from the database', async () => {
    const { token } = await connectedApp();
    const official = {
      imageUrl: 'https://assets.1kuji.com/up/a.jpg',
      pageUrl: 'https://1kuji.com/products/a',
      more: ['https://assets.1kuji.com/up/b.jpg'],
    };
    const market = {
      low: 38,
      median: 40,
      high: 42,
      count: 3,
      canadian: 1,
      rate: 1.4,
      listings: [
        { title: 'Lamy', url: 'https://a.example/1', site: 'a.example', price: 40, cad: 40 },
      ],
    };
    const shown = {
      flags: ['the product match is weak'],
      unsupported: ['size'],
      sources: ['https://shop.example/p/1'],
      lookup: { state: 'found', read: 'Yukihana Lamy', detail: 'Price tag on the box: $40.00.' },
      quality: { cutout: { score: 0.9, reasons: ['soft edge'] }, original: 0.8 },
      health: { score: 80, level: 'fair', fixes: ['Add the size.'] },
      maker: 'Banpresto',
      line: 'Relax Time',
      productType: 'Prize Figure',
      condition: 'new',
      boxCondition: 'Minor wear',
      altText: 'Yukihana Lamy figure',
      cleanFrom: 'maker',
    };
    const unread = {
      highlights: ['about 20 cm'],
      unverifiedNumbers: ['20'],
      character: 'Yukihana Lamy',
      version: 'Relax Time',
      generator: 'gleamshelf 0.8.0',
    };
    const id = (
      await send(
        token,
        draft({
          sourceKey: 'every-field-0001',
          category: null,
          newCategory: { name: 'Prize things', under: null },
          official,
          market,
          ...shown,
          ...unread,
        }),
      ).expect(200)
    ).body.id as string;

    const read = vi.spyOn(shop.app.get(Db), 'many');
    const rowsOf = async (path: string) => {
      read.mockClear();
      const body = (await http.get(path).set({ Authorization: staff.auth }).expect(200)).body;
      const rows = (await Promise.all(read.mock.results.map((r) => r.value))).flat() as {
        id?: string;
      }[];
      return { body, row: rows.find((r) => r.id === id) as Record<string, unknown> };
    };
    try {
      const { body, row } = await rowsOf('/admin/imports');
      const card = body.imports.find((d: { id: string }) => d.id === id);
      expect(card).toMatchObject({
        id,
        status: 'draft',
        title: 'Yukihana Lamy Figure (hololive)',
        description: 'A prize figure of Yukihana Lamy.',
        category: null,
        categoryId: null,
        suggestedCategory: { name: 'Prize things', parentId: null },
        series: 'hololive',
        imageUrl: expect.stringMatching(/^https:/),
        createdAt: expect.any(String),
        receivedAt: expect.any(String),
        matches: [],
        details: {
          ...shown,
          quality: { cutout: 0.9, cutoutReasons: ['soft edge'], original: 0.8 },
          official: { ...official, site: '1kuji.com' },
          market: { low: 38, median: 40, high: 42, count: 3, canadian: 1, rate: 1.4 },
        },
      });
      expect(card.photos.map((p: { key: string }) => p.key)).toEqual([
        'studio',
        'official',
        'official2',
      ]);
      for (const field of Object.keys(unread)) {
        expect(card.details).not.toHaveProperty(field);
        expect(row.details).not.toHaveProperty(field);
      }
      // the draft on its own has everything
      const whole = (
        await http.get(`/admin/imports/${id}`).set({ Authorization: staff.auth }).expect(200)
      ).body.draft;
      expect(whole.details).toMatchObject({ ...unread, maker: 'Banpresto' });

      await http
        .post(`/admin/imports/${id}/reject`)
        .set({ Authorization: staff.auth })
        .send({ reason: 'blurry' })
        .expect(200);
      const handled = await rowsOf('/admin/imports?status=rejected');
      expect(handled.body.imports.find((d: { id: string }) => d.id === id)).toEqual({
        id,
        status: 'rejected',
        title: 'Yukihana Lamy Figure (hololive)',
        productId: null,
        rejectReason: 'blurry',
        createdAt: expect.any(String),
      });
      expect(Object.keys(handled.row).sort()).toEqual([
        'created_at',
        'id',
        'reject_reason',
        'square_item_id',
        'status',
        'title',
      ]);
    } finally {
      read.mockRestore();
    }
  });

  it('replaces a draft sent again for the same photo instead of piling up copies', async () => {
    const { token } = await connectedApp();
    const first = await send(
      token,
      draft({ sourceKey: 'again-again-1', title: 'First try' }),
    ).expect(200);
    const second = await send(
      token,
      draft({ sourceKey: 'again-again-1', title: 'Second try' }),
    ).expect(200);
    expect(second.body).toMatchObject({ id: first.body.id, created: false, status: 'draft' });
    const list = (await http.get('/admin/imports').set({ Authorization: staff.auth }).expect(200))
      .body.imports as { id: string; title: string; createdAt: string; receivedAt: string }[];
    const mine = list.filter((d) => d.id === first.body.id);
    expect(mine.map((d) => d.title)).toEqual(['Second try']);
    // the admin tells a draft sent again from the first by when it was received
    expect(Date.parse(mine[0].receivedAt)).toBeGreaterThanOrEqual(Date.parse(mine[0].createdAt));
  });

  it('refuses a draft with no title, a bad key, no photo, or something that is not an image', async () => {
    const { token } = await connectedApp();
    expect((await send(token, draft({ title: '  ' })).expect(400)).body.error).toMatch(
      /needs a title/,
    );
    await send(token, draft({ sourceKey: 'no spaces allowed!' })).expect(400);
    await send(token, draft({ sourceKey: 'no-photo-key-1' }), null).expect(400);
    await send(
      token,
      draft({ sourceKey: 'not-an-image-1' }),
      Buffer.from('hello'),
      'text/plain',
    ).expect(400);
    await http
      .post('/gleamshelf/imports')
      .set({ Authorization: `Bearer ${token}` })
      .field('draft', '{not json')
      .attach('photo', PHOTO, { filename: 'p.jpg', contentType: 'image/jpeg' })
      .expect(400);
    await send('gst_wrong', draft()).expect(401);
  });
});

describe('deciding on a draft', () => {
  it("adds it through the quick add with the draft's photo and what the staff member typed, and does not add it twice", async () => {
    const { token } = await connectedApp();
    const id = (await send(token, draft({ sourceKey: 'to-be-added-1' })).expect(200)).body
      .id as string;
    const imageUrl = (await http.get(`/admin/imports/${id}`).set({ Authorization: staff.auth }))
      .body.draft.imageUrl as string;
    const add = vi.spyOn(quickAdd, 'add').mockResolvedValue({ id: 'SQ_NEW', name: 'x', photos: 1 });
    const body = {
      name: 'Yukihana Lamy Figure (hololive)',
      priceCents: 4500,
      stockCount: 1,
      category: 'Bishoujo Figures',
      series: 'hololive',
      manufacturer: 'Banpresto',
      productLine: 'Relax Time',
      productType: 'Prize Figure',
      character: 'Yukihana Lamy',
      version: 'Relax Time',
      hidden: true,
    };
    await http
      .post(`/admin/imports/${id}/add`)
      .set({ Authorization: shopper.auth })
      .send(body)
      .expect(403);
    const done = await http
      .post(`/admin/imports/${id}/add`)
      .set({ Authorization: staff.auth })
      .send(body)
      .expect(200);
    expect(done.body.product.id).toBe('SQ_NEW');
    expect(add).toHaveBeenCalledOnce();
    expect(add.mock.calls[0][1]).toMatchObject({
      name: body.name,
      priceCents: 4500,
      stockCount: 1,
      imageUrls: [imageUrl],
      hidden: true,
      manufacturer: 'Banpresto',
      productLine: 'Relax Time',
      productType: 'Prize Figure',
      character: 'Yukihana Lamy',
      version: 'Relax Time',
    });
    const after = (await http.get(`/admin/imports/${id}`).set({ Authorization: staff.auth })).body
      .draft;
    expect(after).toMatchObject({ status: 'added', productId: 'SQ_NEW', imageUrl: null });
    expect(
      (
        await http
          .post(`/admin/imports/${id}/add`)
          .set({ Authorization: staff.auth })
          .send(body)
          .expect(409)
      ).body.error,
    ).toMatch(/already added/);
    // sending the same photo again does not bring it back
    expect(
      (await send(token, draft({ sourceKey: 'to-be-added-1' })).expect(200)).body,
    ).toMatchObject({ created: false, status: 'added' });
    add.mockRestore();
  });

  it('asks how many there are before adding, and keeps the draft', async () => {
    const { token } = await connectedApp();
    const id = (await send(token, draft({ sourceKey: 'no-stock-typed-1' })).expect(200)).body
      .id as string;
    const add = vi.spyOn(quickAdd, 'add').mockResolvedValue({ id: 'SQ_3', name: 'X', photos: 1 });
    const res = await http
      .post(`/admin/imports/${id}/add`)
      .set({ Authorization: staff.auth })
      .send({ name: 'Lamy', priceCents: 4500, stockCount: null })
      .expect(400);
    expect(res.body.error).toMatch(/how many you have/);
    expect(add).not.toHaveBeenCalled();
    add.mockRestore();
    expect(
      (await http.get(`/admin/imports/${id}`).set({ Authorization: staff.auth })).body.draft.status,
    ).toBe('draft');
  });

  it('leaves the draft a draft when the add fails, so it can be tried again', async () => {
    const { token } = await connectedApp();
    const id = (await send(token, draft({ sourceKey: 'add-fails-key1' })).expect(200)).body
      .id as string;
    const add = vi.spyOn(quickAdd, 'add').mockRejectedValueOnce(new Error('Square is down'));
    const body = { name: 'X', stockCount: 1, priceCents: 1000 };
    await http
      .post(`/admin/imports/${id}/add`)
      .set({ Authorization: staff.auth })
      .send(body)
      .expect(500);
    expect(
      (await http.get(`/admin/imports/${id}`).set({ Authorization: staff.auth })).body.draft.status,
    ).toBe('draft');
    add.mockResolvedValueOnce({ id: 'SQ_2', name: 'X', photos: 1 });
    await http
      .post(`/admin/imports/${id}/add`)
      .set({ Authorization: staff.auth })
      .send(body)
      .expect(200);
    add.mockRestore();
  });

  it('rejects a draft, drops its photo, and counts drafts by status', async () => {
    const { token } = await connectedApp();
    const id = (await send(token, draft({ sourceKey: 'to-be-rejected1' })).expect(200)).body
      .id as string;
    await http
      .post(`/admin/imports/${id}/reject`)
      .set({ Authorization: staff.auth })
      .send({ reason: 'wrong product' })
      .expect(200);
    expect(JSON.stringify(storage.calls.filter((c) => c.body?.prefixes))).toMatch(/imports\//); // its photo was deleted from storage
    const got = (await http.get(`/admin/imports/${id}`).set({ Authorization: staff.auth })).body
      .draft;
    expect(got).toMatchObject({
      status: 'rejected',
      rejectReason: 'wrong product',
      imageUrl: null,
    });
    await http
      .post(`/admin/imports/${id}/reject`)
      .set({ Authorization: staff.auth })
      .send({})
      .expect(409);
    const rejected = (
      await http.get('/admin/imports?status=rejected').set({ Authorization: staff.auth })
    ).body;
    expect(rejected.imports.map((d: { id: string }) => d.id)).toContain(id);
    expect(rejected.counts.rejected).toBeGreaterThanOrEqual(1);
    await http.get('/admin/imports').expect(401);
  });
});

describe("the shop's own category tree", () => {
  it('sends the tree to the app, files a draft under the category it names, and suggests a new one when none fits', async () => {
    const make = async (name: string, parentId: string | null = null) =>
      (
        await http
          .post('/admin/categories')
          .set({ Authorization: staff.auth })
          .send({ name, parentId })
          .expect(200)
      ).body.category.id as string;
    const figures = await make('Figures');
    const bishoujo = await make('Bishoujo Figures', figures);
    const goods = await make('Goods');
    await make('Other', figures);
    await make('Other', goods);

    const { token } = await connectedApp();
    const config = (
      await http
        .get('/gleamshelf/config')
        .set({ Authorization: `Bearer ${token}` })
        .expect(200)
    ).body;
    // a name two categories share comes with its path, so the app's answer means one category
    expect(config.categories).toEqual(
      expect.arrayContaining([
        'Figures',
        'Bishoujo Figures',
        'Goods',
        'Figures › Other',
        'Goods › Other',
      ]),
    );
    expect(config.categories).not.toContain('Other');
    expect(config.categoryTree).toContainEqual({
      id: bishoujo,
      parentId: figures,
      name: 'Bishoujo Figures',
      label: 'Bishoujo Figures',
    });

    const fits = (
      await send(
        token,
        draft({ sourceKey: 'tree-fits-0001', category: 'figures > bishoujo figures' }),
      ).expect(200)
    ).body.id;
    const none = (
      await send(
        token,
        draft({
          sourceKey: 'tree-none-0001',
          category: null,
          newCategory: { name: 'Scale Figures', under: 'Figures' },
        }),
      ).expect(200)
    ).body.id;
    const named = (
      await send(token, draft({ sourceKey: 'tree-named-001', category: 'Plushies' })).expect(200)
    ).body.id;
    const get = async (id: string) =>
      (await http.get(`/admin/imports/${id}`).set({ Authorization: staff.auth }).expect(200)).body
        .draft;

    expect(await get(fits)).toMatchObject({ categoryId: bishoujo, suggestedCategory: null });
    expect(await get(none)).toMatchObject({
      categoryId: null,
      suggestedCategory: { name: 'Scale Figures', parentId: figures },
    });
    // a name the shop does not have (from an older app) is a suggestion at the top level
    expect(await get(named)).toMatchObject({
      categoryId: null,
      suggestedCategory: { name: 'Plushies', parentId: null },
    });

    // once the suggested category exists, the draft is simply in it
    const scale = await make('Scale Figures', figures);
    expect(await get(none)).toMatchObject({ categoryId: scale, suggestedCategory: null });
  });
});

describe('Gleamshelf numbers for the dashboard', () => {
  const stats = async () =>
    (await http.get('/admin/imports/stats?days=30').set({ Authorization: staff.auth }).expect(200))
      .body as {
      received: number;
      added: number;
      rejected: number;
      reviewed: number;
      unedited: number;
      changes: Record<string, number>;
      priced: number;
      priceInMarket: number;
      medianHoursToDecide: number | null;
      weeks: { week: string; received: number; added: number }[];
    };

  it('counts drafts received and decided, which went in as written, and what people changed', async () => {
    const before = await stats();
    const add = vi.spyOn(quickAdd, 'add').mockResolvedValue({ id: 'SQ_S', name: 'x', photos: 1 });
    const { token } = await connectedApp();
    const sent = async (key: string, over: Record<string, unknown> = {}) =>
      (await send(token, draft({ sourceKey: key, ...over })).expect(200)).body.id as string;
    const market = {
      low: 30,
      median: 40,
      high: 55,
      count: 4,
      canadian: 1,
      rate: 1,
      rateIsEstimate: false,
      note: null,
      listings: [
        {
          title: 'Lamy',
          url: 'https://www.ebay.ca/itm/1',
          site: 'eBay',
          price: 40,
          currency: 'CAD',
          cad: 40,
        },
      ],
    };
    const asWritten = await sent('stats-key-0001', { market });
    const retitled = await sent('stats-key-0002');
    const dropped = await sent('stats-key-0003');
    const d = draft();
    // the category the inbox offers (an earlier test may have made the draft's category, so ask)
    const offered = async (id: string) =>
      (await http.get(`/admin/imports/${id}`).set({ Authorization: staff.auth })).body.draft
        .categoryId as string | null;
    const categoryId = await offered(asWritten);
    await http
      .post(`/admin/imports/${asWritten}/add`)
      .set({ Authorization: staff.auth })
      .send({
        name: d.title,
        description: d.description,
        series: d.series,
        categoryId,
        priceCents: 4500,
        stockCount: 1,
      })
      .expect(200);
    await http
      .post(`/admin/imports/${retitled}/add`)
      .set({ Authorization: staff.auth })
      .send({
        name: 'Lamy (Relax Time)',
        description: d.description,
        series: d.series,
        categoryId,
        priceCents: 4500,
        stockCount: 1,
      })
      .expect(200);
    await http
      .post(`/admin/imports/${dropped}/reject`)
      .set({ Authorization: staff.auth })
      .send({ reason: 'blurry' })
      .expect(200);
    add.mockRestore();
    const after = await stats();
    expect(after.received - before.received).toBe(3);
    expect(after.added - before.added).toBe(2);
    expect(after.rejected - before.rejected).toBe(1);
    expect(after.reviewed - before.reviewed).toBe(2);
    expect(after.unedited - before.unedited).toBe(1);
    expect(after.changes.title - before.changes.title).toBe(1);
    expect(after.priced - before.priced).toBe(1);
    expect(after.priceInMarket - before.priceInMarket).toBe(1);
    expect(after.medianHoursToDecide).not.toBeNull();
    expect(after.weeks).toHaveLength(8);
    expect(after.weeks.at(-1)!.received).toBeGreaterThanOrEqual(3);
  });

  it('is for staff, and takes 1 to 365 days', async () => {
    await http.get('/admin/imports/stats').set({ Authorization: shopper.auth }).expect(403);
    await http.get('/admin/imports/stats?days=0').set({ Authorization: staff.auth }).expect(400);
    await http.get('/admin/imports/stats?days=abc').set({ Authorization: staff.auth }).expect(400);
  });
});

describe('the alt text of a draft', () => {
  const ALT = 'Yukihana Lamy Prize Figure, from hololive';
  const official = {
    imageUrl: 'https://assets.1kuji.com/up/lamy.jpg',
    pageUrl: 'https://1kuji.com/products/lamy',
  };
  const body = { name: 'Yukihana Lamy Prize Figure', priceCents: 4500, stockCount: 1 };
  /** Sends a draft and adds it with no Square keys, as on a local copy: the product is kept by the shop alone. */
  const added = async (key: string, sent: object, typed: object = {}) => {
    const { token } = await connectedApp();
    const id = (await send(token, draft({ sourceKey: key, ...sent })).expect(200)).body
      .id as string;
    const seen = (await http.get(`/admin/imports/${id}`).set({ Authorization: staff.auth })).body
      .draft.details.altText as string | null;
    vi.stubEnv('SQUARE_ACCESS_TOKEN', '');
    try {
      const done = await http
        .post(`/admin/imports/${id}/add`)
        .set({ Authorization: staff.auth })
        .send({ ...body, ...typed })
        .expect(200);
      const productId = done.body.product.id as string;
      const [product] = (await http.get(`/products?ids=${productId}`).expect(200)).body.items as {
        images: string[];
        alts?: Record<string, string>;
      }[];
      return { seen, productId, product };
    } finally {
      vi.unstubAllEnvs();
    }
  };

  it("shows in the inbox and becomes the product's photo's alt text", async () => {
    const { seen, product } = await added('alt-text-key-01', { altText: ALT });
    expect(seen).toBe(ALT);
    expect(product.alts).toEqual({ [product.images[0]]: ALT });
  });

  it('is what the person left in the box: changed, or none', async () => {
    const changed = await added(
      'alt-text-key-02',
      { altText: ALT },
      { altText: ` Lamy\nin a blue dress ${'x'.repeat(200)}` },
    );
    const kept = Object.values(changed.product.alts!)[0];
    expect(kept).toMatch(/^Lamy in a blue dress x+$/);
    expect(kept).toHaveLength(125);
    const cleared = await added('alt-text-key-03', { altText: ALT }, { altText: '' });
    expect(cleared.product).not.toHaveProperty('alts');
  });

  it('is missing without trouble when the app sent none', async () => {
    const { seen, product } = await added('alt-text-key-04', {});
    expect(seen).toBeNull();
    expect(product).not.toHaveProperty('alts');
  });

  it('goes on the first photo the website shows, not on one kept off it', async () => {
    const { productId, product } = await added(
      'alt-text-key-05',
      { altText: ALT, official },
      {
        photos: [
          { key: 'official', square: true, ebay: false, website: false },
          { key: 'studio', square: true, ebay: false, website: true },
        ],
      },
    );
    expect(product.images).toHaveLength(1);
    expect(product.alts).toEqual({ [product.images[0]]: ALT });
    const rows = await shop.pglite.query(
      'select alt_text from public.product_images where square_item_id = $1 order by sort_order',
      [productId],
    );
    expect(rows.rows).toEqual([{ alt_text: null }, { alt_text: ALT }]);
  });

  it('goes on the first photo the website shows when the product is added in Square', async () => {
    const item = {
      id: 'SQ_ALT',
      type: 'ITEM',
      created_at: '2026-12-30T00:00:00Z',
      updated_at: '2026-12-30T00:00:00Z',
      item_data: {
        name: body.name,
        image_ids: ['ALT_IMG1', 'ALT_IMG2'],
        variations: [
          {
            id: 'SQ_ALT_V',
            type: 'ITEM_VARIATION',
            item_variation_data: { name: 'Regular', price_money: { amount: body.priceCents } },
          },
        ],
      },
    };
    const urlOf = (id: string) =>
      `https://items-images-sandbox.s3.us-west-2.amazonaws.com/files/${id}.jpg`;
    const spies = [
      vi.spyOn(square, 'getOrCreateCategoryId').mockResolvedValue('SQCAT'),
      vi.spyOn(square, 'createLocationItem').mockResolvedValue({
        id: 'SQ_ALT',
        item_data: { variations: [{ id: 'SQ_ALT_V' }] },
      }),
      vi
        .spyOn(square, 'attachPhotos')
        .mockImplementation((_id, _name, photos) => Promise.resolve(photos.length)),
      vi.spyOn(square, 'setInitialInventoryCount').mockResolvedValue(body.stockCount),
      vi.spyOn(square, 'readImageIds').mockResolvedValue(item.item_data.image_ids),
    ];
    // what the shop reads back from Square, and the photos it downloads to send there
    const net = mockFetch({
      'https://proj.supabase.co/storage/v1/object/public/product-images/': () =>
        new Response(PHOTO, { headers: { 'content-type': 'image/jpeg' } }),
      'https://proj.supabase.co/storage/v1/object/product-images': () => [],
      'https://assets.1kuji.com/up/': () =>
        new Response(Buffer.from('official-jpeg'), { headers: { 'content-type': 'image/jpeg' } }),
      '/v2/catalog/batch-retrieve': (init) => {
        const ids = JSON.parse(String(init?.body)).object_ids as string[];
        return {
          objects: ids.map((id) =>
            id === 'SQ_ALT' ? item : { id, type: 'IMAGE', image_data: { url: urlOf(id) } },
          ),
        };
      },
      '/v2/catalog/search': () => ({ objects: [] }),
      '/v2/inventory/counts/batch-retrieve': () => ({
        counts: [{ catalog_object_id: 'SQ_ALT_V', quantity: String(body.stockCount) }],
      }),
    });
    try {
      const { token } = await connectedApp();
      const id = (
        await send(token, draft({ sourceKey: 'alt-text-key-07', altText: ALT, official })).expect(
          200,
        )
      ).body.id as string;
      const done = await http
        .post(`/admin/imports/${id}/add`)
        .set({ Authorization: staff.auth })
        .send({
          ...body,
          photos: [
            { key: 'official', square: true, ebay: false, website: false },
            { key: 'studio', square: true, ebay: false, website: true },
          ],
        })
        .expect(200);
      expect(done.body.product.id).toBe('SQ_ALT');
      const rows = await shop.pglite.query(
        `select square_image_id, alt_text from public.product_images
          where square_item_id = 'SQ_ALT' order by sort_order`,
      );
      expect(rows.rows).toEqual([
        { square_image_id: 'ALT_IMG1', alt_text: null },
        { square_image_id: 'ALT_IMG2', alt_text: ALT },
      ]);
      const [product] = (await http.get('/products?ids=SQ_ALT').expect(200)).body.items;
      expect(product.images).toEqual([urlOf('ALT_IMG2')]);
      expect(product.alts).toEqual({ [urlOf('ALT_IMG2')]: ALT });
    } finally {
      net.restore();
      spies.forEach((x) => x.mockRestore());
    }
  });

  it('stays with its photo when the photos of the product are put in another order', async () => {
    const { productId, product } = await added('alt-text-key-06', { altText: ALT });
    const other = 'https://proj.supabase.co/storage/v1/object/public/product-images/other.webp';
    await http
      .patch(`/admin/products/${productId}/catalog`)
      .set({ Authorization: staff.auth })
      .send({ imageUrls: [other, product.images[0]] })
      .expect(200);
    const [after] = (await http.get(`/products?ids=${productId}`).expect(200)).body.items;
    expect(after.images).toEqual([other, product.images[0]]);
    expect(after.alts).toEqual({ [product.images[0]]: ALT });
  });
});
