import type { SquareClient } from 'square';
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { CASHIER_CATEGORY_ID, SQUARE_CATALOG_API_VERSION } from '../../config/square.config.js';
import { SquareCatalogClient } from './square-catalog.client.js';

const SAVED = { ...process.env };
const fetchMock = vi.fn();

beforeEach(() => {
  vi.stubGlobal('fetch', fetchMock);
  fetchMock.mockReset();
  process.env.SQUARE_ACCESS_TOKEN = 'sq-token';
  process.env.SQUARE_LOCATION_ID = 'LOC1';
  delete process.env.SQUARE_ENVIRONMENT;
  delete process.env.SQUARE_ENV;
});
afterEach(() => {
  vi.unstubAllGlobals();
  process.env = { ...SAVED };
});

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

/** What the last batch-upsert call sent, parsed. */
const sentObject = () => JSON.parse(fetchMock.mock.calls.at(-1)![1].body).batches[0].objects[0];

describe('SquareCatalogClient.adjustStock', () => {
  it('sends one adjustment and returns the in-stock count Square answers with', async () => {
    const client = new SquareCatalogClient();
    fetchMock.mockResolvedValue(
      json({ counts: [{ catalog_object_id: 'V1', state: 'IN_STOCK', quantity: '5' }] }),
    );
    expect(await client.adjustStock('V1', 2, 'key-1')).toBe(5);
    expect(JSON.parse(fetchMock.mock.calls[0][1].body)).toMatchObject({
      idempotency_key: 'key-1',
      changes: [
        {
          type: 'ADJUSTMENT',
          adjustment: { from_state: 'NONE', to_state: 'IN_STOCK', quantity: '2' },
        },
      ],
    });
    fetchMock.mockResolvedValue(json({}));
    expect(await client.adjustStock('V1', 2, 'key-2')).toBeNull();
  });
});

describe('SquareCatalogClient.createLocationItem', () => {
  const client = new SquareCatalogClient();
  const item = { name: 'Rem figure', description: 'Mint', price: 3900, hidden: false };

  it('creates a location-scoped item with one "Regular" variation at the given price', async () => {
    fetchMock.mockResolvedValue(json({ objects: [{ id: 'ITEM1' }] }));
    const created = await client.createLocationItem(item);
    expect(created).toEqual({ id: 'ITEM1' });

    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toBe('https://connect.squareupsandbox.com/v2/catalog/batch-upsert');
    expect(init.headers).toEqual({
      'Content-Type': 'application/json',
      Authorization: 'Bearer sq-token',
      'Square-Version': SQUARE_CATALOG_API_VERSION,
    });
    const body = JSON.parse(init.body);
    expect(body.idempotency_key).toMatch(/^[0-9a-f-]{36}$/);
    expect(sentObject()).toMatchObject({
      type: 'ITEM',
      id: '#item',
      present_at_all_locations: false,
      present_at_location_ids: ['LOC1'],
      item_data: {
        name: 'Rem figure',
        description: 'Mint',
        ecom_visibility: 'VISIBLE',
        variations: [
          {
            id: '#item-variation',
            item_variation_data: {
              name: 'Regular',
              pricing_type: 'FIXED_PRICING',
              price_money: { amount: 3900, currency: 'CAD' },
            },
          },
        ],
      },
    });
    expect(sentObject().item_data.categories).toBeUndefined();
  });

  it('has Square count the stock unless asked not to', async () => {
    const tracked = () =>
      sentObject().item_data.variations[0].item_variation_data.track_inventory as boolean;
    fetchMock.mockImplementation(async () => json({ objects: [{ id: 'ITEM1' }] }));
    await client.createLocationItem(item);
    expect(tracked()).toBe(true);
    await client.createLocationItem({ ...item, trackInventory: false });
    expect(tracked()).toBe(false);
  });

  it('marks hidden items with the "not for the website" category next to the shop category', async () => {
    fetchMock.mockResolvedValue(json({ objects: [{ id: 'ITEM1' }] }));
    await client.createLocationItem({ ...item, hidden: true, categoryId: 'CAT1' });
    const data = sentObject().item_data;
    expect(data.ecom_visibility).toBe('HIDDEN');
    expect(data.categories).toEqual([{ id: 'CAT1' }, { id: CASHIER_CATEGORY_ID }]);
    expect(data.reporting_category).toEqual({ id: 'CAT1' });
  });

  it("surfaces Square's reason, or a clear default, when the write fails", async () => {
    fetchMock.mockResolvedValueOnce(json({ errors: [{ detail: 'Bad price.' }] }, 400));
    await expect(client.createLocationItem(item)).rejects.toThrow('Bad price.');
    fetchMock.mockResolvedValueOnce(json({}, 500));
    await expect(client.createLocationItem(item)).rejects.toThrow(
      'Failed to create Square catalog item',
    );
  });
});

describe('SquareCatalogClient.updateLocationItem', () => {
  const client = new SquareCatalogClient();
  /** The item as Square stores it: two variations with SKUs, barcodes and stock tracking, a tax and two categories. */
  const stored = () => ({
    type: 'ITEM',
    id: 'ITEM1',
    version: 7,
    updated_at: '2026-10-01T00:00:00Z',
    created_at: '2026-01-01T00:00:00Z',
    present_at_all_locations: false,
    present_at_location_ids: ['LOC1'],
    item_data: {
      name: 'Old name',
      description_html: '<p>Old</p>',
      description_plaintext: 'Old',
      image_ids: ['IMG1'],
      tax_ids: ['TAX1'],
      categories: [{ id: 'CAT_OLD' }, { id: 'CAT_EXTRA' }],
      reporting_category: { id: 'CAT_OLD' },
      variations: [
        {
          type: 'ITEM_VARIATION',
          id: 'VAR1',
          version: 9,
          item_variation_data: {
            item_id: 'ITEM1',
            name: 'Regular',
            sku: '10001',
            upc: '4901234567894',
            track_inventory: true,
            location_overrides: [{ location_id: 'LOC1', track_inventory: true }],
            pricing_type: 'FIXED_PRICING',
            price_money: { amount: 3900, currency: 'CAD' },
          },
        },
        {
          type: 'ITEM_VARIATION',
          id: 'VAR2',
          version: 4,
          item_variation_data: { item_id: 'ITEM1', name: 'Large', sku: 'SH-7K3M9Q' },
        },
      ],
    },
  });
  const update = { itemId: 'ITEM1', name: 'Rem figure', price: 4200, hidden: false };

  beforeEach(() => {
    fetchMock
      .mockResolvedValueOnce(json({ objects: [stored()] }))
      .mockResolvedValueOnce(json({ objects: [{ id: 'ITEM1' }] }));
  });

  it('changes only what the cashier edits and keeps SKUs, barcodes, stock tracking and other variations', async () => {
    await client.updateLocationItem({ ...update, description: 'Mint', categoryId: 'CAT_NEW' });
    expect(fetchMock.mock.calls[0][0]).toContain('/v2/catalog/batch-retrieve');
    const object = sentObject();
    expect(object).toMatchObject({
      type: 'ITEM',
      id: 'ITEM1',
      version: 7,
      present_at_all_locations: false,
      present_at_location_ids: ['LOC1'],
    });
    expect(object).not.toHaveProperty('updated_at'); // read-only in Square
    expect(object.item_data).toMatchObject({
      name: 'Rem figure',
      description: 'Mint',
      tax_ids: ['TAX1'],
      image_ids: ['IMG1'],
      ecom_visibility: 'VISIBLE',
      categories: [{ id: 'CAT_NEW' }, { id: 'CAT_EXTRA' }],
      reporting_category: { id: 'CAT_NEW' },
    });
    expect(object.item_data).not.toHaveProperty('description_html');
    const [first, second] = object.item_data.variations;
    expect(first).toMatchObject({
      id: 'VAR1',
      version: 9,
      item_variation_data: {
        sku: '10001',
        upc: '4901234567894',
        track_inventory: true,
        location_overrides: [{ location_id: 'LOC1', track_inventory: true }],
        name: 'Regular',
        price_money: { amount: 4200, currency: 'CAD' },
      },
    });
    expect(second).toEqual(stored().item_data.variations[1]);
  });

  it('keeps the description and category when they are not sent, and marks a hidden item', async () => {
    await client.updateLocationItem({ ...update, hidden: true });
    const data = sentObject().item_data;
    expect(data.description_html).toBe('<p>Old</p>');
    expect(data.ecom_visibility).toBe('HIDDEN');
    expect(data.categories).toEqual([{ id: 'CAT_EXTRA' }, { id: CASHIER_CATEGORY_ID }]);
    expect(data.reporting_category).toBeUndefined();
  });

  it('replaces the category the cashier showed, even when it is not the reporting category', async () => {
    const item = (categories: { id: string }[], reporting?: { id: string }) => {
      const base = stored();
      return {
        ...base,
        item_data: { ...base.item_data, categories, reporting_category: reporting },
      };
    };
    const edit = async (
      object: ReturnType<typeof item>,
      categoryId: string | undefined,
      hidden = false,
    ) => {
      fetchMock.mockReset();
      fetchMock
        .mockResolvedValueOnce(json({ objects: [object] }))
        .mockResolvedValueOnce(json({ objects: [{ id: 'ITEM1' }] }));
      await client.updateLocationItem({ ...update, categoryId, hidden });
      const data = sentObject().item_data;
      return { categories: data.categories, reporting: data.reporting_category };
    };

    // no reporting category (an older item): the cashier showed Pokemon, so Pokemon goes
    expect(await edit(item([{ id: 'POKEMON' }]), 'ONE_PIECE')).toEqual({
      categories: [{ id: 'ONE_PIECE' }],
      reporting: { id: 'ONE_PIECE' },
    });
    // reporting category Sale, set in the Dashboard: the cashier showed Pokemon
    const sale = item([{ id: 'POKEMON' }, { id: 'SALE' }], { id: 'SALE' });
    expect(await edit(sale, 'POKEMON')).toEqual({
      categories: [{ id: 'POKEMON' }, { id: 'SALE' }],
      reporting: { id: 'SALE' },
    }); // editing the price only changes no category
    expect(await edit(sale, 'ONE_PIECE')).toEqual({
      categories: [{ id: 'ONE_PIECE' }, { id: 'SALE' }],
      reporting: { id: 'ONE_PIECE' },
    });
    // the marker is not a shop category: the one after it is what the cashier showed
    const marked = item([{ id: CASHIER_CATEGORY_ID }, { id: 'POKEMON' }, { id: 'SALE' }]);
    expect(await edit(marked, 'ONE_PIECE', true)).toEqual({
      categories: [{ id: 'ONE_PIECE' }, { id: 'SALE' }, { id: CASHIER_CATEGORY_ID }],
      reporting: { id: 'ONE_PIECE' },
    });
    // the same pick on an item with no reporting category gets it
    expect(await edit(item([{ id: 'POKEMON' }]), 'POKEMON')).toEqual({
      categories: [{ id: 'POKEMON' }],
      reporting: { id: 'POKEMON' },
    });
  });

  it('clears the photos when asked to remove them', async () => {
    await client.updateLocationItem({ ...update, removePhoto: true });
    expect(sentObject().item_data.image_ids).toEqual([]);
  });

  it('refuses an item that is not in Square, or has no variation', async () => {
    fetchMock.mockReset();
    fetchMock.mockResolvedValueOnce(json({ objects: [] }));
    await expect(client.updateLocationItem(update)).rejects.toThrow('Item ITEM1 not found');
    fetchMock.mockResolvedValueOnce(
      json({ objects: [{ type: 'ITEM', id: 'ITEM1', item_data: { variations: [] } }] }),
    );
    await expect(client.updateLocationItem(update)).rejects.toThrow(
      'Item ITEM1 has no variation to update',
    );
  });

  it("surfaces Square's reason, or a clear default, when the write fails", async () => {
    fetchMock.mockReset();
    fetchMock
      .mockResolvedValueOnce(json({ objects: [stored()] }))
      .mockResolvedValueOnce(json({ errors: [{ detail: 'Version mismatch.' }] }, 409));
    await expect(client.updateLocationItem(update)).rejects.toThrow('Version mismatch.');
    fetchMock
      .mockResolvedValueOnce(json({ objects: [stored()] }))
      .mockResolvedValueOnce(json({}, 500));
    await expect(client.updateLocationItem(update)).rejects.toThrow(
      'Failed to update Square catalog item',
    );
  });
});

describe('SquareCatalogClient.setVariationFields', () => {
  let client: SquareCatalogClient;
  const sleeps: number[] = [];
  beforeEach(() => {
    client = new SquareCatalogClient();
    sleeps.length = 0;
    client.sleep = async (ms) => {
      sleeps.push(ms);
    };
  });
  const variation = (id: string, data: Record<string, unknown> = {}, version = 3) => ({
    type: 'ITEM_VARIATION',
    id,
    version,
    updated_at: '2026-10-01T00:00:00Z',
    item_variation_data: { item_id: 'ITEM1', name: 'Regular', track_inventory: true, ...data },
  });
  const urlOf = (call: number) => fetchMock.mock.calls[call][0] as string;
  const bodyOf = (call: number) => JSON.parse(fetchMock.mock.calls[call][1].body);
  const text = (body: string, status: number, headers: Record<string, string> = {}) =>
    new Response(body, { status, headers });

  it('changes only the SKU and barcode, keeping each version and every other field', async () => {
    fetchMock
      .mockResolvedValueOnce(
        json({ objects: [variation('V1', { upc: '012345678905' }), variation('V2')] }),
      )
      .mockResolvedValueOnce(json({ objects: [] }));
    const result = await client.setVariationFields({
      V1: { sku: '10000', upc: null },
      V2: { upc: '4901234567894' },
    });
    expect(result).toEqual({ saved: ['V1', 'V2'], skipped: [], failed: [] });
    expect(urlOf(1)).toContain('/v2/catalog/batch-upsert');
    const [v1, v2] = bodyOf(1).batches[0].objects;
    expect(v1).toEqual({
      type: 'ITEM_VARIATION',
      id: 'V1',
      version: 3,
      item_variation_data: {
        item_id: 'ITEM1',
        name: 'Regular',
        track_inventory: true,
        sku: '10000',
      },
    });
    expect(v2.item_variation_data).toEqual({
      item_id: 'ITEM1',
      name: 'Regular',
      track_inventory: true,
      upc: '4901234567894',
    });
  });

  it('never overwrites a SKU Square already has when asked to skip them, and reports missing variations', async () => {
    fetchMock
      .mockResolvedValueOnce(
        json({ objects: [variation('V1', { sku: ' SH-7K3M9Q ' }), variation('V2')] }),
      )
      .mockResolvedValueOnce(json({ objects: [] }));
    const result = await client.setVariationFields(
      { V1: { sku: '10000' }, V2: { sku: '10001' }, GONE: { sku: '10002' } },
      { skipIfSkuSet: true },
    );
    expect(result.saved).toEqual(['V2']);
    expect(result.skipped).toEqual([
      { id: 'V1', reason: 'Already has a SKU in Square.' },
      { id: 'GONE', reason: 'Not found in Square.' },
    ]);
    expect(bodyOf(1).batches[0].objects.map((o: { id: string }) => o.id)).toEqual(['V2']);
  });

  it('reads and writes in batches of at most 1,000', async () => {
    const ids = Array.from({ length: 1500 }, (_, i) => `V${i}`);
    fetchMock.mockImplementation(async (url: string, init: { body: string }) => {
      const body = JSON.parse(init.body);
      if (url.includes('batch-retrieve'))
        return json({ objects: body.object_ids.map((id: string) => variation(id)) });
      return json({ objects: [] });
    });
    const result = await client.setVariationFields(
      Object.fromEntries(ids.map((id, i) => [id, { sku: String(10000 + i) }])),
    );
    expect(result.saved).toHaveLength(1500);
    const sizes = fetchMock.mock.calls.map(([url, init]) => {
      const body = JSON.parse(init.body);
      return `${url.includes('retrieve') ? 'read' : 'write'} ${body.object_ids?.length ?? body.batches[0].objects.length}`;
    });
    expect(sizes).toEqual(['read 1000', 'write 1000', 'read 500', 'write 500']);
  });

  it('waits and tries again when Square is busy, honouring Retry-After', async () => {
    fetchMock
      .mockResolvedValueOnce(text('Too many requests', 429, { 'retry-after': '2' }))
      .mockResolvedValueOnce(json({ errors: [{ code: 'RATE_LIMITED', detail: 'Slow down' }] }, 429))
      .mockResolvedValueOnce(json({ objects: [variation('V1')] }))
      .mockResolvedValueOnce(json({ objects: [] }));
    const result = await client.setVariationFields({ V1: { sku: '10000' } });
    expect(result.saved).toEqual(['V1']);
    expect(sleeps).toEqual([2000, 2000]); // Retry-After, then the second step of 1s, 2s, 4s
  });

  it('gives up after four tries with a clear message when Square stays busy or answers with a page', async () => {
    fetchMock.mockImplementation(async () => text('<html>Rate limited</html>', 429));
    const result = await client.setVariationFields({ V1: { sku: '10000' } });
    expect(fetchMock).toHaveBeenCalledTimes(4);
    expect(sleeps).toEqual([1000, 2000, 4000]);
    expect(result.failed).toEqual([
      { id: 'V1', error: 'Failed to read the items from Square (Square answered 429).' },
    ]);

    fetchMock.mockReset();
    fetchMock
      .mockResolvedValueOnce(json({ objects: [variation('V1')] }))
      .mockResolvedValueOnce(text('<html>Bad gateway</html>', 502));
    const down = await client.setVariationFields({ V1: { sku: '10000' } });
    expect(down.failed[0].error).toBe(
      'Failed to save the variations in Square (Square answered 502).',
    );
  });

  it('reads the variations again once when someone changed them meanwhile', async () => {
    fetchMock
      .mockResolvedValueOnce(json({ objects: [variation('V1', {}, 3)] }))
      .mockResolvedValueOnce(
        json({ errors: [{ code: 'VERSION_MISMATCH', detail: 'Version mismatch.' }] }, 400),
      )
      .mockResolvedValueOnce(json({ objects: [variation('V1', {}, 4)] }))
      .mockResolvedValueOnce(json({ objects: [] }));
    const result = await client.setVariationFields({ V1: { sku: '10000' } });
    expect(result.saved).toEqual(['V1']);
    expect(bodyOf(3).batches[0].objects[0].version).toBe(4);

    fetchMock.mockReset();
    fetchMock
      .mockResolvedValueOnce(json({ objects: [variation('V1')] }))
      .mockResolvedValueOnce(json({ errors: [{ detail: 'Conflict.' }] }, 409))
      .mockResolvedValueOnce(json({ objects: [variation('V1')] }))
      .mockResolvedValueOnce(json({ errors: [{ detail: 'Conflict.' }] }, 409));
    const twice = await client.setVariationFields({ V1: { sku: '10000' } });
    expect(twice).toEqual({ saved: [], skipped: [], failed: [{ id: 'V1', error: 'Conflict.' }] });
    expect(fetchMock).toHaveBeenCalledTimes(4); // only one second try
  });

  it('setVariationSkus never overwrites a SKU Square has, and throws when Square refuses, as the labels expect', async () => {
    fetchMock
      .mockResolvedValueOnce(
        json({ objects: [variation('V1', { sku: '10042' }), variation('V2')] }),
      )
      .mockResolvedValueOnce(json({ objects: [] }));
    // V1 got a SKU in Square since our copy was read (a product list, the Dashboard): it is kept
    expect(await client.setVariationSkus({ V1: 'SH-AAAAAA', V2: 'SH-BBBBBB' })).toEqual(['V2']);
    expect(bodyOf(1).batches[0].objects).toHaveLength(1);
    expect(bodyOf(1).batches[0].objects[0]).toMatchObject({
      id: 'V2',
      item_variation_data: { sku: 'SH-BBBBBB' },
    });

    fetchMock.mockReset();

    fetchMock
      .mockResolvedValueOnce(json({ objects: [variation('V1')] }))
      .mockResolvedValueOnce(json({ errors: [{ detail: 'Bad SKU.' }] }, 400));
    await expect(client.setVariationSkus({ V1: 'SH-AAAAAA' })).rejects.toThrow('Bad SKU.');
  });

  it('splits a batch Square refuses so only the variation it refuses fails, with its own reason', async () => {
    fetchMock.mockImplementation(async (url: string, init: { body: string }) => {
      const body = JSON.parse(init.body);
      if (url.includes('batch-retrieve'))
        return json({ objects: body.object_ids.map((id: string) => variation(id)) });
      const ids = body.batches[0].objects.map((o: { id: string }) => o.id);
      return ids.includes('V2')
        ? json({ errors: [{ code: 'INVALID_VALUE', detail: `Bad location override on V2.` }] }, 400)
        : json({ objects: [] });
    });
    const result = await client.setVariationFields({
      V1: { sku: '10000' },
      V2: { sku: '10001' },
      V3: { sku: '10002' },
      V4: { sku: '10003' },
    });
    expect(result.saved.sort()).toEqual(['V1', 'V3', 'V4']);
    expect(result.failed).toEqual([{ id: 'V2', error: 'Bad location override on V2.' }]);
    expect(result.skipped).toEqual([]);
  });

  it('does not split a batch when Square is busy or refuses the token', async () => {
    fetchMock.mockImplementation(async (url: string, init: { body: string }) => {
      const body = JSON.parse(init.body);
      if (url.includes('batch-retrieve'))
        return json({ objects: body.object_ids.map((id: string) => variation(id)) });
      return json({ errors: [{ code: 'UNAUTHORIZED', detail: 'Bad token.' }] }, 401);
    });
    const result = await client.setVariationFields({ V1: { sku: '10000' }, V2: { sku: '10001' } });
    expect(result.failed).toEqual([
      { id: 'V1', error: 'Bad token.' },
      { id: 'V2', error: 'Bad token.' },
    ]);
    expect(fetchMock).toHaveBeenCalledTimes(2); // one read, one write
  });
});

describe('SquareCatalogClient.listAllVariationSkus', () => {
  it('reads every page and returns the SKUs trimmed and in capitals', async () => {
    const client = new SquareCatalogClient();
    client.sleep = async () => undefined;
    fetchMock
      .mockResolvedValueOnce(
        json({
          objects: [
            { id: 'V1', item_variation_data: { sku: ' sh-7k3m9q ' } },
            { id: 'V2', item_variation_data: { sku: '' } },
            { id: 'V3', item_variation_data: {} },
          ],
          cursor: 'NEXT',
        }),
      )
      .mockResolvedValueOnce(new Response('busy', { status: 429 }))
      .mockResolvedValueOnce(
        json({ objects: [{ id: 'V4', item_variation_data: { sku: '10000' } }] }),
      );
    expect(await client.listAllVariationSkus()).toEqual(['SH-7K3M9Q', '10000']);
    const [firstUrl, firstInit] = fetchMock.mock.calls[0];
    expect(firstUrl).toBe(
      'https://connect.squareupsandbox.com/v2/catalog/list?types=ITEM_VARIATION',
    );
    expect(firstInit.method).toBe('GET');
    expect(fetchMock.mock.calls[2][0]).toContain('cursor=NEXT');
  });
});

describe('SquareCatalogClient.setItemHidden', () => {
  const client = new SquareCatalogClient();
  /** An item as Square stores it: several variations, a photo, a tax, and two categories. */
  const stored = (categories: string[]) => ({
    type: 'ITEM',
    id: 'ITEM1',
    version: 12,
    updated_at: '2026-10-01T00:00:00Z',
    created_at: '2026-01-01T00:00:00Z',
    present_at_all_locations: true,
    item_data: {
      name: 'Rem figure',
      image_ids: ['IMG1'],
      tax_ids: ['TAX1'],
      categories: categories.map((id) => ({ id })),
      variations: [
        { type: 'ITEM_VARIATION', id: 'V1', version: 3, item_variation_data: { name: 'Regular' } },
        { type: 'ITEM_VARIATION', id: 'V2', version: 4, item_variation_data: { name: 'Large' } },
      ],
    },
  });
  const urlOf = (call: number) => fetchMock.mock.calls[call][0] as string;
  const bodyOf = (call: number) => JSON.parse(fetchMock.mock.calls[call][1].body);

  it('adds the hidden marker and changes nothing else about the item', async () => {
    fetchMock
      .mockResolvedValueOnce(json({ objects: [stored(['CAT1'])] }))
      .mockResolvedValueOnce(json({ objects: [stored(['CAT1', CASHIER_CATEGORY_ID])] }));
    const ids = await client.setItemHidden('ITEM1', true);
    expect(ids).toEqual(['CAT1', CASHIER_CATEGORY_ID]);

    expect(urlOf(0)).toContain('/v2/catalog/batch-retrieve');
    expect(bodyOf(0)).toEqual({ object_ids: ['ITEM1'] });
    expect(urlOf(1)).toContain('/v2/catalog/batch-upsert');
    const saved = bodyOf(1).batches[0].objects[0];
    expect(saved.item_data.categories).toEqual([{ id: 'CAT1' }, { id: CASHIER_CATEGORY_ID }]);
    // Everything else is sent back exactly as Square had it, so nothing is reset.
    expect(saved).toMatchObject({ id: 'ITEM1', version: 12, present_at_all_locations: true });
    expect(saved.item_data).toMatchObject({
      name: 'Rem figure',
      image_ids: ['IMG1'],
      tax_ids: ['TAX1'],
    });
    expect(saved.item_data.variations.map((v: { id: string }) => v.id)).toEqual(['V1', 'V2']);
    expect(saved).not.toHaveProperty('updated_at'); // read-only in Square
    expect(saved).not.toHaveProperty('created_at');
  });

  it('removes only the marker when showing an item again', async () => {
    fetchMock
      .mockResolvedValueOnce(json({ objects: [stored(['CAT1', CASHIER_CATEGORY_ID])] }))
      .mockResolvedValueOnce(json({ objects: [stored(['CAT1'])] }));
    expect(await client.setItemHidden('ITEM1', false)).toEqual(['CAT1']);
    expect(bodyOf(1).batches[0].objects[0].item_data.categories).toEqual([{ id: 'CAT1' }]);
  });

  it('refuses to show an item that Square itself hides, rather than pretend it worked', async () => {
    const hiddenOnline = {
      ...stored(['CAT1']),
      item_data: { ...stored(['CAT1']).item_data, ecom_visibility: 'HIDDEN' },
    };
    fetchMock.mockResolvedValueOnce(json({ objects: [hiddenOnline] }));
    await expect(client.setItemHidden('ITEM1', false)).rejects.toMatchObject({
      status: 409,
      message: expect.stringContaining('hidden in Square itself'),
    });
    expect(fetchMock).toHaveBeenCalledTimes(1); // nothing was written
    // Hiding it is still fine: it only adds our marker.
    fetchMock.mockResolvedValueOnce(json({ objects: [hiddenOnline] }));
    fetchMock.mockResolvedValueOnce(json({ objects: [stored(['CAT1', CASHIER_CATEGORY_ID])] }));
    await client.setItemHidden('ITEM1', true);
  });

  it('refuses to show an archived item, and says what does', async () => {
    const archived = {
      ...stored([CASHIER_CATEGORY_ID]),
      item_data: { ...stored([CASHIER_CATEGORY_ID]).item_data, is_archived: true },
    };
    fetchMock.mockResolvedValueOnce(json({ objects: [archived] }));
    await expect(client.setItemHidden('ITEM1', false)).rejects.toMatchObject({
      status: 409,
      message: expect.stringContaining('Unarchive & show'),
    });
    expect(fetchMock).toHaveBeenCalledTimes(1); // nothing was written
  });

  it('makes no write when the item is already in the wanted state', async () => {
    fetchMock.mockResolvedValueOnce(json({ objects: [stored(['CAT1', CASHIER_CATEGORY_ID])] }));
    await client.setItemHidden('ITEM1', true);
    expect(fetchMock).toHaveBeenCalledTimes(1); // only the read
    fetchMock.mockReset();
    fetchMock.mockResolvedValueOnce(json({ objects: [stored(['CAT1'])] }));
    await client.setItemHidden('ITEM1', false);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('says so when the item is not in Square, and surfaces why Square refused a write', async () => {
    fetchMock.mockResolvedValueOnce(json({ objects: [] }));
    await expect(client.setItemHidden('NOPE', true)).rejects.toMatchObject({
      message: 'This item was not found in Square.',
      status: 404,
    });
    fetchMock.mockResolvedValueOnce(json({ objects: [stored(['CAT1'])] }));
    fetchMock.mockResolvedValueOnce(json({ errors: [{ detail: 'Version mismatch.' }] }, 409));
    await expect(client.setItemHidden('ITEM1', true)).rejects.toThrow('Version mismatch.');
  });
});

describe('SquareCatalogClient.archiveAndHideItem', () => {
  const client = new SquareCatalogClient();
  const stored = (categories: string[], archived?: boolean) => ({
    type: 'ITEM',
    id: 'ITEM1',
    version: 12,
    updated_at: '2026-10-01T00:00:00Z',
    present_at_all_locations: true,
    item_data: {
      name: 'Rem figure',
      image_ids: ['IMG1'],
      categories: categories.map((id) => ({ id })),
      ...(archived === undefined ? {} : { is_archived: archived }),
      variations: [
        {
          type: 'ITEM_VARIATION',
          id: 'V1',
          version: 3,
          item_variation_data: { sku: '10000', upc: '4901234567894' },
        },
        { type: 'ITEM_VARIATION', id: 'V2', version: 4, item_variation_data: { name: 'Large' } },
      ],
    },
  });
  const bodyOf = (call: number) => JSON.parse(fetchMock.mock.calls[call][1].body);

  it('archives the item and adds the hidden marker, keeping everything else as Square had it', async () => {
    fetchMock
      .mockResolvedValueOnce(json({ objects: [stored(['CAT1'])] }))
      .mockResolvedValueOnce(json({ objects: [stored(['CAT1', CASHIER_CATEGORY_ID], true)] }));
    expect(await client.archiveAndHideItem('ITEM1')).toEqual({
      categoryIds: ['CAT1', CASHIER_CATEGORY_ID],
      variationIds: ['V1', 'V2'],
    });
    const saved = bodyOf(1).batches[0].objects[0];
    expect(saved.item_data.is_archived).toBe(true);
    expect(saved.item_data.categories).toEqual([{ id: 'CAT1' }, { id: CASHIER_CATEGORY_ID }]);
    expect(saved).toMatchObject({ id: 'ITEM1', version: 12, present_at_all_locations: true });
    expect(saved.item_data.image_ids).toEqual(['IMG1']);
    expect(saved.item_data.variations[0].item_variation_data).toEqual({
      sku: '10000',
      upc: '4901234567894',
    });
    expect(saved).not.toHaveProperty('updated_at');
  });

  it('writes nothing when the item is already archived and hidden', async () => {
    fetchMock.mockResolvedValueOnce(json({ objects: [stored([CASHIER_CATEGORY_ID], true)] }));
    await client.archiveAndHideItem('ITEM1');
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('says so when the item is not in Square', async () => {
    fetchMock.mockResolvedValueOnce(json({ objects: [] }));
    await expect(client.archiveAndHideItem('NOPE')).rejects.toMatchObject({ status: 404 });
  });
});

describe('SquareCatalogClient.unarchiveAndShowItem', () => {
  const client = new SquareCatalogClient();
  const stored = (
    categories: string[],
    archived: boolean,
    extra: Record<string, unknown> = {},
  ) => ({
    type: 'ITEM',
    id: 'ITEM1',
    version: 13,
    updated_at: '2026-10-01T00:00:00Z',
    item_data: {
      name: 'Rem figure',
      categories: categories.map((id) => ({ id })),
      is_archived: archived,
      variations: [{ type: 'ITEM_VARIATION', id: 'V1', item_variation_data: { sku: '10000' } }],
      ...extra,
    },
  });
  const bodyOf = (call: number) => JSON.parse(fetchMock.mock.calls[call][1].body);

  it('unarchives the item and removes only the hidden marker', async () => {
    fetchMock
      .mockResolvedValueOnce(json({ objects: [stored(['CAT1', CASHIER_CATEGORY_ID], true)] }))
      .mockResolvedValueOnce(json({ objects: [stored(['CAT1'], false)] }));
    expect(await client.unarchiveAndShowItem('ITEM1')).toEqual({
      categoryIds: ['CAT1'],
      hiddenInSquare: false,
    });
    const saved = bodyOf(1).batches[0].objects[0];
    expect(saved.item_data.is_archived).toBe(false);
    expect(saved.item_data.categories).toEqual([{ id: 'CAT1' }]);
    expect(saved.item_data.variations[0].item_variation_data).toEqual({ sku: '10000' });
    expect(saved.version).toBe(13);
  });

  it('writes nothing when there is nothing to undo, and reports when Square itself hides the item', async () => {
    fetchMock.mockResolvedValueOnce(
      json({ objects: [stored(['CAT1'], false, { ecom_visibility: 'HIDDEN' })] }),
    );
    expect(await client.unarchiveAndShowItem('ITEM1')).toEqual({
      categoryIds: ['CAT1'],
      hiddenInSquare: true,
    });
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });
});

describe('SquareCatalogClient.deleteItem', () => {
  const client = new SquareCatalogClient();
  const urlOf = (call: number) => fetchMock.mock.calls[call][0] as string;
  const bodyOf = (call: number) => JSON.parse(fetchMock.mock.calls[call][1].body);

  it('deletes the item together with the photos attached to it', async () => {
    fetchMock
      .mockResolvedValueOnce(
        json({
          objects: [{ id: 'ITEM1', type: 'ITEM', item_data: { image_ids: ['IMG1', 'IMG2'] } }],
        }),
      )
      .mockResolvedValueOnce(json({ deleted_object_ids: ['ITEM1', 'V1', 'IMG1', 'IMG2'] }));
    await client.deleteItem('ITEM1');
    expect(urlOf(1)).toContain('/v2/catalog/batch-delete');
    expect(bodyOf(1)).toEqual({ object_ids: ['ITEM1', 'IMG1', 'IMG2'] });
  });

  it('treats an item that is already gone as done, and surfaces why Square refused', async () => {
    fetchMock.mockResolvedValueOnce(json({ objects: [] }));
    await client.deleteItem('GONE');
    expect(fetchMock).toHaveBeenCalledTimes(1); // nothing to delete

    fetchMock.mockResolvedValueOnce(json({ objects: [{ id: 'ITEM1', item_data: {} }] }));
    fetchMock.mockResolvedValueOnce(json({ errors: [{ detail: 'Item is in use.' }] }, 400));
    await expect(client.deleteItem('ITEM1')).rejects.toThrow('Item is in use.');
  });
});

describe('SquareCatalogClient.attachPhotos', () => {
  it('counts the photos that really arrived, so a caller can tell if any failed', async () => {
    const client = new SquareCatalogClient();
    const attach = vi
      .spyOn(
        client as unknown as { attachPhoto: (...a: unknown[]) => Promise<boolean> },
        'attachPhoto',
      )
      .mockResolvedValueOnce(true)
      .mockResolvedValueOnce(false)
      .mockResolvedValueOnce(true);
    const photos = [Buffer.from('a'), Buffer.from('b'), Buffer.from('c')];
    const saved = await client.attachPhotos('ITEM1', 'Rem', photos, 2048);
    expect(saved).toBe(2);
    expect(attach.mock.calls.map((c) => c[4])).toEqual([true, false, false]); // only the first is the main picture
  });
});

/** Square's SDK answers a list as pages that are walked with `for await`. */
async function* listed<T>(...rows: T[]) {
  yield* rows;
}

describe('SquareCatalogClient.getInventoryCounts', () => {
  const client = new SquareCatalogClient();
  const { inventory } = (client as unknown as { client: SquareClient }).client;
  const counted = async (...rows: { state?: string; quantity: string }[]) => {
    const ask = vi
      .spyOn(inventory, 'batchGetCounts')
      .mockResolvedValue(listed(...rows.map((r) => ({ catalogObjectId: 'V1', ...r }))) as never);
    try {
      const counts = await client.getInventoryCounts(['V1']);
      expect(ask).toHaveBeenCalledWith({
        catalogObjectIds: ['V1'],
        locationIds: ['LOC1'],
        states: ['IN_STOCK'],
      });
      return counts;
    } finally {
      ask.mockRestore();
    }
  };

  it('reads only the units in stock, whatever order Square lists the states in', async () => {
    const inStock = { state: 'IN_STOCK', quantity: '0' };
    const waste = { state: 'WASTE', quantity: '1' };
    expect(await counted(inStock, waste)).toEqual({ V1: 0 });
    expect(await counted(waste, inStock)).toEqual({ V1: 0 });
    expect(await counted(waste)).toEqual({});
    expect(await counted({ quantity: '2' })).toEqual({ V1: 2 });
  });
});

describe('SquareCatalogClient.adjustStock', () => {
  const client = new SquareCatalogClient();
  const { inventory } = (client as unknown as { client: SquareClient }).client;
  const AT = '2026-12-01T10:00:00.000Z';
  const HOUR = 60 * 60_000;
  const send = vi.spyOn(inventory, 'batchCreateChanges');
  const ask = vi.spyOn(inventory, 'batchGetChanges');
  /** One try, this many hours after the change happened, with Square listing these earlier adjustments. */
  const tryAfter = async (hours: number, ...made: Record<string, string>[]) => {
    vi.setSystemTime(Date.parse(AT) + hours * HOUR);
    ask.mockResolvedValue(listed(...made.map((adjustment) => ({ adjustment }))) as never);
    await client.adjustStock('V1', -2, 'ebay-sale-1', AT);
  };
  const sent = () => {
    const request = send.mock.calls.at(-1)![0];
    return { key: request.idempotencyKey, ...request.changes![0].adjustment };
  };

  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['Date'] });
    send.mockReset().mockResolvedValue({});
    ask.mockReset();
  });
  afterEach(() => {
    vi.useRealTimers();
  });
  afterAll(() => {
    send.mockRestore();
    ask.mockRestore();
  });

  it('sends the very same request again within 12 hours, without asking first', async () => {
    await tryAfter(0);
    expect(sent()).toMatchObject({
      key: 'ebay-sale-1',
      referenceId: 'ebay-sale-1',
      occurredAt: AT,
      fromState: 'IN_STOCK',
      toState: 'SOLD',
      quantity: '2',
    });
    await tryAfter(11);
    expect(send.mock.calls[1]).toEqual(send.mock.calls[0]);
    expect(ask).not.toHaveBeenCalled();
  });

  it('much later, sends a time Square still takes under a new key, the same for every try of that half day', async () => {
    await tryAfter(49);
    expect(ask).toHaveBeenCalledWith(
      expect.objectContaining({
        catalogObjectIds: ['V1'],
        locationIds: ['LOC1'],
        types: ['ADJUSTMENT'],
      }),
    );
    expect(sent()).toMatchObject({
      key: 'ebay-sale-1-r4',
      referenceId: 'ebay-sale-1',
      occurredAt: '2026-12-03T10:00:00.000Z',
    });
    await tryAfter(59);
    expect(send.mock.calls[1]).toEqual(send.mock.calls[0]);
    await tryAfter(60);
    expect(sent().key).toBe('ebay-sale-1-r5');
  });

  it('sends nothing when an earlier try was applied after all', async () => {
    const same = { fromState: 'IN_STOCK', toState: 'SOLD', quantity: '2', occurredAt: AT };
    await tryAfter(49, { ...same, quantity: '1' }, { ...same, referenceId: 'ebay-sale-1' });
    await tryAfter(49, same); // made before references were sent
    expect(send).not.toHaveBeenCalled();
    // other changes of the same unit are not it
    await tryAfter(
      49,
      { ...same, referenceId: 'ebay-sale-2' },
      { ...same, quantity: '1' },
      { ...same, occurredAt: '2026-12-01T10:30:00.000Z' },
    );
    expect(send).toHaveBeenCalledOnce();
  });

  it('sends nothing when Square cannot say, and keeps a long key within its limit', async () => {
    vi.setSystemTime(Date.parse(AT) + 30 * HOUR);
    ask.mockRejectedValue(new Error('Service unavailable'));
    await expect(client.adjustStock('V1', 1, 'k', AT)).rejects.toThrow('Service unavailable');
    expect(send).not.toHaveBeenCalled();
    ask.mockResolvedValue(listed() as never);
    await client.adjustStock('V1', 1, 'k'.repeat(200), AT);
    expect(sent().key).toBe(`${'k'.repeat(125)}-r2`);
  });
});
