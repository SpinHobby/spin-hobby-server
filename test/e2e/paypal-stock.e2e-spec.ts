import { createHmac } from 'node:crypto';
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { Db } from '../../src/database/db.service.js';
import { MANUAL_ID_PREFIX } from '../../src/modules/catalog/manual-id.js';
import { OrderAlertsService } from '../../src/modules/orders/order-alerts.service.js';
import { QuoteService } from '../../src/modules/orders/quote.service.js';
import { mockFetch, seedProduct } from '../support/harness.js';
import { address, future, startShop } from '../support/shop.js';

/*
 * HOLD_PAYPAL_UNITS: a unit of a Square-stocked product sold through PayPal stays out of reach after Square's next stock update, which
 * never heard of that sale, until its order is shipped, refunded or cancelled, or 30 days after payment (longer when it waits for a pre-order). Square, PayPal and Resend are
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
/** With `beside`, one unit of that variation (a pre-order) in the same cart. */
const intent = (variationId: string, quantity = 1, beside?: string) =>
  http.post('/checkout/intent').send({
    quote: {
      ...cart(variationId, quantity),
      ...(beside && {
        items: [
          { variationId, quantity },
          { variationId: beside, quantity: 1 },
        ],
      }),
    },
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
const buy = async (
  through: 'square' | 'paypal',
  variationId: string,
  quantity = 1,
  beside?: string,
) => {
  await provider(through);
  return withProviders(async () => {
    const { orderId, paypalOrderId } = (await intent(variationId, quantity, beside).expect(200))
      .body;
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

/** The product's release month, as a whole month this many months from now, or none. */
const releaseIn = (variationId: string, months: number | null) =>
  pglite.query(
    `update public.product_metadata
        set release_month = case when $2::int is null then null
                                 else (date_trunc('month', now()) + make_interval(months => $2::int))::date end
      where square_item_id = $1`,
    [variationId.replace(/_V$/, ''), months],
  );
const act = (orderId: number, action: string, body: object = {}) =>
  withProviders(() =>
    http
      .post(`/admin/orders/${orderId}/${action}`)
      .set('Authorization', owner.auth)
      .send(body)
      .expect(200),
  );
/** An in-stock unit and a pre-order bought together through PayPal, after Square's next stock update. */
const mixed = async (stock = 1, quantity = stock) => {
  const item = await product(stock);
  const preorder = await product(0, { preorder: true });
  const orderId = await buy('paypal', item, quantity, preorder);
  await squareCount(item, stock);
  return { item, preorder, orderId };
};

describe('an in-stock unit bought through PayPal beside a pre-order', () => {
  it('can be bought again after a Square stock update with the setting off', async () => {
    const { item } = await mixed();
    expect(await available(item)).toBe(1);
    await withProviders(() => intent(item).expect(200));
  });

  describe('with HOLD_PAYPAL_UNITS on', () => {
    beforeEach(holdUnits);

    it('is held at quote and checkout until the whole order ships', async () => {
      const { item, orderId } = await mixed(3, 2);
      expect(
        (await pglite.query('select status from public.orders where id = $1', [orderId])).rows,
      ).toEqual([{ status: 'preorder_reserved' }]);
      expect(await available(item)).toBe(1);
      await withProviders(() => intent(item, 2).expect(409));
      await squareCount(item, 3);
      expect(await available(item)).toBe(1);

      await act(orderId, 'ship', { trackingNumber: 'CP123', carrier: 'Canada Post' });
      expect(await available(item)).toBe(3);
    });

    it.each([
      ['a full refund that puts the items back', 'refund', { restock: true }],
      ['a full refund that does not', 'refund', { restock: false }],
      ['a cancel', 'cancel', {}],
    ])('is free again after %s', async (_, action, body) => {
      const { item, orderId } = await mixed(2);
      expect(await available(item)).toBe(0);
      await act(orderId, action, body);
      expect(await available(item)).toBe(2);
    });

    it('stays held after a part refund, which does not say which units it was for', async () => {
      const { item, orderId } = await mixed(2);
      await act(orderId, 'refund', { amountCents: 5000 });
      expect(await available(item)).toBe(0);
    });

    it('is free again once its order is recorded as back on sale', async () => {
      const { item, orderId } = await mixed();
      expect(await available(item)).toBe(0);
      await pglite.query('update public.orders set restocked_at = now() where id = $1', [orderId]);
      expect(await available(item)).toBe(1);
      await withProviders(() => intent(item).expect(200));
    });

    it('is held while the pre-order is still to come, and for 30 days after its release month', async () => {
      const { item, preorder, orderId } = await mixed();
      await paidDaysAgo(orderId, 400);
      await releaseIn(preorder, 2);
      expect(await available(item)).toBe(0);
      await releaseIn(preorder, 0); // this month: ends and then 30 days more
      expect(await available(item)).toBe(0);
      await releaseIn(preorder, -3);
      expect(await available(item)).toBe(1);
      // a release month in the past never shortens the ordinary 30 days
      await paidDaysAgo(orderId, 29);
      expect(await available(item)).toBe(0);
    });

    it('is held for 180 days after payment when the pre-order has no release month', async () => {
      const { item, preorder, orderId } = await mixed();
      await releaseIn(preorder, null);
      await paidDaysAgo(orderId, 179);
      expect(await available(item)).toBe(0);
      await paidDaysAgo(orderId, 181);
      expect(await available(item)).toBe(1);
      // no row of dates at all counts the same
      await pglite.query('delete from public.product_metadata where square_item_id = $1', [
        preorder.replace(/_V$/, ''),
      ]);
      await paidDaysAgo(orderId, 179);
      expect(await available(item)).toBe(0);
    });

    it('waits for the latest of several pre-orders', async () => {
      const { item, preorder, orderId } = await mixed();
      const later = await product(0, { preorder: true });
      await pglite.query(
        `insert into public.order_items (order_id, square_item_id, square_variation_id, name, unit_price_cents, quantity, is_preorder)
         values ($1, $2, $3, 'Later', 5000, 1, true)`,
        [orderId, later.replace(/_V$/, ''), later],
      );
      await releaseIn(preorder, -4);
      await releaseIn(later, 1);
      await paidDaysAgo(orderId, 200);
      expect(await available(item)).toBe(0);
      await releaseIn(later, -4);
      expect(await available(item)).toBe(1);
    });

    it('is never taken off twice when it was paid through Square or entered by hand', async () => {
      const item = await product(5);
      const preorder = await product(0, { preorder: true });
      await buy('square', item, 2, preorder);
      await squareCount(item, 3);
      expect(await available(item)).toBe(3);
      const manual = await product(5, { manual: true });
      await buy('paypal', manual, 2, preorder);
      expect(await available(manual)).toBe(3);
    });

    it('does not stand in the way of the buyer’s own open checkout', async () => {
      const { item } = await mixed(2, 1);
      await provider('square');
      const { orderId, holdToken } = (await withProviders(() => intent(item).expect(200))).body;
      const own = await http
        .post('/cart/quote')
        .send({ ...cart(item, 1), holdToken })
        .expect(200);
      expect(own.body.lines).toMatchObject([{ variationId: item, quantity: 1 }]);
      expect(await available(item)).toBe(0);
      await withProviders(() =>
        http
          .post('/square/payments')
          .send({ orderId, email: 'buyer@example.com', sourceId: 'cnon:card' })
          .expect(200),
      );
    });
  });
});

it('finds the held units through the indexes, in a shop with thousands of orders', async () => {
  const item = await product(50);
  const preorder = await product(0, { preorder: true });
  await pglite.query(
    `with made as (
       insert into public.orders (status, provider, subtotal_cents, shipping_cents, total_cents, shipping_method,
                                  billing_email, billing_address, shipping_address, paid_at)
       select case when n % 3 = 0 then 'preorder_reserved' else 'shipped' end::public.order_status, 'paypal', 1, 0, 1, 'standard',
              'load@example.com', '{}', '{}', now() - interval '60 days'
         from generate_series(1, 4000) n
       returning id, status),
     pre as (
       insert into public.order_items (order_id, square_item_id, square_variation_id, name, unit_price_cents, quantity, is_preorder)
       select id, $2, $2 || '_V', 'Pre-order', 1, 1, true from made)
     insert into public.order_items (order_id, square_item_id, square_variation_id, name, unit_price_cents, quantity)
     select id, $1, case when id % 200 = 0 then $1 || '_V' else 'ELSE_' || (id % 200) end, 'Figure', 1, 1 from made`,
    [item.replace(/_V$/, ''), preorder.replace(/_V$/, '')],
  );
  await pglite.exec('analyze');
  holdUnits();
  // the very query the quote asks
  const db = shop.app.get(Db);
  const asked = vi.spyOn(db, 'many');
  await shop.app.get(QuoteService).held([item]);
  const [sql, params] = asked.mock.calls[0];
  asked.mockRestore();
  const plan = await pglite.query<{ 'QUERY PLAN': string }>(`explain analyze ${sql}`, params);
  const text = plan.rows.map((r) => r['QUERY PLAN']).join('\n');
  expect(text).not.toMatch(/Seq Scan on (orders|order_items)/);
  expect(await available(item)).toBeLessThan(50);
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
