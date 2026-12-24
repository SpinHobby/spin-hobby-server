import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { mockFetch } from '../support/harness.js';
import { startShop } from '../support/shop.js';

const shop = await startShop();
afterAll(shop.close);
const { http, owner, staff, shopper, pglite } = shop;

const as = (who: { auth: string }) => ({
  sizes: () => http.get('/admin/shipping/packed-sizes').set('Authorization', who.auth),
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
    expect(body.usingDefault).toEqual([
      { id: 'BDG1', name: 'Can Badge Set', category: 'Badges & Acrylics' },
      { id: 'OLD1', name: 'Closed Pre-order Plush', category: 'Plushies' },
      { id: 'PRZ1', name: 'Miku Prize Figure', category: 'Prize Figures' },
    ]);
    expect((await http.get('/products').expect(200)).body.total).toBe(body.total);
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
