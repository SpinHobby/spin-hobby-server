import { afterAll, describe, expect, it, vi } from 'vitest';
import { CASHIER_CATEGORY_ID } from '../../src/config/square.config.js';
import { SquareCatalogClient } from '../../src/integrations/square/square-catalog.client.js';
import { newHoldToken } from '../../src/modules/orders/own-hold.js';
import { OrdersService } from '../../src/modules/orders/orders.service.js';
import { mockFetch } from '../support/harness.js';
import { address, future, startShop } from '../support/shop.js';

const shop = await startShop();
afterAll(shop.close);
const { http, pglite, owner, staff, shopper } = shop;
const square = shop.app.get(SquareCatalogClient);

const OUR_PHOTO = (name: string) =>
  `https://proj.supabase.co/storage/v1/object/public/product-images/products/2026-10/${name}.webp`;
const SQUARE_PHOTO =
  'https://items-images-sandbox.s3.us-west-2.amazonaws.com/files/new/original.jpeg';

const as = (who: { auth: string }) => ({ Authorization: who.auth });
const catalogItem = async (query: string) =>
  (
    await http
      .get(`/admin/catalog?q=${encodeURIComponent(query)}`)
      .set(as(staff))
      .expect(200)
  ).body.items[0];
const onShop = async (id: string) =>
  (await http.get(`/products?ids=${encodeURIComponent(id)}`)).body.items.map(
    (p: { id: string }) => p.id,
  );

async function createLocal(name: string, extra: Record<string, unknown> = {}) {
  const res = await http
    .post('/admin/products')
    .set(as(staff))
    .send({
      name,
      category: 'Figures',
      description: 'Hand made',
      priceCents: 4200,
      stockCount: 3,
      series: 'Test Series',
      janCode: `49${Math.floor(Math.random() * 1e11)}`,
      imageUrls: [OUR_PHOTO(`${name}-1`), OUR_PHOTO(`${name}-2`)],
      ...extra,
    })
    .expect(200);
  return res.body.product.id as string;
}

describe('hide and show', () => {
  it('hides and shows a product kept in our own database', async () => {
    const id = await createLocal('Local hide test');
    expect(await onShop(id)).toEqual([id]);

    const hidden = await http
      .put(`/admin/products/${id}/visibility`)
      .set(as(staff))
      .send({ visible: false })
      .expect(200);
    expect(hidden.body).toEqual({ success: true, visible: false });
    expect(await onShop(id)).toEqual([]);
    expect(await catalogItem('Local hide test')).toMatchObject({
      state: 'hidden',
      isVisible: false,
      source: 'manual',
    });
    // It is hidden, not deleted: the product and its photos are still in the database.
    expect(await catalogItem('Local hide test')).toMatchObject({ photoSource: 'storage' });

    await http
      .put(`/admin/products/${id}/visibility`)
      .set(as(staff))
      .send({ visible: true })
      .expect(200);
    expect(await onShop(id)).toEqual([id]);
  });

  it('showing a product also clears the older "hidden" availability setting', async () => {
    const id = await createLocal('Local availability test');
    await http
      .patch(`/admin/products/${id}`)
      .set(as(staff))
      .send({ availability: 'hidden' })
      .expect(200);
    expect(await onShop(id)).toEqual([]);
    await http
      .put(`/admin/products/${id}/visibility`)
      .set(as(staff))
      .send({ visible: true })
      .expect(200);
    expect(await onShop(id)).toEqual([id]);
  });

  it('hides a Square product in Square too, and keeps our database in step', async () => {
    const setHidden = vi
      .spyOn(square, 'setItemHidden')
      .mockResolvedValue(['CAT1', CASHIER_CATEGORY_ID]);
    try {
      await http
        .put('/admin/products/CHB1/visibility')
        .set(as(staff))
        .send({ visible: false })
        .expect(200);
      expect(setHidden).toHaveBeenLastCalledWith('CHB1', true);
      expect(await onShop('CHB1')).toEqual([]);
      const row = await pglite.query<{ is_visible: boolean; category_ids: string[] }>(
        "select is_visible, category_ids from public.catalog_products where square_item_id = 'CHB1'",
      );
      expect(row.rows[0]).toEqual({
        is_visible: false,
        category_ids: ['CAT1', CASHIER_CATEGORY_ID],
      });
      expect(await catalogItem('Chibi Figure')).toMatchObject({ state: 'hidden' });

      setHidden.mockResolvedValue(['CAT1']);
      await http
        .put('/admin/products/CHB1/visibility')
        .set(as(staff))
        .send({ visible: true })
        .expect(200);
      expect(setHidden).toHaveBeenLastCalledWith('CHB1', false);
      expect(await onShop('CHB1')).toEqual(['CHB1']);
    } finally {
      setHidden.mockRestore();
    }
  });

  it('leaves our database alone and says why when Square refuses', async () => {
    const setHidden = vi
      .spyOn(square, 'setItemHidden')
      .mockRejectedValue(new Error('Version mismatch.'));
    try {
      const res = await http
        .put('/admin/products/PRZ1/visibility')
        .set(as(staff))
        .send({ visible: false })
        .expect(502);
      expect(res.body.error).toBe('Square said: Version mismatch.');
      expect(await onShop('PRZ1')).toEqual(['PRZ1']); // unchanged
    } finally {
      setHidden.mockRestore();
    }
  });

  it('checks who is asking and what was asked', async () => {
    await http.put('/admin/products/PRZ1/visibility').send({ visible: false }).expect(401);
    await http
      .put('/admin/products/PRZ1/visibility')
      .set(as(shopper))
      .send({ visible: false })
      .expect(403);
    await http
      .put('/admin/products/PRZ1/visibility')
      .set(as(staff))
      .send({ visible: 'no' })
      .expect(400);
    await http
      .put('/admin/products/NOPE/visibility')
      .set(as(staff))
      .send({ visible: true })
      .expect(404, {
        success: false,
        error: 'Product not found.',
      });
  });
});

describe('move a product into Square', () => {
  /** Stands in for Square: what the sync reads back for the new item, plus the photo files and the storage delete. */
  const fakes = (copy: { name?: string; hidden?: boolean; track?: boolean } = {}) =>
    mockFetch({
      'https://proj.supabase.co/storage/v1/object/public/product-images/': () =>
        new Response(Buffer.from('not-really-a-photo'), {
          headers: { 'content-type': 'image/webp' },
        }),
      'https://proj.supabase.co/storage/v1/object/product-images': () => [],
      '/v2/catalog/batch-retrieve': (init) => {
        const ids = (JSON.parse(String(init?.body)).object_ids ?? []) as string[];
        if (ids.includes('SQ_NEW'))
          return {
            objects: [
              {
                id: 'SQ_NEW',
                type: 'ITEM',
                updated_at: '2026-10-08T00:00:00Z',
                item_data: {
                  name: copy.name ?? 'Moved product',
                  description: 'Hand made',
                  categories: [
                    { id: 'SQCAT' },
                    ...(copy.hidden ? [{ id: CASHIER_CATEGORY_ID }] : []),
                  ],
                  image_ids: ['SQ_IMG', 'SQ_IMG2'],
                  variations: [
                    {
                      id: 'SQ_NEW_V',
                      type: 'ITEM_VARIATION',
                      item_variation_data: {
                        name: 'Regular',
                        price_money: { amount: 4200 },
                        ...(copy.track === undefined ? {} : { track_inventory: copy.track }),
                      },
                    },
                  ],
                },
              },
            ],
          };
        return {
          objects: ids.map((id) => ({ id, type: 'IMAGE', image_data: { url: SQUARE_PHOTO } })),
        };
      },
      '/v2/catalog/search': () => ({
        objects: [{ id: 'SQCAT', type: 'CATEGORY', category_data: { name: 'Figures' } }],
      }),
      '/v2/inventory/counts/batch-retrieve': () => ({
        counts: [{ catalog_object_id: 'SQ_NEW_V', quantity: '3' }],
      }),
    });

  /** Square's side of the move: what the cashier-tool client would do, without a network. */
  const squareSpies = (photosSaved?: (count: number) => number) => ({
    category: vi.spyOn(square, 'getOrCreateCategoryId').mockResolvedValue('SQCAT'),
    create: vi.spyOn(square, 'createLocationItem').mockResolvedValue({
      id: 'SQ_NEW',
      item_data: { variations: [{ id: 'SQ_NEW_V' }] },
    }),
    read: vi.spyOn(square, 'getItem').mockResolvedValue({
      item: {
        type: 'ITEM',
        id: 'SQ_NEW',
        itemData: { imageIds: [], variations: [{ id: 'SQ_NEW_V' }] },
      },
      relatedObjects: [],
    } as never),
    photos: vi
      .spyOn(square, 'attachPhotos')
      .mockImplementation((_id, _name, buffers) =>
        Promise.resolve(photosSaved ? photosSaved(buffers.length) : buffers.length),
      ),
    stock: vi.spyOn(square, 'setInitialInventoryCount').mockResolvedValue(null),
    remove: vi.spyOn(square, 'deleteItem').mockResolvedValue(undefined),
  });

  it('creates it in Square, carries our extras over, retires the old row and frees the photos', async () => {
    const id = await createLocal('Moved product');
    await http.post('/wishlist').set(as(shopper)).send({ squareItemId: id }).expect(200);
    await pglite.query(
      "insert into public.notes (user_id, product_id, body) values ($1, $2, 'For Aki')",
      [shopper.id, id],
    );
    await http
      .post('/alerts')
      .send({ email: 'wait@example.com', variationId: `${id}-v` })
      .expect(200);
    await pglite.query(
      "update public.product_images set alt_text = 'The back of the box' where square_item_id = $1 and sort_order = 1",
      [id],
    );
    // one of it is kept for a shopper who asked for it (orders/item-holds.ts)
    const { token, hash } = newHoldToken();
    await pglite.query(
      `with asked as (insert into public.item_requests (square_item_id, product_name, email, status)
                      values ('GONE', 'Sold one', 'kept@example.com', 'found') returning id)
       insert into public.item_holds (request_id, square_variation_id, email, token_hash, expires_at)
       select id, $1, 'kept@example.com', $2, now() + interval '1 day' from asked`,
      [`${id}-v`, hash],
    );
    const addedBefore = (await catalogItem('Moved product')).createdAt;
    const spies = squareSpies();
    const net = fakes();
    try {
      const res = await http
        .post(`/admin/products/${id}/transfer-to-square`)
        .set(as(owner))
        .expect(200);
      expect(res.body).toMatchObject({
        success: true,
        id: 'SQ_NEW',
        photosMoved: 2,
        alreadyMoved: false,
      });

      // Square got the product, its category, both photos and the starting stock.
      expect(spies.create).toHaveBeenCalledWith({
        name: 'Moved product',
        description: 'Hand made',
        price: 4200,
        hidden: false,
        categoryId: 'SQCAT',
      });
      expect(spies.photos).toHaveBeenCalledWith(
        'SQ_NEW',
        'Moved product',
        [expect.any(Buffer), expect.any(Buffer)],
        3072,
      );
      expect(spies.stock).toHaveBeenCalledWith('SQ_NEW_V', 3);

      // The new product is a normal Square-mirrored one, with its photo now in Square.
      expect(await catalogItem('Moved product')).toMatchObject({
        id: 'SQ_NEW',
        source: 'square',
        photoSource: 'square',
        series: 'Test Series',
        stockCount: 3,
        createdAt: addedBefore, // it keeps the date it was first added here, not the day it moved
        state: expect.stringMatching(/^(in|low)$/),
      });
      expect(await onShop('SQ_NEW')).toEqual(['SQ_NEW']);

      // The old hand-entered row is gone, with its photos and variation, so the product exists once.
      for (const table of ['catalog_products', 'catalog_variations', 'product_images']) {
        const left = await pglite.query(
          `select count(*)::int as n from public.${table} where square_item_id = $1`,
          [id],
        );
        expect(left.rows[0]).toEqual({ n: 0 });
      }
      expect(await onShop(id)).toEqual([]);
      const listed = await http.get('/admin/catalog?q=Moved%20product').set(as(staff)).expect(200);
      expect(listed.body.items.map((i: { id: string }) => i.id)).toEqual(['SQ_NEW']);
      const deletes = net.calls.filter((c) => c.url.endsWith('/storage/v1/object/product-images'));
      expect(deletes).toHaveLength(1);
      expect(deletes[0].body.prefixes).toEqual([
        'products/2026-10/Moved product-1.webp',
        'products/2026-10/Moved product-2.webp',
      ]);

      // Each photo kept its alt text.
      const alts = await pglite.query(
        "select alt_text from public.product_images where square_item_id = 'SQ_NEW' order by sort_order",
      );
      expect(alts.rows).toEqual([{ alt_text: null }, { alt_text: 'The back of the box' }]);

      // Series/JAN, the wishlist entry and the waiting restock alert moved to the Square product.
      const meta = await pglite.query(
        "select series from public.product_metadata where square_item_id = 'SQ_NEW'",
      );
      expect(meta.rows[0]).toEqual({ series: 'Test Series' });
      const wished = await pglite.query(
        "select count(*)::int as n from public.wishlist_items where square_item_id = 'SQ_NEW'",
      );
      expect(wished.rows[0]).toEqual({ n: 1 });
      const note = await http.get('/notes?productId=SQ_NEW').set(as(shopper)).expect(200);
      expect(note.body.note).toMatchObject({ productId: 'SQ_NEW', body: 'For Aki' });
      const alert = await pglite.query(
        "select square_variation_id from public.stock_alerts where email = 'wait@example.com'",
      );
      expect(alert.rows[0]).toEqual({ square_variation_id: 'SQ_NEW_V' });
      vi.stubEnv('ITEM_HOLDS', 'on');
      const kept = await http
        .post('/cart/kept')
        .send({ tokens: [token] })
        .expect(200);
      vi.unstubAllEnvs();
      expect(kept.body.items).toMatchObject([
        { productId: 'SQ_NEW', variationId: 'SQ_NEW_V', available: true },
      ]);

      // Past orders keep the old ids: where the product went is kept after the old row is gone.
      const moved = await pglite.query(
        'select old_variation_id, square_item_id, square_variation_id, stock_tracked from public.moved_products where old_item_id = $1',
        [id],
      );
      expect(moved.rows).toEqual([
        {
          old_variation_id: `${id}-v`,
          square_item_id: 'SQ_NEW',
          square_variation_id: 'SQ_NEW_V',
          stock_tracked: true,
        },
      ]);

      // Doing it again finds nothing to move and never touches Square again.
      spies.create.mockClear();
      spies.stock.mockClear();
      await http.post(`/admin/products/${id}/transfer-to-square`).set(as(owner)).expect(404);
      expect(spies.create).not.toHaveBeenCalled();
      expect(spies.stock).not.toHaveBeenCalled();
    } finally {
      net.restore();
      Object.values(spies).forEach((s) => s.mockRestore());
    }
  });

  it('keeps a hidden product hidden in Square', async () => {
    const id = await createLocal('Hidden mover');
    await http
      .put(`/admin/products/${id}/visibility`)
      .set(as(staff))
      .send({ visible: false })
      .expect(200);
    const spies = squareSpies();
    const net = fakes({ name: 'Hidden mover', hidden: true });
    try {
      await http.post(`/admin/products/${id}/transfer-to-square`).set(as(owner)).expect(200);
      expect(spies.create).toHaveBeenCalledWith(expect.objectContaining({ hidden: true }));
    } finally {
      net.restore();
      Object.values(spies).forEach((s) => s.mockRestore());
    }
  });

  it('keeps a product whose stock is not tracked that way, and never retires it for one Square counts', async () => {
    const id = await createLocal('Endless mover', { stockCount: null });
    const spies = squareSpies();
    try {
      let net = fakes({ name: 'Endless mover' }); // Square counts this copy
      try {
        const failed = await http
          .post(`/admin/products/${id}/transfer-to-square`)
          .set(as(owner))
          .expect(502);
        expect(failed.body.error).toMatch(/the stock differs/);
        await expectUntouched(id, net);
      } finally {
        net.restore();
      }
      net = fakes({ name: 'Endless mover', track: false });
      try {
        await http.post(`/admin/products/${id}/transfer-to-square`).set(as(owner)).expect(200);
      } finally {
        net.restore();
      }
      expect(spies.create).toHaveBeenLastCalledWith(
        expect.objectContaining({ trackInventory: false }),
      );
      expect(spies.stock).not.toHaveBeenCalled();
      expect(await catalogItem('Endless mover')).toMatchObject({
        id: 'SQ_NEW',
        stockCount: null,
        state: 'in',
      });
    } finally {
      Object.values(spies).forEach((s) => s.mockRestore());
    }
  });

  /** The product is exactly as it was: still ours, still active, photos in place, nothing sent to storage deletion. */
  const expectUntouched = async (id: string, net: ReturnType<typeof fakes>) => {
    const state = await pglite.query(
      'select is_active, replaced_by from public.catalog_products where square_item_id = $1',
      [id],
    );
    expect(state.rows[0]).toEqual({ is_active: true, replaced_by: null });
    const photos = await pglite.query(
      'select count(*)::int as n from public.product_images where square_item_id = $1',
      [id],
    );
    expect(photos.rows[0]).toEqual({ n: 2 });
    expect(net.calls.some((c) => c.url.endsWith('/storage/v1/object/product-images'))).toBe(false);
    const copy = await pglite.query(
      "select count(*)::int as n from public.catalog_products where square_item_id = 'SQ_NEW'",
    );
    expect(copy.rows[0]).toEqual({ n: 0 }); // no leftover mirror of the Square copy
  };

  it('undoes the move when Square does not accept every photo, and can be tried again', async () => {
    const id = await createLocal('Flaky mover');
    const spies = squareSpies((count) => count - 1); // Square keeps one photo fewer than we sent
    const net = fakes({ name: 'Flaky mover' });
    try {
      const failed = await http
        .post(`/admin/products/${id}/transfer-to-square`)
        .set(as(owner))
        .expect(502);
      expect(failed.body.error).toMatch(/accepted only 1 of 2 photos/);
      expect(failed.body.error).toMatch(/The move was undone/);
      expect(spies.remove).toHaveBeenCalledWith('SQ_NEW'); // the copy is taken out of Square again
      await expectUntouched(id, net);

      // Trying again starts clean: a new copy is made and this time everything arrives.
      spies.photos.mockImplementation((_i, _n, buffers) => Promise.resolve(buffers.length));
      await http.post(`/admin/products/${id}/transfer-to-square`).set(as(owner)).expect(200);
      expect(spies.create).toHaveBeenCalledTimes(2);
      expect(
        net.calls.filter((c) => c.url.endsWith('/storage/v1/object/product-images')),
      ).toHaveLength(1);
    } finally {
      net.restore();
      Object.values(spies).forEach((s) => s.mockRestore());
    }
  });

  it('checks the Square copy before deleting anything, and undoes the move if it does not match', async () => {
    // The pretend Square copy is always called "Moved product", so a product with another name cannot match it.
    const id = await createLocal('Mismatch mover');
    const spies = squareSpies();
    const net = fakes();
    try {
      const failed = await http
        .post(`/admin/products/${id}/transfer-to-square`)
        .set(as(owner))
        .expect(502);
      expect(failed.body.error).toMatch(/did not match \(the name differs\)/);
      expect(failed.body.error).toMatch(/The move was undone/);
      expect(spies.remove).toHaveBeenCalledWith('SQ_NEW');
      await expectUntouched(id, net);
      // It stays in our shop and the list shows it once, as ours.
      expect(await catalogItem('Mismatch mover')).toMatchObject({
        id,
        source: 'manual',
        isActive: true,
      });
    } finally {
      net.restore();
      Object.values(spies).forEach((s) => s.mockRestore());
    }
  });

  it('keeps a note of the Square copy when it cannot be removed, and reuses it on the next try', async () => {
    const id = await createLocal('Stubborn mover');
    const spies = squareSpies((count) => count - 1);
    spies.remove.mockRejectedValue(new Error('Square is down'));
    const net = fakes({ name: 'Stubborn mover' });
    try {
      const failed = await http
        .post(`/admin/products/${id}/transfer-to-square`)
        .set(as(owner))
        .expect(502);
      expect(failed.body.error).toMatch(/could not be removed automatically/);
      const state = await pglite.query(
        'select is_active, replaced_by from public.catalog_products where square_item_id = $1',
        [id],
      );
      expect(state.rows[0]).toEqual({ is_active: true, replaced_by: 'SQ_NEW' });

      spies.photos.mockImplementation((_i, _n, buffers) => Promise.resolve(buffers.length));
      await http.post(`/admin/products/${id}/transfer-to-square`).set(as(owner)).expect(200);
      expect(spies.create).toHaveBeenCalledTimes(1); // never a second copy
    } finally {
      net.restore();
      Object.values(spies).forEach((s) => s.mockRestore());
    }
  });

  /** A checkout for one unit, as a shopper's browser sends it. */
  const checkout = (variationId: string) =>
    http.post('/checkout/intent').send({
      quote: {
        items: [{ variationId, quantity: 1 }],
        shippingMethod: 'standard',
        country: 'CA',
        province: 'AB',
      },
      email: 'fan@example.com',
      billing: address,
      shipping: address,
    });
  /** The same with PayPal faked, left unpaid: returns the order's number. */
  const openCheckout = async (variationId: string) => {
    const paypal = mockFetch({
      '/v1/oauth2/token': () => ({ access_token: 'tok' }),
      '/v2/checkout/orders': () => ({ id: `PP-${Math.random()}` }),
    });
    try {
      return (await checkout(variationId).expect(200)).body.orderId as number;
    } finally {
      paypal.restore();
    }
  };
  const sellable = async (id: string) =>
    (
      await pglite.query<{ is_sellable: boolean }>(
        'select is_sellable from public.catalog_variations where square_item_id = $1',
        [id],
      )
    ).rows[0].is_sellable;
  const stockOf = async (id: string) =>
    (
      await pglite.query<{ quantity: number }>(
        'select quantity from public.inventory_snapshots where square_variation_id = $1',
        [`${id}-v`],
      )
    ).rows[0].quantity;

  it('waits for an open checkout: nothing is made in Square until it has ended', async () => {
    await pglite.query("delete from public.catalog_products where square_item_id = 'SQ_NEW'"); // an earlier test's move
    const id = await createLocal('Checkout mover');
    const orderId = await openCheckout(`${id}-v`);
    const spies = squareSpies();
    const net = fakes({ name: 'Checkout mover' });
    try {
      const refused = await http
        .post(`/admin/products/${id}/transfer-to-square`)
        .set(as(owner))
        .expect(409);
      expect(refused.body).toMatchObject({
        code: 'OPEN_CHECKOUT',
        error:
          'Someone is checking out with this product right now. Try again in about 30 minutes.',
      });
      expect(spies.create).not.toHaveBeenCalled();
      await expectUntouched(id, net);
      expect(await sellable(id)).toBe(true);

      // a move cut short by a restart left it off sale: being refused now puts it back
      await pglite.query(
        'update public.catalog_variations set is_sellable = false where square_item_id = $1',
        [id],
      );
      await http.post(`/admin/products/${id}/transfer-to-square`).set(as(owner)).expect(409);
      expect(await sellable(id)).toBe(true);

      // once that checkout has ended (here: let go by staff) the product moves, from the off-sale state too
      await http.post(`/admin/orders/${orderId}/cancel`).set(as(staff)).send({}).expect(200);
      await pglite.query(
        'update public.catalog_variations set is_sellable = false where square_item_id = $1',
        [id],
      );
      await http.post(`/admin/products/${id}/transfer-to-square`).set(as(owner)).expect(200);
      expect(spies.stock).toHaveBeenLastCalledWith('SQ_NEW_V', 3);
    } finally {
      net.restore();
      Object.values(spies).forEach((s) => s.mockRestore());
    }
  });

  it('can’t be bought while it moves, and a stock change meanwhile undoes the move', async () => {
    const id = await createLocal('Busy mover');
    const spies = squareSpies();
    const net = fakes({ name: 'Busy mover' });
    let during: { status: number; body: { code?: string } } | undefined;
    spies.photos.mockImplementation(async (_id, _name, buffers) => {
      during = await checkout(`${id}-v`);
      await pglite.query(
        'update public.inventory_snapshots set quantity = 0 where square_variation_id = $1',
        [`${id}-v`],
      );
      return buffers.length;
    });
    try {
      const failed = await http
        .post(`/admin/products/${id}/transfer-to-square`)
        .set(as(owner))
        .expect(409);
      expect(during).toMatchObject({ status: 409, body: { code: 'CART_CHANGED' } });
      expect(failed.body.error).toMatch(/stock changed while the product was being moved/);
      expect(failed.body.error).toMatch(/The move was undone/);
      expect(spies.remove).toHaveBeenCalledWith('SQ_NEW');
      await expectUntouched(id, net);
      expect(await stockOf(id)).toBe(0); // the sale stands
      expect(await sellable(id)).toBe(true); // sold out, as any other product is
    } finally {
      net.restore();
      Object.values(spies).forEach((s) => s.mockRestore());
    }
  });

  it('a checkout found open at the last step undoes the move', async () => {
    const id = await createLocal('Late checkout mover');
    const orderId = await openCheckout(`${id}-v`);
    await pglite.query("update public.orders set status = 'cancelled' where id = $1", [orderId]);
    const spies = squareSpies();
    const net = fakes({ name: 'Late checkout mover' });
    spies.photos.mockImplementation(async (_id, _name, buffers) => {
      await pglite.query("update public.orders set status = 'pending' where id = $1", [orderId]);
      return buffers.length;
    });
    try {
      const failed = await http
        .post(`/admin/products/${id}/transfer-to-square`)
        .set(as(owner))
        .expect(409);
      expect(failed.body.code).toBe('OPEN_CHECKOUT');
      await expectUntouched(id, net);
      expect(await sellable(id)).toBe(true);
    } finally {
      net.restore();
      Object.values(spies).forEach((s) => s.mockRestore());
    }
  });

  /** One unit bought on pre-order and paid, of a hand-entered product that has arrived since. Returns the order's number. */
  const paidPreorder = async (id: string) => {
    const set = (availability: string) =>
      http
        .patch(`/admin/products/${id}`)
        .set(as(staff))
        .send({ availability, order_by_date: future(20).slice(0, 10) })
        .expect(200);
    await set('preorder');
    const orderId = await openCheckout(`${id}-v`);
    await shop.app.get(OrdersService).markPaid(orderId, `PAY-${orderId}`, null, { source: 'test' });
    await set('auto');
    const { rows } = await pglite.query<{ status: string }>(
      'select status from public.orders where id = $1',
      [orderId],
    );
    expect(rows[0].status).toBe('preorder_reserved');
    return orderId;
  };

  it('waits for paid pre-orders: nothing is made in Square until they have shipped', async () => {
    await pglite.query("delete from public.catalog_products where square_item_id = 'SQ_NEW'"); // an earlier test's move
    const id = await createLocal('Pre-order mover', { stockCount: 4 });
    const orderId = await paidPreorder(id);
    const spies = squareSpies();
    const net = fakes({ name: 'Pre-order mover' });
    try {
      const refused = await http
        .post(`/admin/products/${id}/transfer-to-square`)
        .set(as(owner))
        .expect(409);
      expect(refused.body).toMatchObject({
        code: 'PREORDERS_TO_SHIP',
        error: `This product has a paid pre-order still to ship (order #${orderId}), and its units are kept for it here. Ship or refund it first, then move the product.`,
      });
      expect(spies.create).not.toHaveBeenCalled();
      await expectUntouched(id, net);
      expect(await sellable(id)).toBe(true);
      expect(await stockOf(id)).toBe(4);

      await http
        .post(`/admin/orders/${orderId}/ship`)
        .set(as(staff))
        .send({ carrier: 'Canada Post', trackingNumber: 'T1' })
        .expect(200);
      await http.post(`/admin/products/${id}/transfer-to-square`).set(as(owner)).expect(200);
      expect(spies.stock).toHaveBeenLastCalledWith('SQ_NEW_V', 3); // the unit sent is not given to Square
    } finally {
      net.restore();
      Object.values(spies).forEach((s) => s.mockRestore());
    }
  });

  it('a pre-order found paid at the last step undoes the move', async () => {
    await pglite.query("delete from public.catalog_products where square_item_id = 'SQ_NEW'");
    const id = await createLocal('Late pre-order mover');
    const orderId = await paidPreorder(id);
    const setStatus = (status: string) =>
      pglite.query('update public.orders set status = $2 where id = $1', [orderId, status]);
    await setStatus('cancelled');
    const spies = squareSpies();
    const net = fakes({ name: 'Late pre-order mover' });
    spies.photos.mockImplementation(async (_id, _name, buffers) => {
      await setStatus('preorder_reserved');
      return buffers.length;
    });
    try {
      const failed = await http
        .post(`/admin/products/${id}/transfer-to-square`)
        .set(as(owner))
        .expect(409);
      expect(failed.body.code).toBe('PREORDERS_TO_SHIP');
      expect(failed.body.error).toMatch(/The move was undone/);
      expect(spies.remove).toHaveBeenCalledWith('SQ_NEW');
      await expectUntouched(id, net);
      expect(await sellable(id)).toBe(true);
    } finally {
      net.restore();
      Object.values(spies).forEach((s) => s.mockRestore());
    }
  });

  it('a payment that arrives for a cancelled pre-order after the move tells staff which units Square still counts', async () => {
    await pglite.query("delete from public.catalog_products where square_item_id = 'SQ_NEW'");
    const id = await createLocal('Moved meanwhile');
    await http
      .patch(`/admin/products/${id}`)
      .set(as(staff))
      .send({ availability: 'preorder', order_by_date: future(20).slice(0, 10) })
      .expect(200);
    const orderId = await openCheckout(`${id}-v`);
    await pglite.query("update public.orders set status = 'cancelled' where id = $1", [orderId]);
    const spies = squareSpies();
    const net = fakes({ name: 'Moved meanwhile' });
    try {
      await http.post(`/admin/products/${id}/transfer-to-square`).set(as(owner)).expect(200);
    } finally {
      net.restore();
      Object.values(spies).forEach((s) => s.mockRestore());
    }
    const mail = mockFetch({ 'api.resend.com': () => ({ id: 'mail' }) });
    try {
      await shop.app
        .get(OrdersService)
        .markPaid(orderId, `PAY-${orderId}`, null, { source: 'test' });
      const alert = () =>
        mail.calls
          .map((c) => c.body as { subject: string; html: string })
          .find((m) => m.subject.includes(`order #${orderId} needs a decision`));
      await vi.waitFor(() => expect(alert()).toBeTruthy(), { timeout: 10_000 });
      expect(alert()?.html).toContain("Square's count does not know about this order.");
      expect(alert()?.html).toContain('1 × Moved meanwhile');
    } finally {
      mail.restore();
    }
    const { rows } = await pglite.query<{ data: unknown }>(
      "select data from public.order_events where order_id = $1 and event_type = 'paid_after_cancel'",
      [orderId],
    );
    expect(rows).toHaveLength(1);
    expect(rows[0].data).toMatchObject({
      in_square_now: [{ name: 'Moved meanwhile', quantity: 1 }],
    });
  });

  it('is back on sale after any failed move, whether or not Square let go of its copy', async () => {
    const id = await createLocal('Failing mover');
    const spies = squareSpies((count) => count - 1);
    const net = fakes({ name: 'Failing mover' });
    try {
      spies.create.mockRejectedValueOnce(new Error('Square is down'));
      await http.post(`/admin/products/${id}/transfer-to-square`).set(as(owner)).expect(502);
      expect(await sellable(id)).toBe(true);

      spies.remove.mockRejectedValueOnce(new Error('Square is down'));
      await http.post(`/admin/products/${id}/transfer-to-square`).set(as(owner)).expect(502);
      expect(await sellable(id)).toBe(true);
    } finally {
      net.restore();
    }
    // it can be bought again, and moved once that checkout has ended
    const orderId = await openCheckout(`${id}-v`);
    await http.post(`/admin/orders/${orderId}/cancel`).set(as(staff)).send({}).expect(200);
    const again = fakes({ name: 'Failing mover' });
    spies.photos.mockImplementation((_i, _n, buffers) => Promise.resolve(buffers.length));
    try {
      await http.post(`/admin/products/${id}/transfer-to-square`).set(as(owner)).expect(200);
    } finally {
      again.restore();
      Object.values(spies).forEach((s) => s.mockRestore());
    }
  });

  /** Moves the product as one Square has never seen, in a shop whose Plushies category fits its name; returns its details after. */
  const moveNew = async (name: string, categoryId: string | null) => {
    await pglite.query("delete from public.catalog_products where square_item_id = 'SQ_NEW'");
    const id = await createLocal(name, {
      availability: 'preorder',
      orderByDate: future(20).slice(0, 10),
      releaseMonth: '2027-06-01',
      series: 'Vocaloid',
      janCode: '4580000000777',
      compareAtCents: 5000,
      maxPerCustomer: 2,
      isFeatured: true,
      manufacturer: 'Good Smile Company',
      character: 'Hatsune Miku',
      condition: 'new',
      categoryId,
    });
    await pglite.query(
      `insert into public.reward_product_rules (square_item_id, multiplier, note) values ($1, 2, 'Double points')`,
      [id],
    );
    const details = async (itemId: string) =>
      (
        await pglite.query<Record<string, unknown>>(
          'select * from public.product_metadata where square_item_id = $1',
          [itemId],
        )
      ).rows[0];
    const { updated_at: _before, ...before } = await details(id);
    const spies = squareSpies();
    const net = fakes({ name });
    try {
      await http.post(`/admin/products/${id}/transfer-to-square`).set(as(owner)).expect(200);
    } finally {
      net.restore();
      Object.values(spies).forEach((s) => s.mockRestore());
    }
    const { updated_at: _after, ...after } = await details('SQ_NEW');
    const rules = await pglite.query(
      'select square_item_id, note from public.reward_product_rules where square_item_id = any($1)',
      [[id, 'SQ_NEW']],
    );
    await pglite.query("delete from public.reward_product_rules where square_item_id = 'SQ_NEW'");
    return { before, after, rules: rules.rows };
  };

  it('keeps every detail when the sync has already put the new item in a shop category', async () => {
    const categories = await pglite.query<{ id: string }>(
      "insert into public.store_categories (name, sort_order) values ('Plushies', 0), ('Staff picks', 1) returning id",
    );
    const [plushies, picks] = categories.rows.map((c) => c.id);
    try {
      const own = await moveNew('Hatsune Miku plush', picks);
      expect(own.after).toEqual({ ...own.before, square_item_id: 'SQ_NEW' });
      expect(own.after.category_id).toBe(picks); // the one a person chose
      expect(own.rules).toEqual([{ square_item_id: 'SQ_NEW', note: 'Double points' }]);
      const shown = await http.get('/products?ids=SQ_NEW').expect(200);
      expect(shown.body.items[0]).toMatchObject({ status: 'pre', series: 'Vocaloid' });

      // with no category of its own it keeps the one the sync found, and everything else
      const none = await moveNew('Hatsune Miku plush two', null);
      expect(none.after).toEqual({
        ...none.before,
        square_item_id: 'SQ_NEW',
        category_id: plushies,
      });
    } finally {
      await pglite.query('delete from public.store_categories where id = any($1)', [
        [plushies, picks],
      ]);
    }
  });

  it('only moves what can be moved, and only for the owner', async () => {
    const id = await createLocal('Guarded mover');
    await http.post(`/admin/products/${id}/transfer-to-square`).expect(401);
    await http.post(`/admin/products/${id}/transfer-to-square`).set(as(staff)).expect(403); // owner only
    await http.post('/admin/products/PRZ1/transfer-to-square').set(as(owner)).expect(400, {
      success: false,
      error: 'Only products kept in our own database can be moved into Square.',
    });
    await http.post('/admin/products/manual-nope/transfer-to-square').set(as(owner)).expect(404);
  });
});
