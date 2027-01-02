import { afterAll, describe, expect, it, vi } from 'vitest';
import { mockFetch, seedProduct } from '../support/harness.js';
import { address, future, startShop } from '../support/shop.js';
import { SquareCatalogClient } from '../../src/integrations/square/square-catalog.client.js';
import { SquareSyncService } from '../../src/modules/square-sync/square-sync.service.js';
import { OrderAlertsService } from '../../src/modules/orders/order-alerts.service.js';
import { RefundCheckService } from '../../src/modules/admin/orders/refund-check.service.js';

/*
 * Refunds and cancels in the admin (OrderRefundsService): partial refunds that add up, a refundable remainder computed from what was
 * really refunded, provider calls that are never repeated, and a refunded or cancelled one-of-a-kind item put back on sale once.
 */
const shop = await startShop();
afterAll(shop.close);
const { http, pglite, owner, staff } = shop;

const BUYER = 'fan@example.com';
const unique = () => Math.random().toString(36).slice(2, 10);

/** A hand-entered product (our own stock is its only count) and a product stocked in Square. */
const KEY = await seedProduct(pglite, {
  id: 'manual-KEY1',
  name: 'Hand-entered Keychain',
  category: 'Other',
  priceCents: 2500,
  stock: 1,
});
await pglite.query(
  "update public.catalog_products set source = 'manual' where square_item_id = 'manual-KEY1'",
);
const SQR = await seedProduct(pglite, {
  id: 'SQR1',
  name: 'Square One-off Figure',
  category: 'Scale Figures',
  priceCents: 4000,
  stock: 1,
});
const PRE = await seedProduct(pglite, {
  id: 'PRE1',
  name: 'Pre-order Plush',
  category: 'Plushies',
  priceCents: 3000,
  availability: 'preorder',
  orderBy: future(10),
});

interface Fakes {
  /** PayPal's or Square's answer to a refund. */
  refund?: () => unknown;
  /** Their answer when asked what became of a refund they accepted. */
  lookUp?: () => unknown;
  /** Square's answer to the restock adjustment. */
  inventory?: () => unknown;
}
/** PayPal, Square and Resend, faked; every call is kept in `calls`. */
const providers = (fakes: Fakes = {}) =>
  mockFetch({
    '/v1/oauth2/token': () => ({ access_token: 'tok' }),
    '/captures/': () => fakes.refund?.() ?? { id: `R-${unique()}`, status: 'COMPLETED' },
    '/capture': (_init, url) => ({
      status: 'COMPLETED',
      purchase_units: [
        { payments: { captures: [{ id: `CAP-${/orders\/([^/]+)\//.exec(url)![1]}` }] } },
      ],
      links: [],
    }),
    '/v2/checkout/orders': () => ({ id: `PP-${unique()}` }),
    '/v2/payments/refunds/': () => fakes.lookUp?.(),
    '/v2/refunds/': () => fakes.lookUp?.(),
    '/v2/refunds': () =>
      fakes.refund?.() ?? { refund: { id: `SQR-${unique()}`, status: 'COMPLETED' } },
    '/v2/inventory/changes/batch-create': () => fakes.inventory?.() ?? { counts: [] },
    '/v2/inventory/changes/batch-retrieve': () => ({ changes: [] }),
    '/v2/orders': () => ({ order: { id: `SQ-${unique()}` } }),
    '/v2/payments': () => ({
      payment: { id: `PAY-${unique()}`, status: 'COMPLETED', receipt_url: 'https://sq/r' },
    }),
    'api.resend.com': () => ({ id: `e-${unique()}` }),
  });
type Fake = ReturnType<typeof providers>;
const callsTo = (m: Fake, part: string) => m.calls.filter((c) => c.url.includes(part));
const refundMails = (m: Fake) =>
  callsTo(m, 'api.resend.com').filter(
    (c) => c.body.to[0] === BUYER && /refund/i.test(c.body.subject as string),
  );

const usePayments = (provider: 'paypal' | 'square') =>
  http
    .put('/admin/settings')
    .set('Authorization', owner.auth)
    .send({ payment_provider: provider })
    .expect(200);

/** A checkout for these variations, left unpaid. */
const checkout = (variationIds: string[]) =>
  http.post('/checkout/intent').send({
    quote: {
      items: variationIds.map((variationId) => ({ variationId, quantity: 1 })),
      shippingMethod: 'standard',
      country: 'CA',
      province: 'AB',
    },
    email: BUYER,
    billing: address,
    shipping: address,
  });

/** Buys these variations through the real checkout, paid by `provider`; returns the order as the admin sees it. */
async function buy(variationIds: string[], provider: 'paypal' | 'square') {
  await usePayments(provider);
  const fake = providers();
  try {
    const intent = await checkout(variationIds).expect(200);
    if (provider === 'paypal')
      await http
        .post('/paypal/capture')
        .send({ paypalOrderId: intent.body.paypalOrderId })
        .expect(200);
    else
      await http
        .post('/square/payments')
        .send({ orderId: intent.body.orderId, email: BUYER, sourceId: 'cnon:ok' })
        .expect(200);
    return order(intent.body.orderId);
  } finally {
    fake.restore();
  }
}

const order = async (id: number) =>
  (await http.get(`/admin/orders/${id}`).set('Authorization', staff.auth).expect(200)).body.order;
/** The order's history, without the receipt's own line. */
const events = async (id: number) =>
  (await order(id)).order_events
    .map((e: any) => e.event_type)
    .filter((type: string) => type !== 'confirmation_emailed');
/** Refunds what is left without restocking, so the figure is no longer held by a paid order in the next tests. */
const settle = async (id: number) => {
  const fake = providers();
  try {
    await refund(id, { restock: false }).expect(200);
  } finally {
    fake.restore();
  }
};
const stock = async (variationId: string) =>
  (
    await pglite.query<{ quantity: number }>(
      'select quantity from public.inventory_snapshots where square_variation_id = $1',
      [variationId],
    )
  ).rows[0].quantity;
const setStock = (variationId: string, quantity: number) =>
  pglite.query(
    'update public.inventory_snapshots set quantity = $2 where square_variation_id = $1',
    [variationId, quantity],
  );
const refund = (id: number, body: object = {}, who = owner) =>
  http.post(`/admin/orders/${id}/refund`).set('Authorization', who.auth).send(body);
const cancel = (id: number, body: object = {}, who = owner) =>
  http.post(`/admin/orders/${id}/cancel`).set('Authorization', who.auth).send(body);

describe('a full refund puts the items back on sale', () => {
  it('restocks a hand-entered and a Square-stocked item exactly once, and a replay restocks nothing', async () => {
    await setStock(KEY, 1);
    const paid = await buy([KEY, SQR], 'square');
    expect(paid.status).toBe('paid');
    expect(await stock(KEY)).toBe(0); // our own stock took the hand-entered unit at payment; Square took its own

    const fake = providers();
    try {
      const res = await refund(paid.id, { restock: true, requestKey: 'full-restock-1' }).expect(
        200,
      );
      expect(res.body).toMatchObject({
        status: 'refunded',
        amountCents: paid.total_cents,
        refundedCents: paid.total_cents,
        remainingCents: 0,
        restocked: true,
        customerEmailed: true,
      });
      expect(await stock(KEY)).toBe(1);
      // what the paid Square order took, added back the way a cancelled eBay sale's units are (SquareCatalogClient.adjustStock):
      // only the Square-catalog line, NONE to IN_STOCK at the shop's location
      const [adjust] = callsTo(fake, '/v2/inventory/changes/batch-create');
      expect(adjust.body).toMatchObject({
        idempotency_key: `spin-hobby-restock-${paid.id}-${SQR}`,
        changes: [
          {
            type: 'ADJUSTMENT',
            adjustment: {
              catalog_object_id: SQR,
              from_location_id: 'LOC1',
              to_location_id: 'LOC1',
              from_state: 'NONE',
              to_state: 'IN_STOCK',
              quantity: '1',
            },
          },
        ],
      });
      expect(callsTo(fake, '/v2/refunds')[0].body).toMatchObject({
        idempotency_key: `spin-hobby-refund-${paid.id}-n1`,
        amount_money: { amount: paid.total_cents, currency: 'CAD' },
      });

      // the same press again: nothing is refunded, restocked or emailed twice
      const again = await refund(paid.id, { restock: true, requestKey: 'full-restock-1' }).expect(
        200,
      );
      expect(again.body).toMatchObject({ replayed: true, restocked: true, customerEmailed: false });
      expect(await stock(KEY)).toBe(1);
      expect(callsTo(fake, '/v2/refunds')).toHaveLength(1);
      expect(callsTo(fake, '/v2/inventory/changes/batch-create')).toHaveLength(1);
      expect(refundMails(fake)).toHaveLength(1);
    } finally {
      fake.restore();
    }
    expect(await events(paid.id)).toEqual(['created', 'paid', 'refunded', 'restocked']);
    // and the unit can be bought again (that checkout is then let go, so the next test starts from one unit)
    await usePayments('paypal');
    const fake2 = providers();
    try {
      const next = await checkout([KEY]).expect(200);
      await cancel(next.body.orderId, {}, staff).expect(200);
    } finally {
      fake2.restore();
    }
  });

  it('a PayPal order never touched Square, so its restock leaves Square alone', async () => {
    await setStock(KEY, 1);
    const paid = await buy([KEY, SQR], 'paypal');
    const fake = providers();
    try {
      await refund(paid.id, { restock: true }).expect(200);
      expect(await stock(KEY)).toBe(1);
      expect(callsTo(fake, '/v2/inventory')).toHaveLength(0);
      expect(callsTo(fake, '/captures/')[0].body.amount.value).toBe(
        (paid.total_cents / 100).toFixed(2),
      );
    } finally {
      fake.restore();
    }
  });

  it('when Square refuses the restock, our own stock is back at once and "Put items back on sale" finishes it once', async () => {
    await setStock(KEY, 1);
    const paid = await buy([KEY, SQR], 'square');
    let squareDown = true;
    const fake = providers({
      inventory: () =>
        squareDown
          ? new Response(JSON.stringify({ errors: [{ detail: 'Service unavailable' }] }), {
              status: 503,
            })
          : { counts: [] },
    });
    const restock = (who = owner) =>
      http.post(`/admin/orders/${paid.id}/restock`).set('Authorization', who.auth);
    try {
      const first = await refund(paid.id, { restock: true, requestKey: 'restock-retry-1' }).expect(
        200,
      );
      expect(first.body).toMatchObject({ status: 'refunded', restocked: false });
      expect(first.body.restockError).toEqual(expect.any(String));
      // the hand-entered unit does not wait for Square's
      expect(await stock(KEY)).toBe(1);
      expect((await order(paid.id)).restocked_at).toBeNull();

      // a new refund press is refused (nothing is left to refund), and staff can't restock
      await refund(paid.id, { restock: true, requestKey: 'restock-retry-2' }).expect(400);
      await restock(staff).expect(403);

      squareDown = false;
      const retry = await restock().expect(200);
      expect(retry.body).toMatchObject({ success: true, status: 'refunded', restocked: true });
      expect(await stock(KEY)).toBe(1); // our own unit is not added twice
      // every try (the Square SDK retries a 503 itself) sends the same key and body, so Square applies it once
      const adjustments = callsTo(fake, '/v2/inventory/changes/batch-create');
      expect(adjustments.length).toBeGreaterThanOrEqual(2);
      for (const a of adjustments) expect(a.body).toEqual(adjustments[0].body);
      expect(callsTo(fake, '/v2/refunds')).toHaveLength(1);

      // pressing it again, or replaying the first refund, changes nothing
      expect((await restock().expect(200)).body).toMatchObject({ restocked: true, replayed: true });
      await refund(paid.id, { restock: true, requestKey: 'restock-retry-1' }).expect(200);
      expect(callsTo(fake, '/v2/inventory/changes/batch-create')).toHaveLength(adjustments.length);
      expect(await stock(KEY)).toBe(1);
    } finally {
      fake.restore();
    }
    expect(await events(paid.id)).toEqual([
      'created',
      'paid',
      'refunded',
      'restock_failed',
      'restocked',
    ]);
  });

  it('"Put items back on sale" still works when Square was down for days', async () => {
    const paid = await buy([SQR], 'square');
    let squareDown = true;
    const fake = providers({
      inventory: () =>
        squareDown
          ? new Response(JSON.stringify({ errors: [{ detail: 'Service unavailable' }] }), {
              status: 400,
            })
          : { counts: [] },
    });
    try {
      await refund(paid.id, { restock: true }).expect(200);
      await pglite.query(
        "update public.orders set shop_restocked_at = now() - interval '2 days' where id = $1",
        [paid.id],
      );
      squareDown = false;
      const restock = () =>
        http.post(`/admin/orders/${paid.id}/restock`).set('Authorization', owner.auth).expect(200);
      expect((await restock()).body).toMatchObject({ restocked: true });
      const sent = callsTo(fake, '/v2/inventory/changes/batch-create');
      const { occurred_at } = sent.at(-1)!.body.changes[0].adjustment;
      expect(Date.now() - Date.parse(occurred_at)).toBeLessThan(24 * 60 * 60_000); // all Square takes
      await restock();
      expect(callsTo(fake, '/v2/inventory/changes/batch-create')).toHaveLength(sent.length);
    } finally {
      fake.restore();
    }
  });

  it('a refund that leaves restock out (the older Refund button) restocks nothing; "Put items back on sale" does it later', async () => {
    await setStock(KEY, 1);
    const paid = await buy([KEY], 'paypal');
    const restock = (id: number) =>
      http.post(`/admin/orders/${id}/restock`).set('Authorization', owner.auth);
    const fake = providers();
    try {
      const res = await refund(paid.id).expect(200);
      expect(res.body).toMatchObject({ status: 'refunded', restocked: false });
      expect(await stock(KEY)).toBe(0);
      expect((await restock(paid.id).expect(200)).body).toMatchObject({ restocked: true });
      expect(await stock(KEY)).toBe(1);
      await restock(paid.id).expect(200);
      expect(await stock(KEY)).toBe(1);
    } finally {
      fake.restore();
    }
    expect(await events(paid.id)).toEqual(['created', 'paid', 'refunded', 'restocked']);
    // an order that is not fully refunded can't be restocked this way
    const open = await buy([SQR], 'paypal');
    await restock(open.id).expect(409);
    await settle(open.id);
  });

  it('without restock the stock is unchanged', async () => {
    await setStock(KEY, 1);
    const paid = await buy([KEY, SQR], 'square');
    const fake = providers();
    try {
      const res = await refund(paid.id, { restock: false }).expect(200);
      expect(res.body).toMatchObject({ status: 'refunded', restocked: false });
      expect(await stock(KEY)).toBe(0);
      expect(callsTo(fake, '/v2/inventory')).toHaveLength(0);
    } finally {
      fake.restore();
    }
    expect(await events(paid.id)).not.toContain('restocked');
  });

  it('a shipped order is not restocked unless staff ask for it', async () => {
    await setStock(KEY, 1);
    const paid = await buy([KEY], 'paypal');
    const fake = providers();
    try {
      await http
        .post(`/admin/orders/${paid.id}/ship`)
        .set('Authorization', staff.auth)
        .send({ trackingNumber: 'CP1' })
        .expect(200);
      const res = await refund(paid.id).expect(200);
      expect(res.body).toMatchObject({ status: 'refunded', restocked: false });
      expect(await stock(KEY)).toBe(0);
    } finally {
      fake.restore();
    }
  });

  it('a shipped order that came back can be restocked on request', async () => {
    await setStock(KEY, 1);
    const paid = await buy([KEY], 'paypal');
    const fake = providers();
    try {
      await http
        .post(`/admin/orders/${paid.id}/ship`)
        .set('Authorization', staff.auth)
        .send({ trackingNumber: 'CP2' })
        .expect(200);
      expect((await refund(paid.id, { restock: true }).expect(200)).body.restocked).toBe(true);
      expect(await stock(KEY)).toBe(1);
    } finally {
      fake.restore();
    }
  });
});

describe('items of a product that was moved to Square since the order', () => {
  /** A hand-entered product with this many units; `moved` is its variation in Square once moveToSquare has run. */
  const handEntered = async (stockCount: number) => {
    const id = `manual-MV-${unique()}`;
    const name = `Moved Figure ${id}`;
    const variation = await seedProduct(pglite, {
      id,
      name,
      category: 'Other',
      priceCents: 2000,
      stock: stockCount,
    });
    await pglite.query(
      "update public.catalog_products set source = 'manual' where square_item_id = $1",
      [id],
    );
    return { id, name, variation, squareId: `SQ-${id}`, moved: `SQ-${id}_V` };
  };
  /** Presses Move to Square, with Square's side and the sync that brings the new item back faked. */
  const moveToSquare = async (product: Awaited<ReturnType<typeof handEntered>>) => {
    const catalog = shop.app.get(SquareCatalogClient);
    const item = { id: product.squareId };
    const spies = [
      vi.spyOn(catalog, 'getOrCreateCategoryId').mockResolvedValue('CAT'),
      vi.spyOn(catalog, 'createLocationItem').mockResolvedValue(item),
      vi.spyOn(catalog, 'getItem').mockResolvedValue({
        item: { ...item, type: 'ITEM', itemData: { variations: [{ id: product.moved }] } },
        relatedObjects: [],
      } as never),
      vi.spyOn(catalog, 'setInitialInventoryCount').mockResolvedValue(null),
      vi.spyOn(shop.app.get(SquareSyncService), 'syncItems').mockImplementation(async () => {
        await seedProduct(pglite, {
          id: product.squareId,
          name: product.name,
          category: 'Other',
          priceCents: 2000,
          stock: await stock(product.variation),
        });
        return undefined as never;
      }),
    ];
    try {
      await http
        .post(`/admin/products/${product.id}/transfer-to-square`)
        .set('Authorization', owner.auth)
        .expect(200);
    } finally {
      for (const spy of spies) spy.mockRestore();
    }
  };
  const adjustments = (m: Fake) =>
    callsTo(m, '/v2/inventory/changes/batch-create').map((c) => ({
      key: c.body.idempotency_key,
      variation: c.body.changes[0].adjustment.catalog_object_id,
      quantity: c.body.changes[0].adjustment.quantity,
    }));
  const restock = (id: number) =>
    http.post(`/admin/orders/${id}/restock`).set('Authorization', owner.auth);

  it('go back into Square’s count once, and those of one still ours into our own', async () => {
    await setStock(KEY, 1);
    const figure = await handEntered(1);
    const paid = await buy([figure.variation, KEY], 'square');
    await moveToSquare(figure);
    const fake = providers();
    try {
      const body = { requestKey: `moved-${paid.id}` };
      expect((await cancel(paid.id, body).expect(200)).body).toMatchObject({ restocked: true });
      await cancel(paid.id, body).expect(200);
      expect(adjustments(fake)).toEqual([
        {
          key: `spin-hobby-restock-${paid.id}-${figure.moved}`,
          variation: figure.moved,
          quantity: '1',
        },
      ]);
      expect(await stock(KEY)).toBe(1);
    } finally {
      fake.restore();
    }
  });

  it('do so for a PayPal order too, and a retry after Square failed sends the same request', async () => {
    const figure = await handEntered(1);
    const paid = await buy([figure.variation], 'paypal');
    await moveToSquare(figure);
    let squareDown = true;
    const fake = providers({
      inventory: () =>
        squareDown
          ? new Response(JSON.stringify({ errors: [{ detail: 'Bad request' }] }), { status: 400 })
          : { counts: [] },
    });
    try {
      const first = await cancel(paid.id).expect(200);
      expect(first.body).toMatchObject({ restocked: false, restockError: expect.any(String) });
      expect(first.body).not.toHaveProperty('handCount'); // trying again is enough
      expect((await order(paid.id)).restocked_at).toBeNull();
      squareDown = false;
      expect((await restock(paid.id).expect(200)).body).toMatchObject({ restocked: true });
      const calls = callsTo(fake, '/v2/inventory/changes/batch-create');
      expect(calls).toHaveLength(2);
      expect(calls[1].body).toEqual(calls[0].body);
      expect(adjustments(fake)[0]).toMatchObject({ variation: figure.moved, quantity: '1' });
    } finally {
      fake.restore();
    }
  });

  it('go first to a paid order that was short of one, and to Square only once that order is refunded too', async () => {
    const figure = await handEntered(3);
    const sold = await buy([figure.variation], 'paypal');
    const late = await buy([figure.variation], 'paypal');
    const short = await buy([figure.variation], 'paypal');
    // the shop had none left when this payment was recorded
    await pglite.query(
      "insert into public.order_events (order_id, event_type, data) values ($1, 'check_stock', $2)",
      [
        short.id,
        JSON.stringify({
          source: 'paid',
          items: [{ variation_id: figure.variation, quantity: 1, in_stock: 0 }],
        }),
      ],
    );
    await moveToSquare(figure);
    const { rows } = await pglite.query(
      'select 1 from public.catalog_products where square_item_id = $1',
      [figure.id],
    );
    expect(rows).toEqual([]);
    await pglite.query(
      `update public.orders o
          set provider_metadata = provider_metadata || jsonb_build_object('payment_recorded_at', m.moved_at + interval '1 minute')
         from public.moved_products m where o.id = $1 and m.old_item_id = $2`,
      [late.id, figure.id],
    );
    const fake = providers();
    try {
      // nothing was taken off for a payment recorded after the move, so it has no unit to give
      expect((await cancel(late.id).expect(200)).body).not.toHaveProperty('unitsWent');
      expect((await cancel(sold.id).expect(200)).body).toMatchObject({
        restocked: true,
        unitsWent: { toOrders: [{ orderId: short.id, quantity: 1 }], onSale: 0 },
      });
      expect(adjustments(fake)).toEqual([]);
      expect((await cancel(short.id).expect(200)).body).toMatchObject({ restocked: true });
      expect(adjustments(fake)).toEqual([
        {
          key: `spin-hobby-restock-${short.id}-${figure.moved}`,
          variation: figure.moved,
          quantity: '1',
        },
      ]);
    } finally {
      fake.restore();
    }
  });

  describe('bought on pre-order and shipped', () => {
    /** A hand-entered product sold on pre-order, one paid order for it, and then `arrived` units in our own count. */
    const preordered = async (arrived: number) => {
      const figure = await handEntered(0);
      const set = (availability: string) =>
        http
          .patch(`/admin/products/${figure.id}`)
          .set('Authorization', staff.auth)
          .send({ availability, order_by_date: future(10).slice(0, 10) })
          .expect(200);
      await set('preorder');
      const o = await buy([figure.variation], 'paypal');
      expect(o.status).toBe('preorder_reserved');
      await set('auto');
      await setStock(figure.variation, arrived);
      return { figure, id: o.id as number };
    };
    const ship = async (id: number) => {
      const fake = providers();
      try {
        await http
          .post(`/admin/orders/${id}/ship`)
          .set('Authorization', staff.auth)
          .send({ trackingNumber: 'T-9', carrier: 'Canada Post' })
          .expect(200);
      } finally {
        fake.restore();
      }
    };
    /** Refunds the order with "put back on sale" ticked; returns what Square was asked to add. */
    const refundAndRestock = async (id: number) => {
      const fake = providers();
      try {
        expect((await refund(id, { restock: true }).expect(200)).body.restocked).toBe(true);
        return adjustments(fake);
      } finally {
        fake.restore();
      }
    };

    it('go back into our own count, as many as shipping took off it', async () => {
      const { figure, id } = await preordered(3);
      await ship(id);
      expect(await stock(figure.variation)).toBe(2);
      expect(await refundAndRestock(id)).toEqual([]);
      expect(await stock(figure.variation)).toBe(3);

      const none = await preordered(0); // the count was never raised: shipping took nothing off it
      await ship(none.id);
      await refundAndRestock(none.id);
      expect(await stock(none.figure.variation)).toBe(0);
    });

    it('add nothing when the order never took any off: not shipped, or shipped before that was recorded', async () => {
      const unsent = await preordered(3);
      await refundAndRestock(unsent.id);
      expect(await stock(unsent.figure.variation)).toBe(3);

      const old = await preordered(3);
      await ship(old.id);
      await setStock(old.figure.variation, 3);
      await pglite.query(
        "update public.order_events set data = data - 'own_preorders' where order_id = $1 and event_type = 'shipped'",
        [old.id],
      );
      await refundAndRestock(old.id);
      expect(await stock(old.figure.variation)).toBe(3);
    });

    it('go to Square when the product was moved there after they shipped', async () => {
      const { figure, id } = await preordered(3);
      await ship(id);
      await moveToSquare(figure);
      expect(await refundAndRestock(id)).toEqual([
        expect.objectContaining({ variation: figure.moved, quantity: '1' }),
      ]);
    });
  });

  it('are never said to be back when nobody knows where the product went', async () => {
    await setStock(SQR, 1);
    const figure = await handEntered(1);
    const paid = await buy([figure.variation, SQR], 'square');
    await moveToSquare(figure);
    await pglite.query('delete from public.moved_products where old_item_id = $1', [figure.id]);
    const fake = providers();
    try {
      const restockError = `${figure.name} is no longer in our own stock list, so trying again can't add it. Correct its count in Square or Admin > Products.`;
      expect((await cancel(paid.id).expect(200)).body).toMatchObject({
        restocked: false,
        restockError,
        handCount: { items: [figure.name], othersBack: true },
      });
      expect((await order(paid.id)).restocked_at).toBeNull();
      // pressing the button again says the same, and does not add the other item to Square's count again
      expect((await restock(paid.id).expect(200)).body).toMatchObject({
        restocked: false,
        restockError,
        handCount: { items: [figure.name], othersBack: true },
      });
      expect(adjustments(fake).map((a) => a.variation)).toEqual([SQR]);
    } finally {
      fake.restore();
    }
  });

  it('add nothing when the payment was recorded after the move, or our own count had them back before it', async () => {
    const late = await handEntered(1);
    const lateOrder = await buy([late.variation], 'paypal');
    await moveToSquare(late);
    // taken by PayPal before the move, recorded by the shop after it
    await pglite.query(
      `update public.orders o
          set provider_metadata = provider_metadata || jsonb_build_object('payment_recorded_at', m.moved_at + interval '1 minute')
         from public.moved_products m where o.id = $1 and m.old_item_id = $2`,
      [lateOrder.id, late.id],
    );

    await setStock(SQR, 1);
    const back = await handEntered(1);
    const backOrder = await buy([back.variation, SQR], 'square');
    let squareDown = true;
    const fake = providers({
      inventory: () =>
        squareDown
          ? new Response(JSON.stringify({ errors: [{ detail: 'Bad request' }] }), { status: 400 })
          : { counts: [] },
    });
    try {
      expect((await cancel(backOrder.id).expect(200)).body).toMatchObject({ restocked: false });
      expect(await stock(back.variation)).toBe(1);
      await moveToSquare(back); // Square is given that unit with the product
      squareDown = false;
      const before = adjustments(fake).length;
      expect((await restock(backOrder.id).expect(200)).body).toMatchObject({ restocked: true });
      expect((await cancel(lateOrder.id).expect(200)).body).toMatchObject({ restocked: true });
      expect(
        adjustments(fake)
          .slice(before)
          .map((a) => a.variation),
      ).toEqual([SQR]);
    } finally {
      fake.restore();
    }
  });
});

describe('partial refunds add up', () => {
  it('two partial refunds add up, more than the rest is refused, and "the rest" lands exactly on the total', async () => {
    await setStock(KEY, 1);
    const paid = await buy([KEY], 'paypal');
    const total = paid.total_cents;
    const fake = providers();
    try {
      await refund(paid.id, { amountCents: 0 }).expect(400);
      await refund(paid.id, { amountCents: 12.5 }).expect(400);
      await refund(paid.id, { amountCents: 500, restock: true }).expect(400, {
        success: false,
        error: 'Items go back on sale only with the refund that completes the order’s refund.',
      });
      const a = await refund(paid.id, { amountCents: 500, requestKey: 'partial-a-1' }).expect(200);
      expect(a.body).toMatchObject({
        status: 'paid',
        amountCents: 500,
        refundedCents: 500,
        remainingCents: total - 500,
        restocked: false,
      });
      const b = await refund(paid.id, { amountCents: 500, requestKey: 'partial-b-1' }).expect(200);
      expect(b.body).toMatchObject({ refundedCents: 1000, remainingCents: total - 1000 });
      // the same amount twice is two refunds, each with its own key
      expect(callsTo(fake, '/captures/').map((c) => c.body.amount.value)).toEqual(['5.00', '5.00']);

      // a replayed press refunds nothing
      const replay = await refund(paid.id, { amountCents: 500, requestKey: 'partial-b-1' }).expect(
        200,
      );
      expect(replay.body).toMatchObject({
        replayed: true,
        refundedCents: 1000,
        customerEmailed: false,
      });
      expect(callsTo(fake, '/captures/')).toHaveLength(2);

      const over = await refund(paid.id, { amountCents: total - 999 }).expect(400);
      expect(over.body).toMatchObject({ code: 'MORE_THAN_LEFT', remainingCents: total - 1000 });

      const rest = await refund(paid.id, { restock: true }).expect(200);
      expect(rest.body).toMatchObject({
        status: 'refunded',
        amountCents: total - 1000,
        refundedCents: total,
        remainingCents: 0,
        restocked: true,
      });
      const amounts = callsTo(fake, '/captures/').map((c) =>
        Math.round(Number(c.body.amount.value) * 100),
      );
      expect(amounts.reduce((s, n) => s + n, 0)).toBe(total);
      expect(await stock(KEY)).toBe(1);
      await refund(paid.id, { amountCents: 1 }).expect(400, {
        success: false,
        error: 'This order cannot be refunded.',
      });
      const mails = refundMails(fake);
      expect(mails).toHaveLength(3);
      expect(mails[0].body.html).toContain("We've refunded <strong>$5.00</strong>");
      // the refund that completes the order says so, with the order's whole refunded total
      expect(mails[2].body.html).toContain(
        `refunded in full: <strong>$${(total / 100).toFixed(2)}</strong>`,
      );
    } finally {
      fake.restore();
    }
    const detail = await order(paid.id);
    expect(detail.refunded_cents).toBe(total);
    expect(
      detail.order_events
        .filter((e: any) => e.event_type === 'refunded')
        .map((e: any) => e.data.amount_cents),
    ).toEqual([500, 500, total - 1000]);
  });

  it('a double press sent at the same moment refunds once', async () => {
    const paid = await buy([SQR], 'square');
    const fake = providers();
    try {
      const [one, two] = await Promise.all([
        refund(paid.id, { amountCents: 700, requestKey: 'double-press-1' }),
        refund(paid.id, { amountCents: 700, requestKey: 'double-press-1' }),
      ]);
      expect([one.status, two.status]).toEqual([200, 200]);
      expect([one.body.refundedCents, two.body.refundedCents]).toEqual([700, 700]);
      const keys = new Set(callsTo(fake, '/v2/refunds').map((c) => c.body.idempotency_key));
      expect([...keys]).toEqual([`spin-hobby-refund-${paid.id}-n1`]);
      expect(refundMails(fake)).toHaveLength(1);
    } finally {
      fake.restore();
    }
    const rows = await pglite.query(
      'select amount_cents, status from public.order_refunds where order_id = $1',
      [paid.id],
    );
    expect(rows.rows).toEqual([{ amount_cents: 700, status: 'completed' }]);
    await settle(paid.id);
  });

  it('the same key with another amount says what was really refunded, and refunds nothing more', async () => {
    const paid = await buy([SQR], 'square');
    const requestKey = `other-amount-${paid.id}`;
    let settled = true;
    const fake = providers({
      refund: () => (settled ? undefined : new Response('', { status: 504 })),
    });
    try {
      // refunded, but say its answer never reached the browser: then another amount, or everything left with a restock
      await refund(paid.id, { amountCents: 300, requestKey }).expect(200);
      for (const body of [{ amountCents: 500 }, { amountCents: paid.total_cents, restock: true }]) {
        const res = await refund(paid.id, { ...body, requestKey }).expect(409);
        expect(res.body.code).toBe('EARLIER_REFUND_COMPLETED');
        expect(res.body.error).toContain('$3.00');
      }
      expect(await order(paid.id)).toMatchObject({ status: 'paid', refunded_cents: 300 });
      expect(await events(paid.id)).not.toContain('restocked');
      expect(callsTo(fake, '/v2/refunds')).toHaveLength(1);
      expect(refundMails(fake)).toHaveLength(1);

      // one the provider has not answered is finished with its own key and amount first
      settled = false;
      const second = `other-amount-2-${paid.id}`;
      await refund(paid.id, { amountCents: 200, requestKey: second }).expect(502);
      settled = true;
      const res = await refund(paid.id, { amountCents: 700, requestKey: second }).expect(409);
      expect(res.body.code).toBe('EARLIER_REFUND_COMPLETED');
      expect(res.body.error).toContain('$2.00');
      expect((await order(paid.id)).refunded_cents).toBe(500);
      expect(callsTo(fake, '/v2/refunds').map((c) => c.body.amount_money.amount)).toEqual([
        300, 200, 200,
      ]);
    } finally {
      fake.restore();
    }
    await settle(paid.id);
  });

  it('an unknown outcome stays counted and is finished, with its own key, before anything else', async () => {
    const paid = await buy([SQR], 'square');
    let answer: 'down' | 'no' | 'ok' = 'down';
    const fake = providers({
      refund: () =>
        answer === 'ok'
          ? { refund: { id: 'R-ok', status: 'COMPLETED' } }
          : new Response(
              JSON.stringify({
                errors: [
                  answer === 'no'
                    ? { code: 'INVALID_VALUE', detail: 'Refund amount invalid' }
                    : { code: 'GATEWAY_TIMEOUT', detail: 'Timeout' },
                ],
              }),
              {
                status: answer === 'no' ? 400 : 502,
              },
            ),
    });
    try {
      await refund(paid.id, { amountCents: 300 }).expect(502);
      // the 3.00 may have moved, so it counts against what is left
      expect((await order(paid.id)).refunded_cents).toBe(300);
      answer = 'ok';
      const next = await refund(paid.id, { amountCents: 200 }).expect(409);
      expect(next.body.code).toBe('EARLIER_REFUND_COMPLETED');
      // the buyer still hears about the refund that went through
      expect(refundMails(fake).map((m) => m.body.html)).toEqual([
        expect.stringContaining("We've refunded <strong>$3.00</strong>"),
      ]);
      const keys = callsTo(fake, '/v2/refunds').map((c) => c.body.idempotency_key);
      expect(keys).toEqual([`spin-hobby-refund-${paid.id}-n1`, `spin-hobby-refund-${paid.id}-n1`]);
      // a definite "no" lets the reserved amount go
      answer = 'no';
      await refund(paid.id, { amountCents: 200 }).expect(502);
      expect((await order(paid.id)).refunded_cents).toBe(300);
      answer = 'ok';
      const later = await refund(paid.id, { amountCents: 200 }).expect(200);
      expect(later.body).toMatchObject({ refundedCents: 500 });
      expect(callsTo(fake, '/v2/refunds').at(-1)!.body.idempotency_key).toBe(
        `spin-hobby-refund-${paid.id}-n3`,
      );
    } finally {
      fake.restore();
    }
    await settle(paid.id);
  });

  const answered = (status: number, body: unknown) => () =>
    new Response(typeof body === 'string' ? body : JSON.stringify(body), { status });
  const squareError = (status: number, code: string) =>
    answered(status, { errors: [{ category: 'INVALID_REQUEST_ERROR', code, detail: code }] });

  it.each([
    ['square', 'Square', 'a conflict (409)', squareError(409, 'CONFLICT')],
    ['square', 'Square', 'a key already used (400)', squareError(400, 'IDEMPOTENCY_KEY_REUSED')],
    ['square', 'Square', 'a page that is not from Square (403)', answered(403, '<html></html>')],
    ['paypal', 'PayPal', 'a conflict (409)', answered(409, { name: 'RESOURCE_CONFLICT' })],
    [
      'square',
      'Square',
      'a lost connection',
      () => {
        throw new TypeError('fetch failed');
      },
    ],
  ] as const)(
    '%s: %s answering %s settles nothing, so the refund waits and is finished with its own key',
    async (provider, name, _answer, unsettled) => {
      const paid = await buy([SQR], provider);
      const requestKey = `unsettled-${paid.id}`;
      let settled = false;
      const fake = providers({ refund: () => (settled ? undefined : unsettled()) });
      const rows = async () =>
        (
          await pglite.query(
            'select seq, amount_cents, status from public.order_refunds where order_id = $1',
            [paid.id],
          )
        ).rows;
      try {
        // the same press again, while the provider still has no answer, stays unknown too
        for (let press = 0; press < 2; press++) {
          const res = await refund(paid.id, { amountCents: 300, requestKey }).expect(502);
          expect(await rows()).toEqual([{ seq: 1, amount_cents: 300, status: 'pending' }]);
          expect(res.body.code).toBe('REFUND_UNCONFIRMED');
          expect(res.body.error).toContain(`${name} has not confirmed the $3.00 refund`);
          expect(res.body.error).toContain("Don't start another refund");
        }
        expect((await order(paid.id)).refunded_cents).toBe(300);
        expect(refundMails(fake)).toHaveLength(0);

        settled = true;
        const done = await refund(paid.id, { amountCents: 300, requestKey }).expect(200);
        expect(done.body).toMatchObject({ refundedCents: 300, customerEmailed: true });
        expect(await rows()).toEqual([{ seq: 1, amount_cents: 300, status: 'completed' }]);
        expect(refundMails(fake)).toHaveLength(1);
        if (provider === 'square')
          expect(callsTo(fake, '/v2/refunds').map((c) => c.body.idempotency_key)).toEqual(
            Array(3).fill(`spin-hobby-refund-${paid.id}-n1`),
          );
      } finally {
        fake.restore();
      }
      await settle(paid.id);
    },
  );

  it.each([
    ['square', squareError(401, 'UNAUTHORIZED')],
    ['paypal', answered(403, { name: 'NOT_AUTHORIZED' })],
  ] as const)(
    '%s: keys turned down on a repeat say nothing about the first try, so the refund still waits',
    async (provider, keysTurnedDown) => {
      const paid = await buy([SQR], provider);
      const requestKey = `turned-down-${paid.id}`;
      let answer: (() => unknown) | undefined = answered(504, '');
      const fake = providers({ refund: () => answer?.() });
      const press = () => refund(paid.id, { amountCents: 300, requestKey });
      try {
        await press().expect(502);
        answer = keysTurnedDown;
        expect((await press().expect(502)).body.code).toBe('REFUND_UNCONFIRMED');
        expect((await order(paid.id)).refunded_cents).toBe(300);
        answer = undefined;
        expect((await press().expect(200)).body).toMatchObject({ refundedCents: 300 });

        // on a first try they are a plain refusal: nothing was asked before it
        answer = keysTurnedDown;
        await refund(paid.id, { amountCents: 200 }).expect(502);
        expect((await order(paid.id)).refunded_cents).toBe(300);
      } finally {
        fake.restore();
      }
      await settle(paid.id);
    },
  );

  it('a full refund with no answer still offers Refund, and pressing it again finishes that same refund', async () => {
    const paid = await buy([SQR], 'square');
    let settled = false;
    const fake = providers({ refund: () => (settled ? undefined : answered(504, '')()) });
    const listed = async () =>
      (
        await http
          .get('/admin/orders')
          .query({ q: String(paid.id), limit: 100 })
          .set('Authorization', staff.auth)
          .expect(200)
      ).body.items.find((o: any) => o.id === paid.id);
    try {
      expect((await refund(paid.id).expect(502)).body.code).toBe('REFUND_UNCONFIRMED');
      // the drawer opens from the list's row or from the order itself
      for (const read of [await order(paid.id), await listed()])
        expect(read).toMatchObject({
          status: 'paid',
          stage_label: 'Refund pending',
          actions: ['refund'],
          refund_pending: { amount_cents: paid.total_cents, accepted: false },
        });
      expect(refundMails(fake)).toHaveLength(0);

      settled = true;
      expect((await refund(paid.id).expect(200)).body).toMatchObject({
        status: 'refunded',
        amountCents: paid.total_cents,
        refundedCents: paid.total_cents,
        customerEmailed: true,
      });
      expect(callsTo(fake, '/v2/refunds').map((c) => c.body.idempotency_key)).toEqual(
        Array(2).fill(`spin-hobby-refund-${paid.id}-n1`),
      );
      expect(refundMails(fake)).toHaveLength(1);
    } finally {
      fake.restore();
    }
    const done = await order(paid.id);
    expect(done).toMatchObject({ status: 'refunded', stage: 'refunded', refund_pending: null });
    expect(done.actions).not.toContain('refund');
  });

  it.each([
    ['square', squareError(400, 'INVALID_VALUE')],
    ['paypal', answered(422, { name: 'UNPROCESSABLE_ENTITY' })],
  ] as const)('%s: a final refusal still lets the refund go', async (provider, refused) => {
    const paid = await buy([SQR], provider);
    const requestKey = `refused-${paid.id}`;
    const fake = providers({ refund: refused });
    try {
      const res = await refund(paid.id, { amountCents: 300, requestKey }).expect(502);
      expect(res.body.code).toBeUndefined();
      expect((await order(paid.id)).refunded_cents).toBe(0);
      const again = await refund(paid.id, { amountCents: 300, requestKey }).expect(409);
      expect(again.body).toMatchObject({
        error: 'The payment provider refused this refund. Nothing was refunded.',
        code: 'REFUND_REFUSED',
      });
      // a new key is a new refund: the provider is asked again
      const asked = fake.calls.length;
      await refund(paid.id, { amountCents: 300, requestKey: `${requestKey}-new` }).expect(502);
      expect(fake.calls.length).toBeGreaterThan(asked);
    } finally {
      fake.restore();
    }
    await settle(paid.id);
  });
});

describe('cancelling an order', () => {
  it('frees an unpaid checkout’s hold at once', async () => {
    await setStock(KEY, 1);
    await usePayments('paypal');
    const fake = providers();
    try {
      const first = await checkout([KEY]).expect(200);
      // the last unit is held by that checkout
      expect((await checkout([KEY])).status).not.toBe(200);
      const res = await cancel(first.body.orderId, {}, staff).expect(200);
      expect(res.body).toMatchObject({ status: 'cancelled', refundedCents: 0 });
      expect((await order(first.body.orderId)).status).toBe('cancelled');
      await checkout([KEY]).expect(200);
      expect(callsTo(fake, '/captures/')).toHaveLength(0);
      // pressing again changes nothing
      expect((await cancel(first.body.orderId, {}, staff).expect(200)).body).toMatchObject({
        replayed: true,
      });
    } finally {
      fake.restore();
    }
  });

  it('refunds a paid, unshipped order in full, restocks it and emails the buyer once', async () => {
    await pglite.query("update public.orders set status = 'cancelled' where status = 'pending'"); // the checkouts above
    await setStock(KEY, 1);
    const paid = await buy([KEY, SQR], 'square');
    const fake = providers();
    try {
      await cancel(paid.id, {}, staff).expect(403);
      const res = await cancel(paid.id, { requestKey: 'cancel-paid-1' }).expect(200);
      expect(res.body).toMatchObject({
        status: 'refunded',
        amountCents: paid.total_cents,
        remainingCents: 0,
        restocked: true,
        customerEmailed: true,
      });
      expect(await stock(KEY)).toBe(1);
      expect(callsTo(fake, '/v2/inventory/changes/batch-create')).toHaveLength(1);
      const again = await cancel(paid.id, { requestKey: 'cancel-paid-1' }).expect(200);
      expect(again.body).toMatchObject({ replayed: true, customerEmailed: false });
      const mails = refundMails(fake);
      expect(mails).toHaveLength(1);
      // the email says what the cancel dialog promised: cancelled and refunded, with the amount
      expect(mails[0].body.subject).toBe(
        `Your Spin Hobby order #${paid.id} has been cancelled and refunded ($${(paid.total_cents / 100).toFixed(2)})`,
      );
      expect(mails[0].body.html).toContain(
        `cancelled and refunded in full: <strong>$${(paid.total_cents / 100).toFixed(2)}</strong>`,
      );
      expect(callsTo(fake, '/v2/refunds')).toHaveLength(1);
      expect(await stock(KEY)).toBe(1);
    } finally {
      fake.restore();
    }
    expect(await events(paid.id)).toEqual([
      'created',
      'paid',
      'refunded',
      'cancelled',
      'restocked',
    ]);
  });

  it('after a partial refund, cancelling refunds the rest and tells the buyer the order was cancelled', async () => {
    const paid = await buy([SQR], 'paypal');
    const fake = providers();
    try {
      await refund(paid.id, { amountCents: 100 }).expect(200);
      const res = await cancel(paid.id, { requestKey: 'cancel-after-part' }).expect(200);
      expect(res.body).toMatchObject({
        status: 'refunded',
        amountCents: paid.total_cents - 100,
        refundedCents: paid.total_cents,
      });
      const mails = refundMails(fake);
      expect(mails).toHaveLength(2);
      expect(mails[0].body.subject).toBe(`A refund of $1.00 on your Spin Hobby order #${paid.id}`);
      expect(mails[1].body.subject).toBe(
        `Your Spin Hobby order #${paid.id} has been cancelled and refunded ($${(paid.total_cents / 100).toFixed(2)})`,
      );
      expect(mails[1].body.html).toContain('cancelled and refunded in full');
    } finally {
      fake.restore();
    }
  });

  it('refuses a shipped order', async () => {
    const paid = await buy([SQR], 'paypal');
    const fake = providers();
    try {
      await http
        .post(`/admin/orders/${paid.id}/ship`)
        .set('Authorization', staff.auth)
        .send({ trackingNumber: 'CP3' })
        .expect(200);
      await cancel(paid.id).expect(409, {
        success: false,
        error: "A shipped order can't be cancelled. Refund it instead.",
      });
      expect(callsTo(fake, '/captures/')).toHaveLength(0);
    } finally {
      fake.restore();
    }
  });
});

describe('pre-orders', () => {
  it('a paid pre-order can be marked shipped', async () => {
    const paid = await buy([PRE], 'paypal');
    expect(paid.status).toBe('preorder_reserved');
    const fake = providers();
    try {
      await http
        .post(`/admin/orders/${paid.id}/ship`)
        .set('Authorization', staff.auth)
        .send({ trackingNumber: 'CP-PRE', carrier: 'Canada Post' })
        .expect(200);
    } finally {
      fake.restore();
    }
    expect((await order(paid.id)).status).toBe('shipped');
  });
});

describe('a refund the provider accepted but has not finished', () => {
  const check = shop.app.get(RefundCheckService);
  const PROVIDERS = [
    {
      provider: 'square',
      name: 'Square',
      item: SQR,
      sent: '/v2/refunds',
      asked: '/v2/refunds/RF%2F1',
      answer: (status: string) => ({ refund: { id: 'RF/1', status } }),
      ended: 'REJECTED',
    },
    {
      provider: 'paypal',
      name: 'PayPal',
      item: KEY,
      sent: '/captures/',
      asked: '/v2/payments/refunds/RF%2F1',
      answer: (status: string) => ({ id: 'RF/1', status }),
      ended: 'CANCELLED',
    },
  ] as const;
  type Provider = (typeof PROVIDERS)[number];
  /** The provider's stand-in: it accepts a refund as PENDING, and answers `now.status` when asked about it. */
  const accepting = (p: Provider, now: { status: string }) =>
    providers({ refund: () => p.answer('PENDING'), lookUp: () => p.answer(now.status) });
  const sentTo = (fake: Fake, p: Provider) =>
    callsTo(fake, p.sent).filter((c) => !c.url.includes('RF%2F1'));
  const statuses = async (id: number) =>
    (
      await pglite.query<{ status: string }>(
        'select status from public.order_refunds where order_id = $1 order by seq',
        [id],
      )
    ).rows.map((r) => r.status);
  /** One of each in stock, counted after the sales of the tests before. */
  const freshStock = () =>
    pglite.query(
      'update public.inventory_snapshots set quantity = 1, synced_at = now() where square_variation_id = any($1)',
      [[KEY, SQR]],
    );
  const alertMails = (fake: Fake) =>
    callsTo(fake, 'api.resend.com').filter((c) =>
      (c.body.subject as string).startsWith('Refund did not go through'),
    );

  it.each(PROVIDERS)(
    '$provider: waits, unrecorded, until a repeat of the same press finds it completed',
    async (p) => {
      await freshStock();
      const paid = await buy([p.item], p.provider);
      const left = await stock(p.item);
      const now = { status: 'PENDING' };
      const fake = accepting(p, now);
      const press = () => refund(paid.id, { restock: true, requestKey: `still-waits-${paid.id}` });
      try {
        for (let i = 0; i < 2; i++) {
          const res = await press().expect(409);
          expect(res.body.code).toBe('REFUND_PENDING');
          expect(res.body.error).toContain(`${p.name} has accepted the $`);
          // nothing asks by itself here (REFUND_CHECK_INTERVAL_MINUTES=0), so staff are told how to
          expect(res.body.error).toContain('press its button again');
        }
        expect(await statuses(paid.id)).toEqual(['pending']);
        expect(refundMails(fake)).toHaveLength(0);
        expect(await stock(p.item)).toBe(left);
        expect(callsTo(fake, '/v2/inventory')).toHaveLength(0);
        expect(await order(paid.id)).toMatchObject({
          status: 'paid',
          stage_label: 'Refund pending',
          actions: [],
          restocked_at: null,
          refund_pending: {
            amount_cents: paid.total_cents,
            provider: p.provider,
            accepted: true,
            refund_check_on: false,
          },
          refund_failed: null,
        });

        now.status = 'COMPLETED';
        expect((await press().expect(200)).body).toMatchObject({
          status: 'refunded',
          refundedCents: paid.total_cents,
          restocked: true,
          customerEmailed: true,
        });
        expect(refundMails(fake)).toHaveLength(1);
        // sent once, then only looked up
        expect(sentTo(fake, p)).toHaveLength(1);
        expect(callsTo(fake, p.asked)).toHaveLength(2);
      } finally {
        fake.restore();
      }
      expect(await order(paid.id)).toMatchObject({ stage: 'refunded', refund_pending: null });
      expect(await events(paid.id)).toEqual([
        'created',
        'paid',
        'refund_pending',
        'refunded',
        'restocked',
      ]);
    },
  );

  it.each(PROVIDERS)(
    '$provider: the refund check finishes it once, in the name of whoever refunded',
    async (p) => {
      await freshStock();
      const paid = await buy([p.item], p.provider);
      const now = { status: 'PENDING' };
      const fake = accepting(p, now);
      try {
        await cancel(paid.id).expect(409);
        expect(await check.run()).toEqual({ checked: 1, completed: 0, failed: 0 });
        expect(await statuses(paid.id)).toEqual(['pending']);
        now.status = 'COMPLETED';
        // two passes at once are one
        const [one, two] = await Promise.all([check.run(), check.run()]);
        expect(one).toEqual({ checked: 1, completed: 1, failed: 0 });
        expect(two).toBe(one);
        expect(await check.run()).toEqual({ checked: 0, completed: 0, failed: 0 });
        expect(refundMails(fake).map((m) => m.body.subject)).toEqual([
          expect.stringContaining('has been cancelled and refunded'),
        ]);
        expect(sentTo(fake, p)).toHaveLength(1);
      } finally {
        fake.restore();
      }
      const done = await order(paid.id);
      expect(done).toMatchObject({ status: 'refunded', stage: 'cancelled' });
      expect(done.restocked_at).not.toBeNull();
      const recorded = done.order_events.find((e: any) => e.event_type === 'refunded');
      expect(recorded.actor_id).toBe(owner.id);
    },
  );

  it.each(PROVIDERS)(
    '$provider: one that ends unpaid is marked failed, the shop is emailed once, and staff can refund again',
    async (p) => {
      await freshStock();
      const paid = await buy([p.item], p.provider);
      const left = await stock(p.item);
      const now = { status: 'PENDING' };
      const requestKey = `ends-unpaid-${paid.id}`;
      const saved = process.env.OWNER_EMAILS;
      process.env.OWNER_EMAILS = 'owner@spinhobby.com';
      const fake = accepting(p, now);
      try {
        await refund(paid.id, { restock: true, requestKey }).expect(409);
        now.status = p.ended;
        expect(await check.run()).toEqual({ checked: 1, completed: 0, failed: 1 });
        await shop.app.get(OrderAlertsService).idle();
        await shop.app.get(OrderAlertsService).notifyPending();
        expect(alertMails(fake).map((m) => [m.body.to[0], m.body.subject])).toEqual([
          ['owner@spinhobby.com', `Refund did not go through: order #${paid.id}`],
        ]);
        expect(alertMails(fake)[0].body.html).toContain(
          `$${(paid.total_cents / 100).toFixed(2)} CAD`,
        );
        expect(refundMails(fake)).toHaveLength(0);
        expect(await stock(p.item)).toBe(left);
        expect(await statuses(paid.id)).toEqual(['failed']);
        expect(await order(paid.id)).toMatchObject({
          status: 'paid',
          stage_label: 'To ship, refund failed',
          actions: ['ship', 'refund', 'cancel'],
          refunded_cents: 0,
          refund_pending: null,
          refund_failed: { amount_cents: paid.total_cents, provider: p.provider },
        });
        // the old press stays refused
        await refund(paid.id, { restock: true, requestKey }).expect(409);
      } finally {
        fake.restore();
        if (saved === undefined) delete process.env.OWNER_EMAILS;
        else process.env.OWNER_EMAILS = saved;
      }
      await settle(paid.id);
      expect(await statuses(paid.id)).toEqual(['failed', 'completed']);
      expect(await order(paid.id)).toMatchObject({ stage_label: 'Refunded', refund_failed: null });
    },
  );

  it('an email that could not go out is dropped once staff have made the refund again', async () => {
    const [p] = PROVIDERS;
    await freshStock();
    const paid = await buy([p.item], p.provider);
    const now = { status: 'PENDING' };
    const saved = process.env.OWNER_EMAILS;
    process.env.OWNER_EMAILS = '';
    const fake = accepting(p, now);
    const alerts = shop.app.get(OrderAlertsService);
    /** As if the wait after the failed try were over. */
    const tryAgain = async () => {
      await pglite.query(
        "update public.order_events set data = data - 'tried_at' where order_id = $1 and event_type = 'refund_failed'",
        [paid.id],
      );
      await alerts.notifyPending();
      await alerts.idle();
    };
    try {
      await refund(paid.id, { amountCents: 300 }).expect(409);
      now.status = 'FAILED';
      expect(await check.run()).toEqual({ checked: 1, completed: 0, failed: 1 });
      await alerts.idle();
      // made again, and this one is accepted: only part of the order, so its status stays 'paid'
      now.status = 'COMPLETED';
      await refund(paid.id, { amountCents: 300 }).expect(409);
      process.env.OWNER_EMAILS = 'owner@spinhobby.com';
      await tryAgain();
      expect(alertMails(fake)).toHaveLength(0);
      await check.run();
      await tryAgain();
      expect(alertMails(fake)).toHaveLength(0);
      expect((await order(paid.id)).status).toBe('paid');
    } finally {
      fake.restore();
      if (saved === undefined) delete process.env.OWNER_EMAILS;
      else process.env.OWNER_EMAILS = saved;
    }
    await settle(paid.id);
  });

  it('one found ended by the person asking is told to them, not emailed', async () => {
    const [p] = PROVIDERS;
    await freshStock();
    const paid = await buy([p.item], p.provider);
    const now = { status: 'PENDING' };
    const fake = accepting(p, now);
    try {
      await refund(paid.id, { amountCents: 300 }).expect(409);
      now.status = 'FAILED';
      const res = await refund(paid.id, { amountCents: 300 }).expect(409);
      expect(res.body.code).toBe('REFUND_FAILED');
      expect(res.body.error).toContain('Square did not complete the $3.00 refund');
      await shop.app.get(OrderAlertsService).notifyPending();
      expect(alertMails(fake)).toHaveLength(0);
    } finally {
      fake.restore();
    }
    await settle(paid.id);
  });

  it.each([404, 503])(
    'a lookup answered %i settles nothing: the refund keeps waiting',
    async (status) => {
      const [p] = PROVIDERS;
      await freshStock();
      const paid = await buy([p.item], p.provider);
      let down = true;
      const fake = providers({
        refund: () => p.answer('PENDING'),
        lookUp: () =>
          down
            ? new Response(JSON.stringify({ errors: [{ code: 'NOT_FOUND' }] }), { status })
            : p.answer('COMPLETED'),
      });
      try {
        await refund(paid.id).expect(409);
        expect(await check.run()).toEqual({ checked: 1, completed: 0, failed: 0 });
        expect((await refund(paid.id).expect(502)).body.code).toBe('REFUND_UNCONFIRMED');
        expect(await statuses(paid.id)).toEqual(['pending']);
        down = false;
        expect(await check.run()).toEqual({ checked: 1, completed: 1, failed: 0 });
      } finally {
        fake.restore();
      }
    },
  );

  it('a provider with no keys here is not asked, and its refund keeps waiting', async () => {
    const [p] = PROVIDERS;
    await freshStock();
    const paid = await buy([p.item], p.provider);
    const now = { status: 'PENDING' };
    const fake = accepting(p, now);
    const token = process.env.SQUARE_ACCESS_TOKEN;
    try {
      await refund(paid.id).expect(409);
      now.status = 'COMPLETED';
      delete process.env.SQUARE_ACCESS_TOKEN;
      expect(await check.run()).toEqual({ checked: 0, completed: 0, failed: 0 });
      expect(callsTo(fake, p.asked)).toHaveLength(0);
      expect(await statuses(paid.id)).toEqual(['pending']);
      process.env.SQUARE_ACCESS_TOKEN = token;
      expect(await check.run()).toEqual({ checked: 1, completed: 1, failed: 0 });
    } finally {
      process.env.SQUARE_ACCESS_TOKEN = token;
      fake.restore();
    }
  });

  it('a part waits without stopping the order, and another refund waits for it', async () => {
    const [p] = PROVIDERS;
    await freshStock();
    const paid = await buy([p.item], p.provider);
    const now = { status: 'PENDING' };
    const fake = accepting(p, now);
    try {
      await refund(paid.id, { amountCents: 300, requestKey: `part-waits-${paid.id}` }).expect(409);
      expect(await order(paid.id)).toMatchObject({
        stage_label: 'To ship',
        refunded_cents: 300,
        actions: ['ship', 'refund', 'cancel'],
      });
      const other = await refund(paid.id, { amountCents: 200 }).expect(409);
      expect(other.body.code).toBe('REFUND_PENDING');
      expect(sentTo(fake, p)).toHaveLength(1);
      now.status = 'COMPLETED';
      await check.run();
    } finally {
      fake.restore();
    }
    await settle(paid.id);
    expect(await statuses(paid.id)).toEqual(['completed', 'completed']);
  });

  it('an order whose whole refund is on its way is not shipped, and its slip says not to pack it', async () => {
    const [p] = PROVIDERS;
    await freshStock();
    const paid = await buy([p.item], p.provider);
    const now = { status: 'PENDING' };
    const fake = accepting(p, now);
    try {
      await refund(paid.id).expect(409);
      const res = await http
        .post(`/admin/orders/${paid.id}/ship`)
        .set('Authorization', staff.auth)
        .send({ trackingNumber: 'CP-NO' })
        .expect(409);
      expect(res.body.error).toContain('being refunded in full');
      const slip = await http
        .get(`/admin/orders/${paid.id}/packing-slip`)
        .set('Authorization', staff.auth)
        .expect(200);
      expect(slip.text).toContain('Refund in progress: do not pack or hand over.');
      now.status = 'COMPLETED';
      await check.run();
    } finally {
      fake.restore();
    }
  });

  it('a pickup order whose whole refund is on its way is not marked ready or handed over', async () => {
    const [p] = PROVIDERS;
    await freshStock();
    const paid = await buy([p.item], p.provider);
    await pglite.query("update public.orders set delivery_method = 'pickup' where id = $1", [
      paid.id,
    ]);
    const now = { status: 'PENDING' };
    const fake = accepting(p, now);
    try {
      await refund(paid.id).expect(409);
      for (const step of ['pickup-ready', 'picked-up']) {
        const res = await http
          .post(`/admin/orders/${paid.id}/${step}`)
          .set('Authorization', staff.auth)
          .expect(409);
        expect(res.body.error).toContain('being refunded in full');
      }
      expect((await order(paid.id)).status).toBe('paid');
      now.status = 'COMPLETED';
      await check.run();
    } finally {
      fake.restore();
    }
  });

  it('tells staff the shop follows it by itself while the refund check is on', async () => {
    const [p] = PROVIDERS;
    await freshStock();
    const paid = await buy([p.item], p.provider);
    const now = { status: 'PENDING' };
    const fake = accepting(p, now);
    delete process.env.REFUND_CHECK_INTERVAL_MINUTES; // on by default
    try {
      const res = await refund(paid.id).expect(409);
      expect(res.body.error).toContain('The shop keeps asking Square');
      expect((await order(paid.id)).refund_pending.refund_check_on).toBe(true);
      now.status = 'COMPLETED';
      await check.run();
    } finally {
      process.env.REFUND_CHECK_INTERVAL_MINUTES = '0';
      fake.restore();
    }
  });
});
