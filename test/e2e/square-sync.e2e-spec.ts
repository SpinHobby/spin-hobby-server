import type { PGlite } from '@electric-sql/pglite';
import type { INestApplication } from '@nestjs/common';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { CASHIER_CATEGORY_ID } from '../../src/config/square.config.js';
import {
  createApp,
  createDatabase,
  JWT_SECRET,
  mockFetch,
  seedProduct,
  signUp,
} from '../support/harness.js';

let pglite: PGlite;
let app: INestApplication;
let http: ReturnType<typeof request>;
let owner: Awaited<ReturnType<typeof signUp>>;

type Variation = { id: string; track?: boolean; deleted?: boolean };
type CatalogItem = {
  id: string;
  name: string;
  variations: Variation[];
  images?: string[];
  deleted?: boolean;
  archived?: boolean;
  /** Square category ids; defaults to the one ordinary category. */
  categories?: string[];
};

const item = (i: CatalogItem) => ({
  id: i.id,
  type: 'ITEM',
  updated_at: '2026-09-01T00:00:00Z',
  is_deleted: i.deleted ?? false,
  item_data: {
    name: i.name,
    categories: (i.categories ?? ['CAT1']).map((id) => ({ id })),
    image_ids: i.images ?? [],
    ...(i.archived === undefined ? {} : { is_archived: i.archived }),
    variations: i.variations.map((v) => ({
      id: v.id,
      type: 'ITEM_VARIATION',
      is_deleted: v.deleted ?? false,
      item_variation_data: {
        name: v.id,
        price_money: { amount: 1000, currency: 'CAD' },
        ...(v.track === undefined ? {} : { track_inventory: v.track }),
      },
    })),
  },
});

const IMAGE_URLS: Record<string, string> = {
  IMG1: 'https://sq/img1.jpg',
  IMG2: 'https://sq/img2.jpg',
};

/** Square returns `pages` in order (the request's cursor picks the page) and a count of 4 for every tracked variation asked about. */
function squareCatalog(pages: CatalogItem[][], whileCounting?: () => Promise<unknown>) {
  return mockFetch({
    // The real item search returns only items (with image ids). It has no related_objects.
    '/v2/catalog/search-catalog-items': (init) => {
      const { cursor, archived_state } = JSON.parse(String(init?.body));
      const page = cursor ? Number(cursor) : 0;
      return {
        // unless asked for them, Square leaves archived items out
        items: pages[page]
          .filter((i) => !i.archived || archived_state === 'ARCHIVED_STATE_ALL')
          .map(item),
        ...(page + 1 < pages.length ? { cursor: String(page + 1) } : {}),
      };
    },
    // Picture records are looked up by id.
    '/v2/catalog/batch-retrieve': (init) => ({
      objects: (JSON.parse(String(init?.body)).object_ids as string[])
        .filter((id) => IMAGE_URLS[id])
        .map((id) => ({ id, type: 'IMAGE', image_data: { url: IMAGE_URLS[id] } })),
    }),
    '/v2/catalog/search': () => ({
      objects: [{ id: 'CAT1', type: 'CATEGORY', category_data: { name: 'Plushies' } }],
    }),
    '/v2/inventory/counts/batch-retrieve': async (init) => {
      await whileCounting?.();
      return {
        counts: (JSON.parse(String(init?.body)).catalog_object_ids as string[]).map((id) => ({
          catalog_object_id: id,
          quantity: '4',
        })),
      };
    },
  });
}

const sync = async () =>
  (await http.post('/admin/square/sync').set('Authorization', owner.auth).expect(200)).body.sync;
const run = async (pages: CatalogItem[][], whileCounting?: () => Promise<unknown>) => {
  const square = squareCatalog(pages, whileCounting);
  try {
    return { result: await sync(), calls: square.calls };
  } finally {
    square.restore();
  }
};
const product = async (id: string) =>
  (
    await pglite.query<any>(
      'select is_active, is_visible, default_variation_id from public.catalog_products where square_item_id = $1',
      [id],
    )
  ).rows[0];
const variation = async (id: string) =>
  (
    await pglite.query<any>(
      'select is_sellable from public.catalog_variations where square_variation_id = $1',
      [id],
    )
  ).rows[0];
const stock = async (id: string) =>
  (
    await pglite.query<any>(
      'select quantity from public.inventory_snapshots where square_variation_id = $1',
      [id],
    )
  ).rows[0];

const A: CatalogItem = {
  id: 'ITEM_A',
  name: 'Plush A',
  images: ['IMG1', 'IMG2'],
  variations: [{ id: 'A1' }, { id: 'A2', track: false }],
};
const B: CatalogItem = { id: 'ITEM_B', name: 'Plush B', variations: [{ id: 'B1', track: true }] };
const C: CatalogItem = { id: 'ITEM_C', name: 'Plush C', variations: [{ id: 'C1' }] };

beforeAll(async () => {
  Object.assign(process.env, {
    SUPABASE_JWT_SECRET: JWT_SECRET,
    OWNER_EMAILS: 'boss@spinhobby.com',
    ALLOWED_ORIGINS: 'http://localhost:5173',
    SQUARE_ACCESS_TOKEN: 'sq-token',
    SQUARE_LOCATION_ID: 'LOC1',
    SQUARE_ENV: 'sandbox',
  });
  delete process.env.SQUARE_SYNC_RETIRE_MAX_RATIO;
  const db = await createDatabase();
  pglite = db.pglite;
  app = await createApp(db.driver);
  http = request(app.getHttpServer());
  owner = await signUp(pglite, 'boss@spinhobby.com');
  // A hand-entered product: Square must never see, change or retire it.
  await seedProduct(pglite, {
    id: 'MANUAL1',
    name: 'Convention Exclusive',
    category: 'Other',
    priceCents: 2000,
    stock: 3,
  });
  await pglite.query(
    "update public.catalog_products set source = 'manual' where square_item_id = 'MANUAL1'",
  );
});

afterAll(async () => {
  delete process.env.SQUARE_SYNC_RETIRE_MAX_RATIO;
  await app?.close();
  await pglite?.close();
});

describe('square catalog sync', () => {
  it('mirrors every page in bulk and treats tracking-off variations as unlimited', async () => {
    const { result, calls } = await run([[A, B], [C]]);
    expect(result).toMatchObject({ products: 3, variations: 4, inventory: 4, retired: 0 });

    expect(
      (
        await pglite.query<any>(
          "select count(*)::int as n from public.catalog_products where square_item_id like 'ITEM_%'",
        )
      ).rows[0].n,
    ).toBe(3);
    expect((await product('ITEM_A')).default_variation_id).toBe('A1');
    const images = await pglite.query<any>(
      "select image_url from public.product_images where square_item_id = 'ITEM_A' order by sort_order",
    );
    expect(images.rows.map((r) => r.image_url)).toEqual([
      'https://sq/img1.jpg',
      'https://sq/img2.jpg',
    ]);

    expect(await stock('A1')).toEqual({ quantity: 4 });
    expect(await stock('A2')).toEqual({ quantity: null }); // tracking off: not "0 in stock"
    const asked = calls
      .filter((c) => c.url.includes('batch-retrieve'))
      .flatMap((c) => c.body.catalog_object_ids);
    expect(asked).not.toContain('A2');

    const quote = await http
      .post('/cart/quote')
      .send({
        items: [{ variationId: 'A2', quantity: 5 }],
        shippingMethod: 'standard',
        country: 'CA',
        province: 'AB',
      })
      .expect(200);
    expect(quote.body.warnings).toEqual([]);
    expect(quote.body.lines[0].quantity).toBe(5);
  });

  it('moves the date of a product, and of its count, only when something changed', async () => {
    const dates = async () =>
      (
        await pglite.query<{ product: string; count: string; synced: string }>(
          `select p.updated_at::text as product, i.updated_at::text as count, p.synced_at::text as synced
             from public.catalog_products p
             join public.inventory_snapshots i on i.square_variation_id = 'B1'
            where p.square_item_id = 'ITEM_B'`,
        )
      ).rows[0];
    await run([[A, B, C]]);
    const before = await dates();
    await run([[A, B, C]]);
    const same = await dates();
    expect(same).toMatchObject({ product: before.product, count: before.count });
    expect(same.synced).not.toBe(before.synced);
    await run([[A, { ...B, name: 'Plush B, large' }, C]]);
    const renamed = await dates();
    expect(renamed.product).not.toBe(before.product);
    expect(renamed.count).toBe(before.count);
    await run([[A, B, C]]);
  });

  it('makes variations that Square dropped unsellable, and keeps updating the rest', async () => {
    await run([[{ ...A, variations: [{ id: 'A1' }] }, B, C]]);
    expect((await variation('A2')).is_sellable).toBe(false);
    expect((await variation('A1')).is_sellable).toBe(true);
    const quote = await http
      .post('/cart/quote')
      .send({
        items: [{ variationId: 'A2', quantity: 1 }],
        shippingMethod: 'standard',
        country: 'CA',
        province: 'AB',
      })
      .expect(200);
    expect(quote.body.warnings).toEqual([expect.objectContaining({ code: 'OUT_OF_STOCK' })]);
  });

  it('keeps the alt text of a photo Square still has, whatever its place', async () => {
    const alts = async () =>
      (
        await pglite.query<any>(
          "select square_image_id as id, alt_text as alt from public.product_images where square_item_id = 'ITEM_A' order by sort_order",
        )
      ).rows;
    await pglite.query(
      "update public.product_images set alt_text = 'A blue plush' where square_image_id = 'IMG1'",
    );
    await run([[{ ...A, images: ['IMG2', 'IMG1'] }, B, C]]);
    expect(await alts()).toEqual([
      { id: 'IMG2', alt: null },
      { id: 'IMG1', alt: 'A blue plush' },
    ]);
    await run([[A, B, C]]);
    expect(await alts()).toEqual([
      { id: 'IMG1', alt: 'A blue plush' },
      { id: 'IMG2', alt: null },
    ]);
  });

  it('gives a photo that was hidden and is shown again its alt text back, and never over newer words', async () => {
    const alt = async () =>
      (
        await pglite.query<any>(
          "select alt_text as alt from public.product_images where square_image_id = 'IMG2'",
        )
      ).rows;
    await run([[{ ...A, images: ['IMG1'] }, B, C]]);
    expect(await alt()).toEqual([]);
    await pglite.query(
      "insert into public.hidden_photos (image_id, square_item_id, alt_text) values ('IMG2', 'ITEM_A', 'The box')",
    );
    await run([[A, B, C]]);
    expect(await alt()).toEqual([{ alt: 'The box' }]);
    // taken away by staff since: it stays away
    await pglite.query(
      "update public.product_images set alt_text = null where square_image_id = 'IMG2'",
    );
    await run([[A, B, C]]);
    expect(await alt()).toEqual([{ alt: null }]);
    await pglite.query("delete from public.hidden_photos where image_id = 'IMG2'");
  });

  it('retires items deleted in Square but never hand-entered ones', async () => {
    const { result } = await run([[{ ...A, variations: [{ id: 'A1' }] }, B]]); // C is gone: 1 of 3 active
    expect(result.retired).toBe(1);
    expect((await product('ITEM_C')).is_active).toBe(false);
    expect((await product('ITEM_A')).is_active).toBe(true);
    expect((await product('MANUAL1')).is_active).toBe(true);
    expect((await http.get('/products?q=Plush%20C')).body.items).toEqual([]);
  });

  it('brings an item back when it reappears in Square', async () => {
    const { result } = await run([[A, B, C]]);
    expect(result.retired).toBe(0);
    expect((await product('ITEM_C')).is_active).toBe(true);
    expect((await variation('A2')).is_sellable).toBe(true);
  });

  it('never retires a product added while the sync was reading', async () => {
    const { result } = await run([[A, B]], () =>
      pglite.query(
        "insert into public.catalog_products (square_item_id, name) values ('ITEM_NEW', 'Plush New') on conflict do nothing",
      ),
    );
    expect(result.retired).toBe(1); // C really is gone
    expect((await product('ITEM_C')).is_active).toBe(false);
    expect((await product('ITEM_NEW')).is_active).toBe(true);
    await pglite.query("delete from public.catalog_products where square_item_id = 'ITEM_NEW'");
    await run([[A, B, C]]);
  });

  it('keeps an item archived in Square, off the shop, until it is unarchived there', async () => {
    const { result } = await run([[A, B, { ...C, archived: true }]]);
    expect(result.retired).toBe(0);
    expect(await product('ITEM_C')).toMatchObject({ is_active: true, is_visible: false });
    expect((await http.get('/products?ids=ITEM_C')).body.items).toEqual([]);
    await run([[A, B, { ...C, archived: false }]]);
    expect(await product('ITEM_C')).toMatchObject({ is_active: true, is_visible: true });
  });

  it('refuses to retire most of the catalog from one suspicious read', async () => {
    const { result } = await run([[A]]); // would retire B and C: 2 of 3
    expect(result.retired).toBe(0);
    expect((await product('ITEM_B')).is_active).toBe(true);
    expect((await product('ITEM_C')).is_active).toBe(true);

    process.env.SQUARE_SYNC_RETIRE_MAX_RATIO = '1'; // the owner really did delete them
    try {
      expect((await run([[A]])).result.retired).toBe(2);
    } finally {
      delete process.env.SQUARE_SYNC_RETIRE_MAX_RATIO;
    }
    expect((await product('ITEM_B')).is_active).toBe(false);
  });

  it('never retires anything when Square returns no items', async () => {
    process.env.SQUARE_SYNC_RETIRE_MAX_RATIO = '1';
    try {
      expect((await run([[]])).result.retired).toBe(0);
    } finally {
      delete process.env.SQUARE_SYNC_RETIRE_MAX_RATIO;
    }
    expect((await product('ITEM_A')).is_active).toBe(true);
  });
});

describe('Square readiness checklist', () => {
  it('reports real values: connection, sync, webhook, live mode and 3-D Secure', async () => {
    const res = await http
      .get('/admin/square/readiness')
      .set('Authorization', owner.auth)
      .expect(200);
    expect(res.body.readiness).toMatchObject({
      appAndLocationConnected: true,
      catalogAndInventorySyncing: true, // the earlier tests synced
      webhookKeySet: false, // not set in this test environment
      liveMode: false, // these tests run against the sandbox
      threeDSecureEnabled: true,
    });
    expect(res.body.readiness).not.toHaveProperty('applePayDomainVerified');
  });
});

describe('items the cashier hides from the website', () => {
  const oneOff: CatalogItem = {
    id: 'ITEM_H',
    name: 'Convention one-off',
    categories: [CASHIER_CATEGORY_ID],
    variations: [{ id: 'H1' }],
  };
  const storefrontIds = async () =>
    (await http.get('/products?ids=ITEM_C,ITEM_H')).body.items.map((p: any) => p.id);

  it('keeps them out of the storefront, and shows them in the admin as hidden', async () => {
    process.env.SQUARE_SYNC_RETIRE_MAX_RATIO = '0'; // this test is about visibility; nothing may retire
    try {
      await run([[oneOff, C]]);
    } finally {
      delete process.env.SQUARE_SYNC_RETIRE_MAX_RATIO;
    }
    expect(await product('ITEM_H')).toMatchObject({ is_active: true, is_visible: false });
    expect(await product('ITEM_C')).toMatchObject({ is_active: true, is_visible: true });
    expect(await storefrontIds()).toEqual(['ITEM_C']);

    const admin = await http
      .get('/admin/catalog?q=Convention%20one-off')
      .set('Authorization', owner.auth)
      .expect(200);
    expect(admin.body.items.map((p: any) => [p.id, p.state])).toEqual([['ITEM_H', 'hidden']]);
  });

  it('publishes the item once the cashier marker is removed in Square', async () => {
    process.env.SQUARE_SYNC_RETIRE_MAX_RATIO = '0';
    try {
      await run([[{ ...oneOff, categories: ['CAT1'] }, C]]);
    } finally {
      delete process.env.SQUARE_SYNC_RETIRE_MAX_RATIO;
    }
    expect(await product('ITEM_H')).toMatchObject({ is_visible: true });
    expect((await storefrontIds()).sort()).toEqual(['ITEM_C', 'ITEM_H']);
  });
});

describe('a product seen for the first time gets a shop category', () => {
  const categoryOf = async (id: string) =>
    (
      await pglite.query<any>(
        `select sc.name from public.product_metadata m join public.store_categories sc on sc.id = m.category_id
          where m.square_item_id = $1`,
        [id],
      )
    ).rows[0]?.name ?? null;
  const quiet = async (items: CatalogItem[]) => {
    process.env.SQUARE_SYNC_RETIRE_MAX_RATIO = '0'; // this test is about categories; nothing may retire
    try {
      await run([items]);
    } finally {
      delete process.env.SQUARE_SYNC_RETIRE_MAX_RATIO;
    }
  };
  const figure: CatalogItem = {
    id: 'ITEM_F',
    name: '[Figure] One Piece <Zoro>',
    categories: [],
    variations: [{ id: 'F1' }],
  };
  const plush: CatalogItem = { id: 'ITEM_P', name: 'Nezuko', variations: [{ id: 'P1' }] }; // Square category "Plushies"
  const unknown: CatalogItem = {
    id: 'ITEM_U',
    name: 'Chopper',
    categories: [],
    variations: [{ id: 'U1' }],
  };

  it('files it by its name and Square category, in the categories the shop has', async () => {
    await pglite.query(
      "insert into public.store_categories (name, sort_order) values ('Figures', 0), ('Plushies', 1), ('Keychains', 2)",
    );
    await quiet([C, figure, plush, unknown]);
    expect(await categoryOf('ITEM_F')).toBe('Figures');
    expect(await categoryOf('ITEM_P')).toBe('Plushies');
    expect(await categoryOf('ITEM_U')).toBeNull(); // nothing in the name says what it is: left for a person
    // a product that was already here stays as it was, for a person to sort
    expect(await categoryOf('ITEM_C')).toBeNull();
  });

  it('never moves a product again, whatever a person did with it since', async () => {
    await pglite.query(
      `update public.product_metadata set category_id = (select id from public.store_categories where name = 'Keychains')
        where square_item_id = 'ITEM_F'`,
    );
    await pglite.query(
      "update public.product_metadata set category_id = null where square_item_id = 'ITEM_P'",
    );
    await quiet([C, figure, plush, unknown]);
    expect(await categoryOf('ITEM_F')).toBe('Keychains');
    expect(await categoryOf('ITEM_P')).toBeNull();
  });
});
