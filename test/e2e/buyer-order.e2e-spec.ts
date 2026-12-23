import { afterAll, describe, expect, it } from 'vitest';
import { BUYER_ORDER_COLUMNS } from '../../src/modules/orders/buyer-view.js';
import { placeSampleOrders, startShop } from '../support/shop.js';

/**
 * What a signed-in buyer reads of their own order (GET /orders/:id, GET /orders) against what staff and owners read, and that the
 * guest lookup tells the same steps.
 */
const shop = await startShop();
afterAll(shop.close);
const { http, pglite, owner, staff, shopper } = shop;
await placeSampleOrders(shop); // the shopper's paid PayPal order (capture CAP-1) and a card pre-order
const paid = (
  await pglite.query<{ id: number }>(
    "select id from public.orders where user_id = $1 and status = 'paid' order by id limit 1",
    [shopper.id],
  )
).rows[0].id;

/** Where the order stands, worked out from its history by the admin's rules (buyer-view.ts), next to its stored columns. */
const STANDING = ['stage', 'refunded_cents', 'after_cancel'];
const get = (id: number, auth: string) =>
  http.get(`/orders/${id}`).set('Authorization', auth).expect(200);
const lookupSteps = async (id: number) =>
  (
    await http.get('/orders/lookup').query({ order: id, email: 'fan@example.com' }).expect(200)
  ).body.order.events.map((e: any) => e.type);

/** A checkout of the shopper's that cancelPending cancelled with `reason`, as it leaves the database. */
async function cancelledCheckout(reason: string) {
  const { rows } = await pglite.query<{ id: number }>(
    `insert into public.orders (user_id, status, provider, provider_payment_id, provider_metadata, subtotal_cents, shipping_cents,
                                tax_cents, total_cents, shipping_method, billing_email, billing_address, shipping_address)
     values ($1, 'cancelled', 'square', $2, '{"attempt":"secret-attempt"}', 3900, 899, 240, 5039, 'standard', 'fan@example.com',
             '{}', '{"city":"Calgary","province":"AB","country":"CA"}')
     returning id`,
    [shopper.id, `SQ-${reason}`],
  );
  const id = rows[0].id;
  await pglite.query(
    `insert into public.order_events (order_id, event_type, data, created_at) values
       ($1, 'created', '{"items":1}', now() - interval '2 minutes'),
       ($1, $2, '{"code":"ONCE-A","message":"declined by the bank"}', now() - interval '1 minute')`,
    [id, reason],
  );
  return id;
}

describe("a buyer's own order", () => {
  it('returns only the listed fields to its buyer: no payment ids, no staff-only columns', async () => {
    const order = (await get(paid, shopper.auth)).body.order;
    expect(Object.keys(order).sort()).toEqual(
      [...BUYER_ORDER_COLUMNS, ...STANDING, 'order_items', 'order_events'].sort(),
    );
    expect(order).toMatchObject({ id: paid, status: 'paid', billing_email: 'fan@example.com' });
    for (const column of [
      'provider',
      'provider_payment_id',
      'square_order_id',
      'receipt_url',
      'provider_metadata',
      'user_id',
      'review_token',
      'review_request_at',
      'restocked_at',
      'shop_restocked_at',
      'updated_at',
    ])
      expect(order).not.toHaveProperty(column);
    expect(JSON.stringify(order)).not.toMatch(/CAP-1|PP-1|pp\/receipt/);
    expect(Object.keys(order.order_items[0]).sort()).toEqual(
      [
        'id',
        'order_id',
        'square_item_id',
        'square_variation_id',
        'name',
        'image_url',
        'unit_price_cents',
        'quantity',
        'is_preorder',
      ].sort(),
    );

    // the list of their orders keeps to the same columns
    const mine = (await http.get('/orders').set('Authorization', shopper.auth).expect(200)).body
      .items;
    expect(mine.length).toBeGreaterThan(0);
    for (const o of mine)
      expect(Object.keys(o).sort()).toEqual([...BUYER_ORDER_COLUMNS, ...STANDING].sort());
    expect(JSON.stringify(mine)).not.toMatch(/CAP-1|PP-1|pp\/receipt/);
  });

  it('stays whole for staff and the owner', async () => {
    const columns = Object.keys(
      (await pglite.query<any>('select * from public.orders where id = $1', [paid])).rows[0],
    );
    for (const who of [staff, owner]) {
      const order = (await get(paid, who.auth)).body.order;
      expect(Object.keys(order).sort()).toEqual([...columns, 'order_items', 'order_events'].sort());
      expect(order).toMatchObject({
        provider: 'paypal',
        provider_payment_id: 'CAP-1',
        user_id: shopper.id,
      });
      expect(order.order_items[0]).toHaveProperty('created_at');
    }
  });

  it.each(['sold_out', 'code_used_up', 'payment_failed'])(
    "shows a checkout cancelled for %s as one plain 'cancelled' step, and neither the list nor the guest lookup has it",
    async (reason) => {
      const id = await cancelledCheckout(reason);
      const order = (await get(id, shopper.auth)).body.order;
      expect(order.status).toBe('cancelled');
      expect(order.order_events.map((e: any) => [e.event_type, e.actor_id, e.data])).toEqual([
        ['created', null, {}],
        ['cancelled', null, {}],
      ]);
      expect(JSON.stringify(order)).not.toMatch(new RegExp(`${reason}|ONCE-A|declined|SQ-|secret`));
      const { items } = (await http.get('/orders').set('Authorization', shopper.auth).expect(200))
        .body;
      expect(items.map((o: any) => o.id)).toContain(paid);
      expect(items.map((o: any) => o.id)).not.toContain(id);
      await http.get('/orders/lookup').query({ order: id, email: 'fan@example.com' }).expect(404);

      // staff still read the reason and its data
      const asStaff = (await get(id, staff.auth)).body.order;
      expect(asStaff.order_events.map((e: any) => e.event_type)).toEqual(['created', reason]);
      expect(asStaff.order_events[1].data).toMatchObject({ code: 'ONCE-A' });
    },
  );

  it('tells the guest lookup the same steps as the signed-in buyer, pickup and refund included', async () => {
    await pglite.query(
      `insert into public.order_events (order_id, actor_id, event_type, data) values
         ($1, $2, 'check_stock', '{"lines":[]}'),
         ($1, $2, 'pickup_ready', '{"note":"shelf B"}'),
         ($1, $2, 'refunded', '{"amount_cents":500,"refund":1}')`,
      [paid, staff.id],
    );
    const signedIn = (await get(paid, shopper.auth)).body.order.order_events.map(
      (e: any) => e.event_type,
    );
    expect(signedIn).toEqual(['created', 'paid', 'pickup_ready', 'refunded']);
    expect(await lookupSteps(paid)).toEqual(signedIn);
  });
});
