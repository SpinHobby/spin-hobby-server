import { describe, expect, it } from 'vitest';
import {
  orderStage,
  stageFacts,
  withStage,
  withStageLabel,
  type OrderAction,
  type OrderStage,
  type StageFacts,
  type StageOrder,
} from './order-stage.js';

const order = (o: Partial<StageOrder>): StageOrder => ({
  status: 'paid',
  total_cents: 5000,
  delivery_method: 'ship',
  refunded_cents: 0,
  shipped_at: null,
  restocked_at: null,
  ...o,
});

const cases: [
  name: string,
  o: Partial<StageOrder>,
  facts: StageFacts,
  stage: OrderStage,
  label: string,
  actions: OrderAction[],
  partly: boolean,
][] = [
  ['a paid order to ship', {}, {}, 'to_ship', 'To ship', ['ship', 'refund', 'cancel'], false],
  [
    'a paid order packed (fulfilled) to ship',
    { status: 'fulfilled' },
    {},
    'to_ship',
    'To ship',
    ['ship', 'refund', 'cancel'],
    false,
  ],
  [
    'a paid pickup order',
    { delivery_method: 'pickup' },
    {},
    'to_pick_up',
    'To pick up',
    ['pickup_ready', 'picked_up', 'refund', 'cancel'],
    false,
  ],
  [
    'a pickup order marked ready',
    { delivery_method: 'pickup' },
    { pickup_ready: true },
    'ready_for_pickup',
    'Ready for pickup',
    ['pickup_ready', 'picked_up', 'refund', 'cancel'],
    false,
  ],
  [
    'a collected pickup order',
    {
      delivery_method: 'pickup',
      status: 'shipped',
      shipped_at: '2026-12-19T18:00:00Z',
    },
    { pickup_ready: true },
    'picked_up',
    'Picked up',
    ['refund'],
    false,
  ],
  [
    'a shipped order',
    { status: 'shipped', shipped_at: '2026-12-19T18:00:00Z' },
    {},
    'shipped',
    'Shipped',
    ['refund'],
    false,
  ],
  [
    'an order cancelled with Cancel order (refunded in full, items back)',
    { status: 'refunded', refunded_cents: 5000, restocked_at: '2026-12-19T18:00:00Z' },
    { cancelled_by_staff: true, refund_recorded: true },
    'cancelled',
    'Cancelled',
    [],
    false,
  ],
  [
    'an order cancelled without putting the items back',
    { status: 'refunded', refunded_cents: 5000 },
    { cancelled_by_staff: true, refund_recorded: true },
    'cancelled',
    'Cancelled',
    ['restock'],
    false,
  ],
  [
    'an order refunded in full without a cancel, items not back',
    { status: 'refunded', refunded_cents: 5000, shipped_at: '2026-12-10T18:00:00Z' },
    { refund_recorded: true },
    'refunded',
    'Refunded',
    ['restock'],
    false,
  ],
  [
    'an order refunded before the refund tools (no recorded refund)',
    { status: 'refunded', refunded_cents: 0 },
    {},
    'refunded',
    'Refunded',
    [],
    false,
  ],
  [
    'a partly refunded order to ship keeps its stage and actions',
    { refunded_cents: 1250 },
    { refund_recorded: true },
    'to_ship',
    'To ship',
    ['ship', 'refund', 'cancel'],
    true,
  ],
  [
    'a partly refunded shipped order',
    { status: 'shipped', shipped_at: '2026-12-10T18:00:00Z', refunded_cents: '1250' },
    {},
    'shipped',
    'Shipped',
    ['refund'],
    true,
  ],
  [
    'a paid pre-order',
    { status: 'preorder_reserved' },
    {},
    'preorder',
    'Pre-order',
    ['ship', 'refund', 'cancel'],
    false,
  ],
  ['an unpaid checkout', { status: 'pending' }, {}, 'pending', 'Pending', ['cancel'], false],
  ['an unpaid checkout let go', { status: 'cancelled' }, {}, 'cancelled', 'Cancelled', [], false],
  [
    'a pickup order packed (fulfilled): the pickup steps need it paid',
    { status: 'fulfilled', delivery_method: 'pickup' },
    {},
    'to_pick_up',
    'To pick up',
    ['refund', 'cancel'],
    false,
  ],
  [
    'a paid order whose refunds (pending ones too) already cover it',
    { refunded_cents: 5000 },
    {},
    'to_ship',
    'Refund pending',
    [],
    false,
  ],
  [
    'an order whose full refund the provider has accepted',
    { refunded_cents: 5000 },
    { refund_pending: { accepted: true } },
    'to_ship',
    'Refund pending',
    [],
    false,
  ],
  [
    'an order whose full refund got no answer can only be refunded again',
    { refunded_cents: 5000 },
    { refund_pending: { accepted: false } },
    'to_ship',
    'Refund pending',
    ['refund'],
    false,
  ],
  [
    'a partial refund that got no answer changes no action',
    { refunded_cents: 1250 },
    { refund_pending: { accepted: false } },
    'to_ship',
    'To ship',
    ['ship', 'refund', 'cancel'],
    true,
  ],
];

describe('orderStage', () => {
  it.each(cases)('%s', (_name, o, facts, stage, label, actions, partly) => {
    expect(orderStage(order(o), facts)).toEqual({
      stage,
      label,
      actions,
      partlyRefunded: partly,
      refunding: label === 'Refund pending',
    });
  });

  it('a free order is not taken for one being refunded', () => {
    expect(orderStage(order({ total_cents: 0 }))).toMatchObject({
      label: 'To ship',
      refunding: false,
      actions: ['ship'],
    });
  });

  it('never offers Mark shipped or a refund on a pickup, cancelled or fully refunded order', () => {
    for (const [, o, facts, stage, , actions] of cases) {
      if (o.delivery_method === 'pickup') expect(actions).not.toContain('ship');
      if (stage === 'cancelled' || stage === 'refunded') {
        expect(orderStage(order(o), facts).actions).not.toContain('refund');
        expect(orderStage(order(o), facts).actions).not.toContain('ship');
      }
    }
  });

  it('says in the label that the last refund failed', () => {
    expect(withStage({ ...order({}), refund_failed: {} }).stage_label).toBe(
      'To ship, refund failed',
    );
    expect(withStage({ ...order({}), refund_failed: null }).stage_label).toBe('To ship');
  });

  it('adds the stage, its label and the actions to an admin order row, changing nothing else', () => {
    const row = { ...order({ delivery_method: 'pickup' }), id: 9, pickup_ready: true };
    expect(withStage(row)).toEqual({
      ...row,
      stage: 'ready_for_pickup',
      stage_label: 'Ready for pickup',
      partly_refunded: false,
      refunding: false,
      actions: ['pickup_ready', 'picked_up', 'refund', 'cancel'],
    });
  });

  it('adds only the stage and its label for a list that shows the status and offers no actions', () => {
    const row = { ...order({ status: 'refunded' }), id: 9, cancelled_by_staff: true };
    expect(withStageLabel(row)).toEqual({ ...row, stage: 'cancelled', stage_label: 'Cancelled' });
  });
});

describe('stageFacts', () => {
  it('reads the same facts from the history as the admin SQL does', () => {
    expect(
      stageFacts([
        { event_type: 'paid', data: {} },
        { event_type: 'pickup_ready', data: { emailed: true } },
        { event_type: 'refunded', data: { amount_cents: 5000, refund: 1, cancel: true } },
        { event_type: 'cancelled', data: { refunded_cents: 5000 } },
      ]),
    ).toEqual({ pickup_ready: true, cancelled_by_staff: true, refund_recorded: true });
  });

  it("knows an old refund (no refund number) and a staff 'cancelled' step without a refund are neither", () => {
    expect(
      stageFacts([
        { event_type: 'cancelled', data: {} },
        { event_type: 'refunded', data: { amount_cents: 5000 } },
      ]),
    ).toEqual({ pickup_ready: false, cancelled_by_staff: false, refund_recorded: false });
  });

  it('does not count an order refunded in part before the refund tools and in full after as recorded', () => {
    const facts = stageFacts([
      { event_type: 'refunded', data: { amount_cents: 500 } },
      { event_type: 'refunded', data: { amount_cents: 4500, refund: 2 } },
    ]);
    expect(facts.refund_recorded).toBe(false);
    // so "Put items back on sale" is not offered: the old part's stock was never recorded
    expect(orderStage(order({ status: 'refunded', refunded_cents: 5000 }), facts).actions).toEqual(
      [],
    );
  });
});
