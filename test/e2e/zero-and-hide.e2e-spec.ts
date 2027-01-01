import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { CASHIER_CATEGORY_ID } from '../../src/config/square.config.js';
import { SquareCatalogClient } from '../../src/integrations/square/square-catalog.client.js';
import { SquareSyncService } from '../../src/modules/square-sync/square-sync.service.js';
import { mockFetch, seedProduct } from '../support/harness.js';
import { startShop } from '../support/shop.js';

// "Zero & hide": one button that takes a product off sale everywhere (stock 0, off the website, archived in Square).

const shop = await startShop();
afterAll(shop.close);
const { http, pglite, staff, shopper } = shop;
const square = shop.app.get(SquareCatalogClient);
const as = (who: { auth: string }) => ({ Authorization: who.auth });

const onShop = async (id: string) =>
  (await http.get(`/products?ids=${encodeURIComponent(id)}`)).body.items.map(
    (p: { id: string }) => p.id,
  );
const stockOf = async (variationId: string) =>
  (
    await pglite.query<{ quantity: number | null }>(
      'select quantity from public.inventory_snapshots where square_variation_id = $1',
      [variationId],
    )
  ).rows[0]?.quantity;
const productRow = async (id: string) =>
  (
    await pglite.query<{ is_visible: boolean; category_ids: string[] | null }>(
      'select is_visible, category_ids from public.catalog_products where square_item_id = $1',
      [id],
    )
  ).rows[0];

let n = 0;
/** A product to try it on; 'none' leaves it with no stock row (not counted). */
async function seed(count: number | 'none' = 5) {
  const stock = count === 'none' ? undefined : count;
  const id = `ZH${++n}`;
  await seedProduct(pglite, {
    id,
    name: `Zero hide ${n}`,
    category: 'Figures',
    priceCents: 2500,
    stock,
  });
  return id;
}

beforeEach(() => vi.restoreAllMocks());

describe('POST /admin/products/:id/zero-and-hide', () => {
  it('zeroes the stock in Square first, then archives and hides it, and keeps our copy in step', async () => {
    const id = await seed();
    expect(await onShop(id)).toEqual([id]);
    const order: string[] = [];
    const zero = vi.spyOn(square, 'setStockToZero').mockImplementation(async () => {
      order.push('zero');
    });
    const archive = vi.spyOn(square, 'archiveAndHideItem').mockImplementation(async () => {
      order.push('archive');
      return { categoryIds: ['CAT1', CASHIER_CATEGORY_ID], variationIds: [`${id}_V`] };
    });

    const res = await http.post(`/admin/products/${id}/zero-and-hide`).set(as(staff)).expect(200);
    expect(res.body).toEqual({ success: true, stock: 0, visible: false, archived: true });
    expect(order).toEqual(['zero', 'archive']);
    expect(zero).toHaveBeenCalledTimes(1); // no variations Square has that we don't
    expect(zero).toHaveBeenCalledWith([`${id}_V`]);
    expect(archive).toHaveBeenCalledWith(id);
    expect(await stockOf(`${id}_V`)).toBe(0);
    expect(await productRow(id)).toEqual({
      is_visible: false,
      category_ids: ['CAT1', CASHIER_CATEGORY_ID],
    });
    expect(await onShop(id)).toEqual([]);
    const log = await pglite.query<{ action: string }>(
      'select action from public.admin_logs where target = $1',
      [id],
    );
    expect(log.rows.map((r) => r.action)).toContain('product.zeroed_and_hidden');
  });

  it('also zeroes variations Square has that our copy has not seen yet', async () => {
    const id = await seed();
    const zero = vi.spyOn(square, 'setStockToZero').mockResolvedValue();
    vi.spyOn(square, 'archiveAndHideItem').mockResolvedValue({
      categoryIds: [CASHIER_CATEGORY_ID],
      variationIds: [`${id}_V`, 'NEW_V'],
    });
    await http.post(`/admin/products/${id}/zero-and-hide`).set(as(staff)).expect(200);
    expect(zero).toHaveBeenLastCalledWith(['NEW_V']);
  });

  it('gives a product whose stock was not counted a stock of 0', async () => {
    const id = await seed('none');
    expect(await stockOf(`${id}_V`)).toBeUndefined(); // no stock row at all
    vi.spyOn(square, 'setStockToZero').mockResolvedValue();
    vi.spyOn(square, 'archiveAndHideItem').mockResolvedValue({ categoryIds: [], variationIds: [] });
    await http.post(`/admin/products/${id}/zero-and-hide`).set(as(staff)).expect(200);
    expect(await stockOf(`${id}_V`)).toBe(0);
  });

  it('changes nothing and says why when Square refuses the stock change', async () => {
    const id = await seed(4);
    vi.spyOn(square, 'setStockToZero').mockRejectedValue(new Error('Location not found.'));
    const archive = vi.spyOn(square, 'archiveAndHideItem');
    const res = await http.post(`/admin/products/${id}/zero-and-hide`).set(as(staff)).expect(502);
    expect(res.body).toEqual({
      success: false,
      error: 'Nothing was changed. Square said: Location not found.',
    });
    expect(archive).not.toHaveBeenCalled();
    expect(await stockOf(`${id}_V`)).toBe(4);
    expect(await onShop(id)).toEqual([id]);
  });

  it('says the stock is 0 but the product is not hidden yet when archiving fails, and finishes on a second press', async () => {
    const id = await seed(4);
    vi.spyOn(square, 'setStockToZero').mockResolvedValue();
    const archive = vi
      .spyOn(square, 'archiveAndHideItem')
      .mockRejectedValueOnce(new Error('Version mismatch.'));
    const res = await http.post(`/admin/products/${id}/zero-and-hide`).set(as(staff)).expect(502);
    expect(res.body.error).toBe(
      'Stock is now 0, but Square could not archive and hide the product: Version mismatch. Press the button again to finish.',
    );
    expect(await stockOf(`${id}_V`)).toBe(0);
    expect((await productRow(id)).is_visible).toBe(true);

    archive.mockResolvedValueOnce({
      categoryIds: [CASHIER_CATEGORY_ID],
      variationIds: [`${id}_V`],
    });
    await http.post(`/admin/products/${id}/zero-and-hide`).set(as(staff)).expect(200);
    expect((await productRow(id)).is_visible).toBe(false);
  });

  it('zeroes and hides a hand-entered product without touching Square', async () => {
    const id = await seed(3);
    await pglite.query(
      "update public.catalog_products set source = 'manual' where square_item_id = $1",
      [id],
    );
    const zero = vi.spyOn(square, 'setStockToZero');
    const archive = vi.spyOn(square, 'archiveAndHideItem');
    const res = await http.post(`/admin/products/${id}/zero-and-hide`).set(as(staff)).expect(200);
    expect(res.body).toEqual({ success: true, stock: 0, visible: false, archived: false });
    expect(zero).not.toHaveBeenCalled();
    expect(archive).not.toHaveBeenCalled();
    expect(await stockOf(`${id}_V`)).toBe(0);
    expect(await onShop(id)).toEqual([]);
  });

  it('refuses retired and unknown products, and anyone but staff', async () => {
    const id = await seed();
    await pglite.query(
      'update public.catalog_products set is_active = false where square_item_id = $1',
      [id],
    );
    await http.post(`/admin/products/${id}/zero-and-hide`).set(as(staff)).expect(400);
    await http
      .post('/admin/products/NOPE/zero-and-hide')
      .set(as(staff))
      .expect(404, { success: false, error: 'Product not found.' });
    await http.post(`/admin/products/${id}/zero-and-hide`).expect(401);
    await http.post(`/admin/products/${id}/zero-and-hide`).set(as(shopper)).expect(403);
  });
});

describe('POST /admin/products/:id/unarchive-and-show', () => {
  it('undoes zero-and-hide: unarchived in Square, shown again, stock left at what it is', async () => {
    const id = await seed(4);
    vi.spyOn(square, 'setStockToZero').mockResolvedValue();
    vi.spyOn(square, 'archiveAndHideItem').mockResolvedValue({
      categoryIds: ['CAT1', CASHIER_CATEGORY_ID],
      variationIds: [`${id}_V`],
    });
    await http.post(`/admin/products/${id}/zero-and-hide`).set(as(staff)).expect(200);
    expect(await onShop(id)).toEqual([]);

    const unarchive = vi
      .spyOn(square, 'unarchiveAndShowItem')
      .mockResolvedValue({ categoryIds: ['CAT1'], hiddenInSquare: false });
    const res = await http
      .post(`/admin/products/${id}/unarchive-and-show`)
      .set(as(staff))
      .expect(200);
    expect(res.body).toEqual({ success: true, visible: true, archived: false, warning: null });
    expect(unarchive).toHaveBeenCalledWith(id);
    expect(await productRow(id)).toEqual({ is_visible: true, category_ids: ['CAT1'] });
    expect(await stockOf(`${id}_V`)).toBe(0); // staff type the real stock themselves
    const log = await pglite.query<{ action: string }>(
      'select action from public.admin_logs where target = $1',
      [id],
    );
    expect(log.rows.map((r) => r.action)).toContain('product.unarchived_and_shown');
  });

  it('still works after Square has been synced since', async () => {
    const id = await seed(4);
    const square = {
      id,
      type: 'ITEM',
      item_data: {
        name: 'Zero hide synced',
        is_archived: false,
        categories: [] as { id: string }[],
        variations: [
          {
            id: `${id}_V`,
            type: 'ITEM_VARIATION',
            item_variation_data: { name: 'Regular', price_money: { amount: 2500 } },
          },
        ],
      },
    };
    // nothing else in this shop is in this pretend Square, so the rest may not retire
    process.env.SQUARE_SYNC_RETIRE_MAX_RATIO = '1';
    const net = mockFetch({
      '/v2/catalog/search-catalog-items': (init) => ({
        items:
          square.item_data.is_archived &&
          JSON.parse(String(init?.body)).archived_state !== 'ARCHIVED_STATE_ALL'
            ? [{ ...square, id: 'OTHER', item_data: { ...square.item_data, variations: [] } }]
            : [square],
      }),
      '/v2/catalog/search': () => ({ objects: [] }),
      '/v2/catalog/batch-retrieve': () => ({ objects: [square] }),
      '/v2/catalog/batch-upsert': (init) => {
        square.item_data = JSON.parse(String(init?.body)).batches[0].objects[0].item_data;
        return { objects: [square] };
      },
      '/v2/inventory/changes/batch-create': () => ({ counts: [] }),
      '/v2/inventory/counts/batch-retrieve': () => ({ counts: [] }),
    });
    const sync = shop.app.get(SquareSyncService);
    try {
      await http.post(`/admin/products/${id}/zero-and-hide`).set(as(staff)).expect(200);
      await sync.run();
      await sync.run();
      expect(await onShop(id)).toEqual([]);
      const res = await http
        .post(`/admin/products/${id}/unarchive-and-show`)
        .set(as(staff))
        .expect(200);
      expect(res.body).toMatchObject({ visible: true, warning: null });
      await sync.run();
      expect(await onShop(id)).toEqual([id]);
    } finally {
      delete process.env.SQUARE_SYNC_RETIRE_MAX_RATIO;
      net.restore();
    }
  });

  it('keeps it hidden and says what to change when Square itself still hides it', async () => {
    const id = await seed(2);
    await pglite.query(
      'update public.catalog_products set is_visible = false where square_item_id = $1',
      [id],
    );
    vi.spyOn(square, 'unarchiveAndShowItem').mockResolvedValue({
      categoryIds: [],
      hiddenInSquare: true,
    });
    const res = await http
      .post(`/admin/products/${id}/unarchive-and-show`)
      .set(as(staff))
      .expect(200);
    expect(res.body.visible).toBe(false);
    expect(res.body.warning).toContain('Square Dashboard');
    expect((await productRow(id)).is_visible).toBe(false);
  });

  it('changes nothing and says why when Square refuses', async () => {
    const id = await seed(2);
    await pglite.query(
      'update public.catalog_products set is_visible = false where square_item_id = $1',
      [id],
    );
    vi.spyOn(square, 'unarchiveAndShowItem').mockRejectedValue(new Error('Version mismatch.'));
    const res = await http
      .post(`/admin/products/${id}/unarchive-and-show`)
      .set(as(staff))
      .expect(502);
    expect(res.body.error).toBe('Nothing was changed. Square said: Version mismatch.');
    expect((await productRow(id)).is_visible).toBe(false);
  });

  it('shows a hand-entered product without touching Square', async () => {
    const id = await seed(1);
    await pglite.query(
      "update public.catalog_products set source = 'manual', is_visible = false where square_item_id = $1",
      [id],
    );
    const unarchive = vi.spyOn(square, 'unarchiveAndShowItem');
    await http.post(`/admin/products/${id}/unarchive-and-show`).set(as(staff)).expect(200);
    expect(unarchive).not.toHaveBeenCalled();
    expect(await onShop(id)).toEqual([id]);
  });

  it('refuses retired and unknown products, and anyone but staff', async () => {
    const id = await seed();
    await pglite.query(
      'update public.catalog_products set is_active = false where square_item_id = $1',
      [id],
    );
    await http.post(`/admin/products/${id}/unarchive-and-show`).set(as(staff)).expect(400);
    await http.post('/admin/products/NOPE/unarchive-and-show').set(as(staff)).expect(404);
    await http.post(`/admin/products/${id}/unarchive-and-show`).expect(401);
    await http.post(`/admin/products/${id}/unarchive-and-show`).set(as(shopper)).expect(403);
  });
});
