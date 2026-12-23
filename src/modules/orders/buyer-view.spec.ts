import { describe, expect, it } from 'vitest';
import type { OrderEventRow } from '../../database/rows.js';
import {
  BUYER_ORDER_COLUMNS,
  buyerAfterCancel,
  buyerEvents,
  buyerOrder,
  buyerStage,
} from './buyer-view.js';

let next = 1;
const event = (
  event_type: string,
  minute: number,
  data: Record<string, unknown> = {},
): OrderEventRow => ({
  id: next++,
  order_id: 7,
  actor_id: 'staff-1',
  event_type,
  data,
  created_at: `2026-12-18T20:${String(minute).padStart(2, '0')}:00.000Z`,
});
const steps = (events: OrderEventRow[]) => buyerEvents(events).map((e) => e.event_type);

describe('buyerEvents', () => {
  it('keeps only the steps meant for the buyer, with no actor and no data but a refund amount', () => {
    const out = buyerEvents([
      event('created', 1, { items: 2 }),
      event('check_stock', 2, { lines: [] }),
      event('paid', 3, { paymentId: 'CAP-1' }),
      event('code_over_limit', 4, { code: 'STAFF50' }),
      event('pickup_ready', 5, { note: 'shelf' }),
      event('refunded', 6, { amount_cents: '500', refund: 3 }),
    ]);
    expect(out.map((e) => [e.event_type, e.actor_id, e.data])).toEqual([
      ['created', null, {}],
      ['paid', null, {}],
      ['pickup_ready', null, {}],
      ['refunded', null, { amount_cents: 500 }],
    ]);
  });

  it.each(['sold_out', 'code_used_up', 'payment_failed', 'expired', 'superseded'])(
    "shows a checkout cancelled for %s as a plain 'cancelled' step",
    (reason) => {
      const out = buyerEvents([event('created', 1), event(reason, 2, { code: 'ONCE-A' })]);
      expect(out.map((e) => [e.event_type, e.data])).toEqual([
        ['created', {}],
        ['cancelled', {}],
      ]);
    },
  );

  it('shows one cancelled step even when the history holds two', () => {
    expect(steps([event('created', 1), event('payment_failed', 2), event('cancelled', 3)])).toEqual(
      ['created', 'cancelled'],
    );
  });

  it('shows no cancelled step for a checkout that expired and was then paid late', () => {
    expect(
      steps([
        event('created', 1),
        event('expired', 2),
        event('code_over_limit', 3),
        event('paid', 4),
      ]),
    ).toEqual(['created', 'paid']);
  });

  it('shows no cancelled step for a checkout staff cancelled that was then paid late', () => {
    expect(
      steps([event('created', 1), event('cancelled', 2, { by: 'staff-1' }), event('paid', 3)]),
    ).toEqual(['created', 'paid']);
  });

  it("keeps staff's cancel of a paid order", () => {
    expect(
      steps([event('created', 1), event('paid', 2), event('cancelled', 3, { by: 'x' })]),
    ).toEqual(['created', 'paid', 'cancelled']);
  });
});

describe('buyerOrder', () => {
  it('returns only the listed columns, the items without their row date, and the buyer steps', () => {
    const order = buyerOrder({
      id: 7,
      status: 'paid',
      provider: 'square',
      provider_payment_id: 'PAY-1',
      square_order_id: 'SQO-1',
      receipt_url: 'https://squareup.com/receipt/PAY-1',
      provider_metadata: { code_claimed: true },
      review_token: 'tok',
      total_cents: 5039,
      order_items: [
        {
          id: 1,
          order_id: 7,
          square_item_id: 'I',
          square_variation_id: 'V',
          name: 'Miku',
          image_url: null,
          unit_price_cents: 3900,
          quantity: 1,
          is_preorder: false,
          created_at: 'x',
        },
      ],
      order_events: [event('created', 1), event('check_stock', 2)],
    } as never);
    expect(Object.keys(order)).toEqual([
      ...BUYER_ORDER_COLUMNS,
      'stage',
      'refunded_cents',
      'after_cancel',
      'order_items',
      'order_events',
    ]);
    expect(JSON.stringify(order)).not.toMatch(/PAY-1|SQO-1|receipt|code_claimed|tok/);
    expect(order).toMatchObject({ id: 7, status: 'paid', total_cents: 5039, gift_message: null });
    expect(order.order_items[0]).not.toHaveProperty('created_at');
    expect(order.order_events.map((e) => e.event_type)).toEqual(['created']);
    expect(order.stage).toBe('to_ship');
  });
});

describe('buyerStage', () => {
  const stageOf = (o: Record<string, unknown>, events: OrderEventRow[]) =>
    buyerStage({ total_cents: 5000, order_items: [], ...o, order_events: events } as never);

  it.each([
    ['paid, to ship', { status: 'paid' }, [event('paid', 1)], 'to_ship'],
    [
      'paid pickup',
      { status: 'paid', delivery_method: 'pickup' },
      [event('paid', 1)],
      'to_pick_up',
    ],
    [
      'pickup ready',
      { status: 'paid', delivery_method: 'pickup' },
      [event('paid', 1), event('pickup_ready', 2, { emailed: true })],
      'ready_for_pickup',
    ],
    [
      'collected',
      { status: 'shipped', delivery_method: 'pickup' },
      [event('paid', 1), event('picked_up', 2)],
      'picked_up',
    ],
    ['shipped', { status: 'shipped' }, [event('paid', 1), event('shipped', 2)], 'shipped'],
    [
      'cancelled by the shop',
      { status: 'refunded' },
      [
        event('paid', 1),
        event('refunded', 2, { amount_cents: 5000, refund: 1, cancel: true }),
        event('cancelled', 2, { refunded_cents: 5000 }),
      ],
      'cancelled',
    ],
    [
      'refunded in full, not cancelled',
      { status: 'refunded' },
      [event('paid', 1), event('refunded', 2, { amount_cents: 5000, refund: 1 })],
      'refunded',
    ],
    [
      'partly refunded',
      { status: 'paid' },
      [event('paid', 1), event('refunded', 2, { amount_cents: 1000, refund: 1 })],
      'to_ship',
    ],
    ['paid pre-order', { status: 'preorder_reserved' }, [event('paid', 1)], 'preorder'],
  ])('%s', (_name, o, events, stage) => {
    expect(stageOf(o, events)).toBe(stage);
  });
});

describe('buyerAfterCancel', () => {
  const late = [event('cancelled', 1), event('paid', 2), event('paid_after_cancel', 2)];
  const afterCancel = (o: Record<string, unknown>, events: OrderEventRow[]) =>
    buyerAfterCancel({ ...o, order_events: events } as never);

  it.each(['paid', 'fulfilled', 'preorder_reserved'])(
    'is true while a late-paid order in status %s waits for the shop',
    (status) => expect(afterCancel({ status }, late)).toBe(true),
  );

  it('is false for an order that was paid in time', () => {
    expect(afterCancel({ status: 'paid' }, [event('paid', 1)])).toBe(false);
  });

  it.each(['shipped', 'refunded', 'cancelled'])('is false once the order is %s', (status) => {
    expect(afterCancel({ status }, late)).toBe(false);
  });

  it('is false once the order has a shipping date, whatever its status', () => {
    expect(afterCancel({ status: 'paid', shipped_at: '2026-12-19T00:00:00Z' }, late)).toBe(false);
  });

  it("is false once a pickup order is ready, though its status stays 'paid'", () => {
    const ready = [...late, event('pickup_ready', 3)];
    expect(afterCancel({ status: 'paid', delivery_method: 'pickup' }, late)).toBe(true);
    expect(afterCancel({ status: 'paid', delivery_method: 'pickup' }, ready)).toBe(false);
  });
});
