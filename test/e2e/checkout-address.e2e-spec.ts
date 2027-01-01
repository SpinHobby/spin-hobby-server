import { afterAll, describe, expect, it } from 'vitest';
import { mockFetch } from '../support/harness.js';
import { address, startShop } from '../support/shop.js';

const shop = await startShop();
afterAll(shop.close);
const { http, pglite } = shop;
// the test shop takes PayPal: an accepted checkout opens a (pretend) PayPal order
let paypalOrders = 0;
const paypal = mockFetch({
  '/v1/oauth2/token': () => ({ access_token: 'tok' }),
  '/v2/checkout/orders': () => ({ id: `PP-ADDR-${++paypalOrders}` }),
});
afterAll(paypal.restore);

// Miku Prize Figure: $39.00, under the free-shipping threshold, so standard shipping is $8.99
const GOODS = 3900 + 899;
const toronto = { ...address, city: 'Toronto', province: 'ON', postalCode: 'M4W 3G9' };

const intent = (shipping: Record<string, unknown>, quote: Record<string, unknown> = {}) =>
  http.post('/checkout/intent').send({
    quote: {
      items: [{ variationId: 'PRZ1_V', quantity: 1 }],
      shippingMethod: 'standard',
      country: shipping.country,
      province: shipping.province,
      ...quote,
    },
    email: 'buyer@example.com',
    billing: address,
    shipping,
  });
const order = async (id: number) =>
  (await pglite.query<any>('select * from public.orders where id = $1', [id])).rows[0];

describe('checkout addresses: tax follows the real address', () => {
  it('refuses an Ontario postal code with Alberta chosen, naming the postal code and the province', async () => {
    const res = await intent({ ...toronto, province: 'AB' }).expect(400);
    expect(res.body.error).toBe(
      'Shipping address: the postal code M4W 3G9 is in Ontario, but the province chosen is Alberta. Check the postal code and the province.',
    );
  });

  it('accepts the matching pair and taxes it for that province (13% HST in Ontario)', async () => {
    const res = await intent({ ...toronto, postalCode: 'm4w3g9' }).expect(200);
    expect(await order(res.body.orderId)).toMatchObject({
      tax_cents: Math.round(GOODS * 0.13),
      total_cents: GOODS + Math.round(GOODS * 0.13),
      shipping_address: expect.objectContaining({ province: 'ON', postalCode: 'M4W 3G9' }),
    });
  });

  it('stores only the fields an address has, whatever else was sent', async () => {
    const res = await http
      .post('/checkout/intent')
      .send({
        quote: {
          items: [{ variationId: 'PRZ1_V', quantity: 1 }],
          shippingMethod: 'standard',
          country: address.country,
          province: address.province,
        },
        email: 'buyer@example.com',
        billing: { ...address, note: 'x'.repeat(1024 * 1024) },
        shipping: { ...address, note: 'y' },
      })
      .expect(200);
    expect(await order(res.body.orderId)).toMatchObject({
      billing_address: address,
      shipping_address: address,
    });
    const { billing_address, shipping_address } = await order(res.body.orderId);
    expect(Object.keys(billing_address).sort()).toEqual(Object.keys(address).sort());
    expect(Object.keys(shipping_address).sort()).toEqual(Object.keys(address).sort());
  });

  it("prices a quote made for another province at the address's own tax before any order is made", async () => {
    const res = await intent(toronto, { province: 'AB' }).expect(409);
    expect(res.body).toMatchObject({
      code: 'CART_CHANGED',
      quote: { taxCents: Math.round(GOODS * 0.13) },
    });
    const usQuote = await intent(toronto, { country: 'US', province: 'WA' }).expect(409);
    expect(usQuote.body.quote.taxCents).toBe(Math.round(GOODS * 0.13));
  });

  it.each(['NT', 'NU'])('accepts the shared X prefix for %s', async (province) => {
    const res = await intent({
      ...address,
      city: 'Iqaluit',
      province,
      postalCode: 'X0A 0H0',
    }).expect(200);
    expect((await order(res.body.orderId)).tax_cents).toBe(Math.round(GOODS * 0.05));
  });

  it('names both territories when an X postal code comes with a province', async () => {
    const res = await intent({ ...address, province: 'YT', postalCode: 'X1A 2P5' }).expect(400);
    expect(res.body.error).toContain(
      'the postal code X1A 2P5 is in the Northwest Territories or Nunavut, but the province chosen is Yukon',
    );
  });

  it.each([
    [
      { postalCode: 'W1A 1A1' },
      "the postal code W1A 1A1 isn't a Canadian postal code. Check the postal code",
    ],
    [{ postalCode: 'T5J' }, 'enter the postal code as A1A 1A1'],
    [{ postalCode: '' }, 'enter the postal code as A1A 1A1'],
    [{ province: 'ZZ' }, 'choose a province or territory'],
    [{ province: '' }, 'choose a province or territory'],
    [{ country: 'MX' }, 'we ship to Canada and the United States only'],
  ])('refuses a bad Canadian address %j', async (change, message) => {
    const res = await intent({ ...address, ...change }, { country: 'CA', province: 'AB' }).expect(
      400,
    );
    expect(res.body.error).toBe(`Shipping address: ${message}.`);
  });

  const seattle = {
    ...address,
    city: 'Seattle',
    province: 'WA',
    postalCode: '98101',
    country: 'US',
  };

  it('accepts a US address with a five-digit ZIP or ZIP+4', async () => {
    await intent(seattle).expect(200);
    const plus4 = await intent({ ...seattle, postalCode: '981011234' }).expect(200);
    expect((await order(plus4.body.orderId)).shipping_address.postalCode).toBe('98101-1234');
  });

  it.each([
    [{ postalCode: '9810' }, 'enter the ZIP code as 12345 or 12345-6789'],
    [{ postalCode: 'T5J 0N3' }, 'enter the ZIP code as 12345 or 12345-6789'],
    [{ postalCode: '' }, 'enter the ZIP code as 12345 or 12345-6789'],
    [{ province: 'ZZ' }, 'choose a state'],
    [{ province: 'ON' }, 'choose a state'],
    [{ province: '' }, 'choose a state'],
  ])('refuses a bad US address %j', async (change, message) => {
    const res = await intent({ ...seattle, ...change }, { country: 'US', province: 'WA' }).expect(
      400,
    );
    expect(res.body.error).toBe(`Shipping address: ${message}.`);
  });

  it.each([
    ['firstName', 'first name'],
    ['lastName', 'last name'],
    ['address1', 'street address'],
    ['city', 'city'],
  ])('refuses an empty %s', async (field, name) => {
    for (const empty of ['', '   ', undefined]) {
      const res = await intent({ ...address, [field]: empty }).expect(400);
      expect(res.body.error).toBe(`Shipping address: enter the ${name}.`);
    }
  });

  it('checks the billing address too, and refuses empty ones', async () => {
    const res = await http
      .post('/checkout/intent')
      .send({
        quote: {
          items: [{ variationId: 'PRZ1_V', quantity: 1 }],
          shippingMethod: 'standard',
          country: 'CA',
          province: 'AB',
        },
        email: 'buyer@example.com',
        billing: { ...toronto, province: 'BC' },
        shipping: address,
      })
      .expect(400);
    expect(res.body.error).toMatch(/^Billing address: the postal code M4W 3G9 is in Ontario/);
    const empty = await http
      .post('/checkout/intent')
      .send({
        quote: {
          items: [{ variationId: 'PRZ1_V', quantity: 1 }],
          shippingMethod: 'standard',
          country: 'CA',
          province: 'AB',
        },
        email: 'buyer@example.com',
        billing: {},
        shipping: {},
      })
      .expect(400);
    expect(empty.body.error).toBe('Billing address: enter the first name.');
  });

  it('keeps the quote forgiving while the buyer is typing', async () => {
    await http
      .post('/cart/quote')
      .send({
        items: [{ variationId: 'PRZ1_V', quantity: 1 }],
        shippingMethod: 'standard',
        country: 'CA',
        province: 'AB',
        postalCode: 'M4W 3G9',
      })
      .expect(200);
  });
});
