import type { OrderEventRow, OrderRow } from '../../../database/rows.js';
import { isPickup, type OrderDeliveryColumns } from '../../orders/delivery.js';

/*
 * An order's stage: the one rule for what state an order is in as people know it, and what staff can still do with it. The admin's
 * Orders list and drawer, the CSV export, the packing slip and the buyer's own order page all read it from here, so a pickup order
 * never says "To ship" in one place and "To pick up" in another, and a cancelled order never offers Refund or Mark shipped.
 *
 * The database's status alone can't say it: a pickup order waiting in the shop and one ready on the shelf are both 'paid', a collected
 * pickup order is 'shipped' (AdminPickupService.pickedUp), and Cancel order on a paid order leaves it 'refunded' (OrderRefundsService
 * records the cancel on its refund). The extra facts come from the order's history (StageFacts).
 */

export type OrderStage =
  | 'pending'
  | 'to_ship'
  | 'to_pick_up'
  | 'ready_for_pickup'
  | 'picked_up'
  | 'shipped'
  | 'preorder'
  | 'cancelled'
  | 'refunded';

/** What staff can do with an order in its stage (each one is still checked again by its own endpoint). */
export type OrderAction = 'ship' | 'pickup_ready' | 'picked_up' | 'refund' | 'cancel' | 'restock';

/** The stage in staff's words: the Orders list's badge, the drawer and the CSV's Status column. */
export const STAGE_LABEL: Record<OrderStage, string> = {
  pending: 'Pending',
  to_ship: 'To ship',
  to_pick_up: 'To pick up',
  ready_for_pickup: 'Ready for pickup',
  picked_up: 'Picked up',
  shipped: 'Shipped',
  preorder: 'Pre-order',
  cancelled: 'Cancelled',
  refunded: 'Refunded',
};

/** The order's own columns the stage reads. */
export type StageOrder = Pick<OrderRow, 'status' | 'total_cents'> &
  Partial<Pick<OrderRow, 'shipped_at'>> &
  OrderDeliveryColumns & {
    /** Refunded so far, pending refunds included (REFUND_TOTALS_AS_JSON). */
    refunded_cents?: number | string | null;
    restocked_at?: string | null;
  };

/** The label while a refund of the whole order is on its way: the order is neither packed nor refunded. */
const REFUND_PENDING_LABEL = 'Refund pending';

/** What the order's history adds (STAGE_FACTS_AS_JSON in SQL, stageFacts() from the events): see each field. */
export interface StageFacts {
  /** Staff marked the pickup order ready (a pickup_ready event). */
  pickup_ready?: boolean | null;
  /** Its refund was Cancel order's (a refunded event with data.cancel). */
  cancelled_by_staff?: boolean | null;
  /**
   * Every refund was recorded by the refund tools (each refunded event carries data.refund, its number), so whether the items went
   * back on sale is known (orders.restocked_at). A refund from before them never set restocked_at, so "not restocked" means nothing
   * there, even when a later refund was recorded.
   */
  refund_recorded?: boolean | null;
  /** The refund the provider has not finished (payment-facts.ts), on the admin's orders only; `accepted`: it said yes to it. */
  refund_pending?: { accepted: boolean } | null;
}

/** The same facts as STAGE_FACTS_AS_JSON, from an order's history already in hand. */
export function stageFacts(events: Pick<OrderEventRow, 'event_type' | 'data'>[]): StageFacts {
  const refunds = events.filter((e) => e.event_type === 'refunded').map((e) => e.data ?? {});
  return {
    pickup_ready: events.some((e) => e.event_type === 'pickup_ready'),
    cancelled_by_staff: refunds.some((d) => d.cancel === true),
    refund_recorded:
      refunds.length > 0 && refunds.every((d) => d.refund !== undefined && d.refund !== null),
  };
}

export interface StageAnswer {
  stage: OrderStage;
  label: string;
  /** Some money went back but the order goes on: its stage and actions are those of the order as it was. */
  partlyRefunded: boolean;
  /** Everything left is being refunded, but the provider has not finished (refundingRest). */
  refunding: boolean;
  actions: OrderAction[];
}

const cents = (v: number | string | null | undefined) => Math.trunc(Number(v ?? 0)) || 0;

/** Statuses of a paid order that goes on. */
const PAID_OPEN = ['paid', 'fulfilled', 'preorder_reserved', 'shipped'];

/**
 * Nothing is left of a paid order's money, yet it is not refunded: a refund the provider has not finished covers the rest. Such an
 * order is not shipped, handed over or refunded again until that refund has ended.
 */
export const refundingRest = (
  order: Pick<StageOrder, 'status' | 'total_cents' | 'refunded_cents'>,
) =>
  PAID_OPEN.includes(order.status) &&
  cents(order.refunded_cents) > 0 &&
  cents(order.refunded_cents) >= cents(order.total_cents);
/** What shipping or handing over such an order answers. */
export const REFUNDING_MESSAGE =
  'This order is being refunded in full, and the refund is not finished yet, so it can’t be shipped or handed over.';

/**
 * The order's stage, its label and what staff can do with it.
 *  - Refund while money is left to refund on a paid order (never on a cancelled or fully refunded one).
 *  - Cancel order while it is unpaid, or paid, not shipped and with money left.
 *  - Mark shipped for a paid shipped order (an arrived pre-order too), never for a pickup.
 *  - Ready for pickup and Picked up for a paid pickup order not collected yet ("Ready" again only re-sends an email that failed).
 *  - Put items back on sale for a fully refunded order whose refunds were all recorded by the refund tools and whose items did not go back.
 *  - Nothing while the refund of everything left is on its way; the label then says so. Only Refund if the provider never answered it:
 *    the refund check follows accepted refunds alone, so repeating this one, with its own key, is what settles it.
 */
export function orderStage(order: StageOrder, facts: StageFacts = {}): StageAnswer {
  const total = cents(order.total_cents);
  const refunded = cents(order.refunded_cents);
  const left = Math.max(total - refunded, 0);
  const shipped = order.status === 'shipped' || !!order.shipped_at;
  const pickup = isPickup(order);
  const paidOpen = PAID_OPEN.includes(order.status);
  const money: OrderAction[] = paidOpen && left > 0 ? ['refund'] : [];
  const cancel: OrderAction[] = paidOpen && left > 0 && !shipped ? ['cancel'] : [];

  let stage: OrderStage;
  let actions: OrderAction[];
  switch (order.status) {
    case 'pending':
      stage = 'pending';
      actions = ['cancel'];
      break;
    case 'cancelled':
      stage = 'cancelled';
      actions = [];
      break;
    case 'refunded':
      stage = facts.cancelled_by_staff ? 'cancelled' : 'refunded';
      actions = facts.refund_recorded && !order.restocked_at ? ['restock'] : [];
      break;
    case 'shipped':
      stage = pickup ? 'picked_up' : 'shipped';
      actions = money;
      break;
    case 'preorder_reserved':
      stage = 'preorder';
      actions = ['ship', ...money, ...cancel];
      break;
    case 'paid':
    case 'fulfilled':
      if (pickup) {
        stage = facts.pickup_ready ? 'ready_for_pickup' : 'to_pick_up';
        // the pickup steps take a 'paid' order (AdminPickupService), not a 'fulfilled' one
        actions = [
          ...(order.status === 'paid' ? (['pickup_ready', 'picked_up'] as const) : []),
          ...money,
          ...cancel,
        ];
      } else {
        stage = 'to_ship';
        actions = ['ship', ...money, ...cancel];
      }
      break;
    default:
      stage = 'pending';
      actions = [];
  }
  const refunding = refundingRest(order);
  if (refunding) actions = facts.refund_pending?.accepted === false ? ['refund'] : [];
  return {
    stage,
    label: refunding ? REFUND_PENDING_LABEL : STAGE_LABEL[stage],
    partlyRefunded: refunded > 0 && refunded < total && order.status !== 'refunded',
    refunding,
    actions,
  };
}

/**
 * The stage and its label alone, for a list that shows an order's status and offers no actions (Admin > Audit, an account's activity).
 * It needs only `status`, `total_cents`, `delivery_method` and the facts (STAGE_FACTS_AS_JSON).
 */
export function withStageLabel<T extends StageOrder & StageFacts>(order: T) {
  const { stage, label } = orderStage(order, order);
  return { ...order, stage, stage_label: label };
}

/**
 * The stage fields the admin's order answers carry (added to each order as it was read; nothing renamed). The label also says when the
 * order's last refund failed (`refund_failed`, payment-facts.ts), until it is refunded again.
 */
export function withStage<T extends StageOrder & StageFacts & { refund_failed?: unknown }>(
  order: T,
) {
  const { stage, label, partlyRefunded, refunding, actions } = orderStage(order, order);
  return {
    ...order,
    stage,
    stage_label: order.refund_failed ? `${label}, refund failed` : label,
    partly_refunded: partlyRefunded,
    refunding,
    actions,
  };
}
