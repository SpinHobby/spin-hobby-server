import { createHmac } from 'node:crypto';
import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { MANUAL_ID_PREFIX } from '../../src/modules/catalog/manual-id.js';
import { OrderAlertsService } from '../../src/modules/orders/order-alerts.service.js';
import { mockFetch, seedProduct } from '../support/harness.js';
import { address, future, startShop } from '../support/shop.js';

/*
 * HOLD_PAYPAL_UNITS: a unit of a Square-stocked product sold through PayPal stays out of reach after Square's next stock update, which
 * never heard of that sale, until its order is shipped, refunded or cancelled, or 30 days after payment. Square, PayPal and Resend are
 * faked; each product is used by one test only.
 */
const shop = await startShop();
afterAll(async () => {
  delete process.env.HOLD_PAYPAL_UNITS;
  await shop.close();
});
const { http, pglite, owner, staff } = shop;
const alertsDone = () => shop.app.get(OrderAlertsService).idle();
const holdUnits = () => {
  process.env.HOLD_PAYPAL_UNITS = 'on';
};
beforeEach(() => {
  delete process.env.HOLD_PAYPAL_UNITS;
});

const unique = () => Math.random().toString(36).slice(2);
let n = 0;
const product = async (
  stock: number,
  options: { manual?: boolean; preorder?: boolean } = {},
): Promise<string> => {
  const id = `${options.manual ? MANUAL_ID_PREFIX : ''}PPS${++n}`;
  const variationId = await seedProduct(pglite, {
    id,
    name: `Figure ${id}`,
    category: 'Figures',
    priceCents: 5000,
    stock,
    ...(options.preorder
      ? { availability: 'preorder', orderBy: future(20), releaseMonth: '2027-06-01' }
      : {}),
  });
  if (options.manual)
    await pglite.query(
      "update public.catalog_products set source = 'manual' where square_item_id = $1",
      [id],
    );
  return variationId;
};
const cart = (variationId: string, quantity: number) => ({
  items: [{ variationId, quantity }],
  shippingMethod: 'standard',
  country: 'CA',
  province: 'AB',
});
const intent = (variationId: string, quantity = 1) =>
  http.post('/checkout/intent').send({
    quote: cart(variationId, quantity),
    email: 'buyer@example.com',
    billing: address,
    shipping: address,
  });
/** How many of the ten asked for a quote lets a shopper have. */
const available = async (variationId: string): Promise<number> =>
  (await http.post('/cart/quote').send(cart(variationId, 10)).expect(200)).body.lines[0]
    ?.quantity ?? 0;

const withProviders = async <T>(work: () => Promise<T>): Promise<T> => {
  const mock = mockFetch({
    '/v2/orders': () => ({ order: { id: `SQ-${unique()}` } }),
    // a PayPal refund (/v2/payments/captures/.../refund), which has to come before the Square charge its address also matches
    '/v2/payments/captures': () => ({ id: `REF-${unique()}`, status: 'COMPLETED' }),
    '/v2/payments': () => ({ payment: { id: `PAY-${unique()}`, status: 'COMPLETED' } }),
    '/v1/oauth2/token': () => ({ access_token: 'tok' }),
    '/capture': () => ({
      status: 'COMPLETED',
      purchase_units: [
        { payments: { captures: [{ id: `CAP-${unique()}`, status: 'COMPLETED' }] } },
      ],
      links: [],
    }),
    '/v2/checkout/orders': () => ({ id: `PP-${unique()}` }),
    'api.resend.com': () => ({ id: `e-${unique()}` }),
  });
  try {
    const result = await work();
    await alertsDone();
    return result;
  } finally {
    mock.restore();
  }
};
const provider = (name: 'square' | 'paypal') =>
  http
    .put('/admin/settings')
    .set('Authorization', owner.auth)
    .send({ payment_provider: name })
    .expect(200);
/** Buys the units through this provider and returns the paid order. */
const buy = async (through: 'square' | 'paypal', variationId: string, quantity = 1) => {
  await provider(through);
  return withProviders(async () => {
    const { orderId, paypalOrderId } = (await intent(variationId, quantity).expect(200)).body;
    await (
      through === 'paypal'
        ? http.post('/paypal/capture').send({ paypalOrderId })
        : http
            .post('/square/payments')
            .send({ orderId, email: 'buyer@example.com', sourceId: 'cnon:card' })
    ).expect(200);
    return orderId as number;
  });
};
/** Square's signed webhook with its count for a variation. */
const squareCount = async (variationId: string, quantity: number) => {
  const raw = JSON.stringify({
    event_id: `evt-${unique()}`,
    type: 'inventory.count.updated',
    created_at: new Date().toISOString(),
    data: {
      object: {
        inventory_counts: [
          { catalog_object_id: variationId, state: 'IN_STOCK', quantity: String(quantity) },
        ],
      },
    },
  });
  const signature = createHmac('sha256', 'whsec')
    .update('https://api.spinhobby.com/webhooks/square' + raw)
    .digest('base64');
  await withProviders(() =>
    http
      .post('/webhooks/square')
      .set('Content-Type', 'application/json')
      .set('x-square-hmacsha256-signature', signature)
      .send(raw)
      .expect(200),
  );
};
const paidDaysAgo = (orderId: number, days: number) =>
  pglite.query(
    'update public.orders set paid_at = now() - make_interval(days => $2::int) where id = $1',
    [orderId, days],
  );
const stockChecks = async (orderId: number) =>
  (
    await pglite.query<{ data: unknown }>(
      "select data from public.order_events where order_id = $1 and event_type = 'check_stock' order by id",
      [orderId],
    )
  ).rows.map((e) => e.data);

describe('with HOLD_PAYPAL_UNITS off (the default)', () => {
  it.each([undefined, '', 'off', 'true'])(
    'offers a PayPal unit again after the next Square stock update (%j)',
    async (value) => {
      if (value !== undefined) process.env.HOLD_PAYPAL_UNITS = value;
      const item = await product(1);
      await buy('paypal', item);
      expect(await available(item)).toBe(0);

      await squareCount(item, 1);
      expect(await available(item)).toBe(1);
      await withProviders(() => intent(item).expect(200));
    },
  );
});

describe('with HOLD_PAYPAL_UNITS on', () => {
  beforeEach(holdUnits);

  it('keeps the unit out of reach at quote and checkout after a Square stock update, until the order ships', async () => {
    const item = await product(1);
    const orderId = await buy('paypal', item);
    expect(await available(item)).toBe(0);

    await squareCount(item, 1);
    const quoted = (await http.post('/cart/quote').send(cart(item, 1)).expect(200)).body;
    expect(quoted.lines).toEqual([]);
    expect(quoted.warnings).toMatchObject([{ variationId: item, code: 'OUT_OF_STOCK' }]);
    await withProviders(() => intent(item).expect(409));

    await withProviders(() =>
      http
        .post(`/admin/orders/${orderId}/ship`)
        .set('Authorization', staff.auth)
        .send({ trackingNumber: 'CP123', carrier: 'Canada Post' })
        .expect(200),
    );
    expect(await available(item)).toBe(1);
  });

  it('refuses to charge an open checkout whose unit is held for a PayPal order', async () => {
    const item = await product(2);
    await buy('paypal', item);
    await provider('square');
    const { orderId } = (await withProviders(() => intent(item).expect(200))).body;

    // the other unit sells in person: the one Square still counts is the PayPal buyer's
    await squareCount(item, 1);
    const refused = await withProviders(() =>
      http
        .post('/square/payments')
        .send({ orderId, email: 'buyer@example.com', sourceId: 'cnon:card' })
        .expect(409),
    );
    expect(refused.body.code).toBe('ORDER_EXPIRED');
  });

  it('counts every unit of an order, once, before and after the stock update', async () => {
    const item = await product(5);
    await buy('paypal', item, 3);
    expect(await available(item)).toBe(2);
    await squareCount(item, 5);
    expect(await available(item)).toBe(2);
  });

  it.each([
    ['refunded', 'refund'],
    ['cancelled', 'cancel'],
  ])('frees the units once the order is %s', async (_, action) => {
    const item = await product(2);
    const orderId = await buy('paypal', item, 2);
    await squareCount(item, 2);
    expect(await available(item)).toBe(0);

    await withProviders(() =>
      http
        .post(`/admin/orders/${orderId}/${action}`)
        .set('Authorization', owner.auth)
        .send({})
        .expect(200),
    );
    expect(await available(item)).toBe(2);
  });

  it('stops counting an order 30 days after its payment', async () => {
    const item = await product(1);
    const orderId = await buy('paypal', item);
    await squareCount(item, 1);

    await paidDaysAgo(orderId, 29);
    expect(await available(item)).toBe(0);
    await paidDaysAgo(orderId, 31);
    expect(await available(item)).toBe(1);
  });

  it('never takes a unit paid through Square off twice', async () => {
    const item = await product(5);
    await buy('square', item, 2);
    expect(await available(item)).toBe(3);
    // Square's own count has the sale in it
    await squareCount(item, 3);
    expect(await available(item)).toBe(3);
  });

  it('never takes a hand-entered unit off twice: its sale came off the count when it was paid', async () => {
    const item = await product(5, { manual: true });
    await buy('paypal', item, 2);
    expect(await available(item)).toBe(3);
  });

  it('leaves pre-order units out, as Square stock is not what they are sold from', async () => {
    const item = await product(5, { preorder: true });
    const orderId = await buy('paypal', item, 2);
    await squareCount(item, 5);
    // the pre-order has closed and the product now sells from Square's stock
    await pglite.query(
      "update public.product_metadata set availability = 'auto', order_by_date = null where square_item_id = $1",
      [item.replace(/_V$/, '')],
    );
    expect(await available(item)).toBe(5);
    // the line itself is left out, not only the order's 'preorder_reserved' status
    await pglite.query("update public.orders set status = 'paid' where id = $1", [orderId]);
    expect(await available(item)).toBe(5);
  });
});

describe('the oversell alerts', () => {
  it.each(['off', 'on'])('flag the same order the same way with the setting %s', async (value) => {
    process.env.HOLD_PAYPAL_UNITS = value;
    const item = await product(2);
    const orderId = await buy('paypal', item, 2);
    await squareCount(item, 2);
    expect(await stockChecks(orderId)).toEqual([]);

    await squareCount(item, 1);
    expect(await stockChecks(orderId)).toEqual([
      {
        items: [
          {
            variation_id: item,
            name: `Figure ${item.replace(/_V$/, '')}`,
            quantity: 2,
            square_count: 1,
            sold_outside_square: 2,
            source: 'square_webhook',
          },
        ],
      },
    ]);
  });
});
