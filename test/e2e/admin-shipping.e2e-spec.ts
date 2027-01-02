import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { mockFetch } from '../support/harness.js';
import { startShop } from '../support/shop.js';

const shop = await startShop();
afterAll(shop.close);
const { http, owner, staff, shopper, pglite } = shop;

const as = (who: { auth: string }) => ({
  sizes: () => http.get('/admin/shipping/packed-sizes').set('Authorization', who.auth),
  fill: (items: unknown) =>
    http.put('/admin/shipping/packed-sizes').set('Authorization', who.auth).send({ items }),
  range: (id: string) =>
    http.post(`/admin/products/${id}/shipping-range`).set('Authorization', who.auth),
  save: (id: string, body: object) =>
    http.patch(`/admin/products/${id}`).set('Authorization', who.auth).send(body).expect(200),
  setting: (body: object) =>
    http.put('/admin/settings').set('Authorization', who.auth).send(body).expect(200),
});

/** The cheapest courier's price to each sample place, by postal code; a place left out gets no answer. */
let prices: Record<string, string>;
let easypost: ReturnType<typeof mockFetch>;

beforeAll(async () => {
  await as(owner).setting({
    ship_from_postal: 'T2P 1J9',
    ship_from_city: 'Calgary',
    ship_from_province: 'AB',
    packaging_weight_g: 200,
  });
});
beforeEach(() => {
  process.env.EASYPOST_API_KEY = 'EZTK_fake';
  prices = { 'T2P 2M5': '11.40', 'M5H 2N2': '16.80', 'B3J 3A5': '19.25', '10007': '27.10' };
  easypost = mockFetch({
    'api.easypost.com': (init) => {
      const { zip } = JSON.parse(init!.body as string).shipment.to_address;
      if (!prices[zip]) return new Response('{}', { status: 500 });
      return {
        rates: [
          { carrier: 'CanadaPost', service: 'Xpresspost', rate: '88.00', currency: 'CAD' },
          { carrier: 'UPS', service: 'UPSStandard', rate: prices[zip], currency: 'CAD' },
        ],
      };
    },
  });
});
afterEach(() => {
  easypost.restore();
  delete process.env.EASYPOST_API_KEY;
});

describe('GET /admin/shipping/packed-sizes', () => {
  it('counts every visible product once and lists those with only the default size', async () => {
    const category = (
      await pglite.query<{ id: string }>(
        "insert into public.store_categories (name, parcel_weight_g) values ('Boxed Figures', 900) returning id",
      )
    ).rows[0].id;
    await as(staff).save('FIG1', { parcel_length_cm: 40 });
    await as(staff).save('CHB1', { category_id: category });
    // hidden from shoppers, so not counted whatever its size
    await as(staff).save('HID1', { parcel_weight_g: 100 });

    const { body } = await as(staff).sizes().expect(200);
    expect(body).toMatchObject({ total: 5, counts: { product: 1, category: 1, shop: 3 } });
    const size = { weightG: 500, lengthCm: 30, widthCm: 20, heightCm: 15 };
    const row = { categoryId: null, imageUrl: null, productType: null, size };
    expect(body.usingDefault).toEqual([
      {
        ...row,
        id: 'BDG1',
        name: 'Can Badge Set',
        category: 'Badges & Acrylics',
        priceCents: 1800,
      },
      {
        ...row,
        id: 'OLD1',
        name: 'Closed Pre-order Plush',
        category: 'Plushies',
        priceCents: 5500,
      },
      {
        ...row,
        id: 'PRZ1',
        name: 'Miku Prize Figure',
        category: 'Prize Figures',
        priceCents: 3900,
      },
    ]);
    // every one of them has only Square's category, and the category with a size covers nothing more
    expect(body.categories).toEqual([]);
    expect((await http.get('/products').expect(200)).body.total).toBe(body.total);
  });
});

describe('PUT /admin/shipping/packed-sizes', () => {
  const size = { weightG: 80, lengthCm: 10, widthCm: 9, heightCm: 2 };
  const none = { weightG: null, lengthCm: null, widthCm: null, heightCm: null };
  const stored = async () =>
    (
      await pglite.query(
        `select square_item_id as id, parcel_weight_g as "weightG", parcel_length_cm as "lengthCm", parcel_width_cm as "widthCm",
                parcel_height_cm as "heightCm"
           from public.product_metadata where square_item_id in ('BDG1', 'OLD1') order by 1`,
      )
    ).rows;
  const counts = async () => (await as(staff).sizes().expect(200)).body.counts;
  const logged = async () =>
    (
      await pglite.query<{ data: unknown }>(
        "select data from public.admin_logs where action = 'product.packed_sizes' order by id",
      )
    ).rows.map((r) => r.data);

  it('refuses a bad list and saves none of it', async () => {
    const good = { id: 'BDG1', ...size };
    const refused = async (items: unknown, why: RegExp, status = 400) =>
      expect((await as(staff).fill(items).expect(status)).body.error).toMatch(why);
    await refused([good, { id: 'NOPE', ...size }], /NOPE/, 404);
    await refused([good, { id: 'OLD1', ...size, weightG: 0 }], /weightG/);
    await refused([good, { id: 'OLD1', ...size, widthCm: 1.5 }], /widthCm/);
    await refused([good, { id: 'OLD1', ...size, heightCm: 100_001 }], /heightCm/);
    await refused([{ id: 'OLD1', weightG: 80 }], /lengthCm is required/);
    await refused([good, good], /twice/);
    await refused([null], /Invalid product/);
    await refused([], /at least one/);
    await refused(undefined, /at least one/);
    const many = (n: number) => Array.from({ length: n }, (_, i) => ({ ...size, id: `X${i}` }));
    await refused(many(201), /at most 200/);
    await refused(many(200), /X0, X1/, 404); // 200 pass the limit, and are then looked up
    await as(shopper).fill([good]).expect(403);
    await http
      .put('/admin/shipping/packed-sizes')
      .send({ items: [good] })
      .expect(401);
    expect(await stored()).toEqual([
      { id: 'BDG1', ...none },
      { id: 'OLD1', ...none },
    ]);
    expect(await logged()).toEqual([]);
  });

  it('saves many at once, for the counts, the couriers and the log, and touches nothing else', async () => {
    const before = await counts();
    const other = async () =>
      (
        await pglite.query(
          "select availability, order_by_date, category_id from public.product_metadata where square_item_id = 'OLD1'",
        )
      ).rows;
    const kept = await other();
    // a product with no details row yet gets one
    await pglite.query("delete from public.product_metadata where square_item_id = 'BDG1'");
    const { body } = await as(staff)
      .fill([
        { id: 'OLD1', ...none, weightG: 1200 },
        { id: 'BDG1', ...size },
        { id: 'PRZ1', ...size },
      ])
      .expect(200);
    expect(body.saved).toBe(3);
    expect(await stored()).toEqual([
      { id: 'BDG1', ...size },
      { id: 'OLD1', ...none, weightG: 1200 },
    ]);
    expect(await other()).toEqual(kept);
    expect(await counts()).toEqual({
      ...before,
      product: before.product + 3,
      shop: before.shop - 3,
    });
    expect(await logged()).toEqual([{ count: 3 }]);

    const asked = easypost.calls.length;
    await http
      .post('/cart/quote')
      .send({
        items: [{ variationId: 'PRZ1_V', quantity: 1 }],
        shippingMethod: 'standard',
        country: 'CA',
        province: 'ON',
        postalCode: 'M5H 2N2',
      })
      .expect(200);
    expect(easypost.calls).toHaveLength(asked + 1);
    const { parcel } = easypost.calls[asked].body.shipment;
    // 280 g with the packaging, in ounces; 10 x 9 x 2 cm, in inches
    expect(parcel).toEqual({ weight: 9.9, length: 3.9, width: 3.5, height: 0.8 });

    await as(staff)
      .fill([
        { id: 'OLD1', ...none },
        { id: 'BDG1', ...none },
        { id: 'PRZ1', ...none },
      ])
      .expect(200);
    expect(await counts()).toEqual(before);
  });

  it('lists the categories whose size would cover products without one, parents included', async () => {
    const add = async (name: string, parent: string | null) =>
      (
        await pglite.query<{ id: string }>(
          'insert into public.store_categories (name, parent_id) values ($1, $2) returning id',
          [name, parent],
        )
      ).rows[0].id;
    const goods = await add('Goods', null);
    const plush = await add('Plush', goods);
    await add('Empty', null);
    await as(staff).save('OLD1', { category_id: plush });
    await as(staff).save('BDG1', { category_id: goods });
    const { body } = await as(staff).sizes().expect(200);
    expect(body.categories).toHaveLength(2);
    expect(body.categories).toEqual(
      expect.arrayContaining([
        { id: goods, name: 'Goods', parentId: null, products: 2 },
        { id: plush, name: 'Plush', parentId: goods, products: 1 },
      ]),
    );
    expect(body.usingDefault[0]).toMatchObject({ id: 'BDG1', categoryId: goods });

    await http
      .put(`/admin/categories/${goods}`)
      .set('Authorization', staff.auth)
      .send({ parcelWeightG: 900 })
      .expect(200);
    const after = (await as(staff).sizes().expect(200)).body;
    expect(after.categories).toEqual([]);
    expect(after.usingDefault.map((p: { id: string }) => p.id)).toEqual(['PRZ1']);
    await pglite.query('delete from public.store_categories where id = $1', [goods]);
  });
});

describe("a product's own packed size", () => {
  it('is in the admin list, used by checkout, and cleared by a blank', async () => {
    const listed = async () =>
      (await http.get('/admin/catalog?q=BDG1').set('Authorization', staff.auth).expect(200)).body
        .items[0];
    const none = {
      parcelWeightG: null,
      parcelLengthCm: null,
      parcelWidthCm: null,
      parcelHeightCm: null,
    };
    const weighed = async () => {
      const { parcel } = (await as(staff).range('BDG1').expect(200)).body;
      return [parcel.weightG, parcel.lengthCm, parcel.widthCm, parcel.heightCm];
    };
    expect(await listed()).toMatchObject(none);

    await as(staff).save('BDG1', {
      parcel_weight_g: 80,
      parcel_length_cm: 10,
      parcel_width_cm: 9,
      parcel_height_cm: 2,
    });
    expect(await listed()).toMatchObject({
      parcelWeightG: 80,
      parcelLengthCm: 10,
      parcelWidthCm: 9,
      parcelHeightCm: 2,
    });
    expect(await weighed()).toEqual([280, 10, 9, 2]);

    await as(staff).save('BDG1', {
      parcel_weight_g: '',
      parcel_length_cm: '',
      parcel_width_cm: '',
      parcel_height_cm: '',
    });
    expect(await listed()).toMatchObject(none);
    expect(await weighed()).toEqual([700, 30, 20, 15]);
  });
});

describe('POST /admin/products/:id/shipping-range', () => {
  it('gives the cheapest courier to each place, at the price checkout charges there', async () => {
    const { body } = await as(staff).range('PRZ1').expect(200);
    expect(body).toMatchObject({
      liveRates: true,
      priceCents: 3900,
      freeShippingThresholdCents: 7500,
      shipsFree: false,
      lowCents: 1140,
      highCents: 2710,
      parcel: { weightG: 700, lengthCm: 30, widthCm: 20, heightCm: 15 },
    });
    expect(body.destinations).toEqual([
      { place: 'Calgary, AB', live: true, carrier: 'UPS', service: 'Standard', cents: 1140 },
      { place: 'Toronto, ON', live: true, carrier: 'UPS', service: 'Standard', cents: 1680 },
      { place: 'Halifax, NS', live: true, carrier: 'UPS', service: 'Standard', cents: 1925 },
      { place: 'New York, NY', live: true, carrier: 'UPS', service: 'Standard', cents: 2710 },
    ]);
    const asked = easypost.calls.length;
    const quote = await http
      .post('/cart/quote')
      .send({
        items: [{ variationId: 'PRZ1_V', quantity: 1 }],
        shippingMethod: 'standard',
        country: 'CA',
        province: 'ON',
        postalCode: 'M5H 2N2',
      })
      .expect(200);
    expect(quote.body.shippingCents).toBe(1680);
    // the same parcel to the same place: checkout reuses the answer
    expect(easypost.calls).toHaveLength(asked);
  });

  it('keeps the full courier price when the item alone ships free', async () => {
    const { body } = await as(staff).range('FIG1').expect(200);
    expect(body).toMatchObject({ shipsFree: true, lowCents: 1140, highCents: 2710 });
  });

  it('prices a hidden product too', async () => {
    const { body } = await as(staff).range('HID1').expect(200);
    expect(body).toMatchObject({ priceCents: 1000, lowCents: 1140 });
  });

  it('leaves a place no courier answered for out of the range, and says so', async () => {
    delete prices['10007'];
    await as(staff).save('PRZ1', { parcel_weight_g: 410 });
    const { body } = await as(staff).range('PRZ1').expect(200);
    expect(body).toMatchObject({ liveRates: true, lowCents: 1140, highCents: 1925 });
    expect(body.destinations[3]).toMatchObject({ live: false, carrier: 'Spin Hobby', cents: 899 });
  });

  it('gives the flat price, marked as such, with live rates off', async () => {
    delete process.env.EASYPOST_API_KEY;
    const { body } = await as(staff).range('PRZ1').expect(200);
    expect(body).toMatchObject({ liveRates: false, lowCents: 899, highCents: 899 });
    expect(body.destinations.map((d: { live: boolean }) => d.live)).toEqual(Array(4).fill(false));
    expect(easypost.calls).toHaveLength(0);
  });

  it('refuses a product that does not exist, or has nothing to sell', async () => {
    await as(staff).range('NOPE').expect(404);
    await pglite.query(
      "insert into public.catalog_products (square_item_id, name) values ('BARE', 'No variation')",
    );
    const { body } = await as(staff).range('BARE').expect(400);
    expect(body.error).toMatch(/nothing to sell/);
  });
});

it('is for staff only', async () => {
  await as(shopper).sizes().expect(403);
  await as(shopper).range('PRZ1').expect(403);
  await http.get('/admin/shipping/packed-sizes').expect(401);
  await http.post('/admin/products/PRZ1/shipping-range').expect(401);
  expect(easypost.calls).toHaveLength(0);
});
