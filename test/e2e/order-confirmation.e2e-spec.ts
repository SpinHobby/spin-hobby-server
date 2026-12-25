import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { mockFetch } from '../support/harness.js';
import { address, placeSampleOrders, startShop } from '../support/shop.js';

const shop = await startShop();
afterAll(shop.close);
const { http, pglite } = shop;

// Miku Prize Figure: $39.00 with $8.99 standard shipping and Alberta's 5% GST
const GOODS = 3900 + 899;

describe('order confirmation (GET /orders/confirmation)', () => {
  let first: { id: number };
  beforeAll(async () => {
    await placeSampleOrders(shop); // paid orders for Fan@Example.com, shipped to Edmonton
    [first] = (
      await pglite.query<{ id: number }>(
        "select id from public.orders where status <> 'pending' and billing_email = 'fan@example.com' order by id",
      )
    ).rows as [{ id: number }];
  });
  const confirmation = (orderId: unknown, email?: string) =>
    http
      .get('/orders/confirmation')
      .query(email === undefined ? { order: orderId } : { order: orderId, email });

  it('shows the buyer what they ordered, where it goes and how', async () => {
    const res = await confirmation(first.id, 'FAN@example.com').expect(200);
    expect(res.body.order).toMatchObject({
      id: first.id,
      status: 'paid',
      items: [{ name: 'Miku Prize Figure', quantity: 1, unitPriceCents: 3900, isPreorder: false }],
      subtotalCents: 3900,
      discountCents: 0,
      shippingCents: 899,
      taxCents: Math.round(GOODS * 0.05),
      totalCents: GOODS + Math.round(GOODS * 0.05),
      shipTo: {
        firstName: 'Aki',
        lastName: 'Tanaka',
        address1: '10 Jasper Ave',
        address2: null,
        city: 'Edmonton',
        province: 'AB',
        postalCode: 'T5J 0N3',
        country: 'CA',
      },
      delivery: { method: 'standard', carrier: 'Spin Hobby', service: 'Standard', days: null },
      pickup: null, // shipped: pickup-and-gift.e2e-spec.ts covers a pickup order's answer
    });
    expect(JSON.stringify(res.body.order)).not.toContain('CAP-1');
  });

  it('is not readable with the order number alone, or with someone else’s email', async () => {
    await confirmation(first.id).expect(400);
    const wrong = await confirmation(first.id, 'someone@else.com').expect(404);
    const missing = await confirmation(99999, 'fan@example.com').expect(404);
    expect(wrong.body).toEqual(missing.body);
  });

  it('skips unpaid checkouts (cancelled ones too) and orders placed more than a day ago', async () => {
    const paypal = mockFetch({
      '/v1/oauth2/token': () => ({ access_token: 'tok' }),
      '/v2/checkout/orders': () => ({ id: 'PP-PENDING' }),
    });
    try {
      const pending = await http
        .post('/checkout/intent')
        .send({
          quote: {
            items: [{ variationId: 'PRZ1_V', quantity: 1 }],
            shippingMethod: 'standard',
            country: 'CA',
            province: 'AB',
          },
          email: 'buyer@example.com',
          billing: address,
          shipping: address,
        })
        .expect(200);
      await confirmation(pending.body.orderId, 'buyer@example.com').expect(404);
      // an abandoned checkout is cancelled without ever being paid: it has no confirmation either
      await pglite.query("update public.orders set status = 'cancelled' where id = $1", [
        pending.body.orderId,
      ]);
      await confirmation(pending.body.orderId, 'buyer@example.com').expect(404);
    } finally {
      paypal.restore();
    }
    // paid and then refunded within the day: still shown, with its status, so the page can say so
    await pglite.query("update public.orders set status = 'refunded' where id = $1", [first.id]);
    const refunded = await confirmation(first.id, 'fan@example.com').expect(200);
    expect(refunded.body.order.status).toBe('refunded');
    await pglite.query("update public.orders set status = 'paid' where id = $1", [first.id]);
    await pglite.query(
      "update public.orders set created_at = now() - interval '25 hours' where id = $1",
      [first.id],
    );
    await confirmation(first.id, 'fan@example.com').expect(404);
    // Order status still finds it, without the street address
    const status = await http
      .get('/orders/lookup')
      .query({ order: first.id, email: 'fan@example.com' })
      .expect(200);
    expect(JSON.stringify(status.body.order)).not.toContain('Jasper');
  });
});
