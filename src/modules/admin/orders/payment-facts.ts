import {
  paymentRecoveryIntervalMinutes,
  refundCheckIntervalMinutes,
} from '../../../config/payments.config.js';
import { ALSO_PAID_IDS, awaitsDecision, STOCK_FLAGGED } from '../../orders/paid-after-cancel.js';
import { CHARGE_UNSURE, STUCK_AFTER_MINUTES, UNSURE_SINCE } from '../../orders/unsure-charge.js';
import { UNSETTLED_CHARGE } from '../../payments/stuck-payments.service.js';

/*
 * What staff are told about an order's money beyond its stage (order-stage.ts), in the admin's order answers (the Orders list and the
 * drawer). Each is null for an ordinary order, so an older admin that does not know them reads the answers as before:
 *  - payment_unanswered: its charge was asked for and the provider has given no definite answer (the one rule, CHARGE_UNSURE in
 *    orders/unsure-charge.ts): its items stay held until the payment check or a person settles it;
 *  - cancelled_unanswered: staff cancelled it while its payment was unanswered (OrdersService.cancelUnpaid), so whether money moved was
 *    not known then. The check keeps asking for a week at most (`watching`), until the provider says it took nothing
 *    (`nothing_taken_at`) or a person must settle it there (`needs_person`, with the `reason`);
 *  - paid_after_cancel: a payment arrived after it was cancelled (orders/paid-after-cancel.ts); `open` while it still waits for staff
 *    to refund or ship it;
 *  - refund_pending: a refund the provider has not finished (`accepted`: it said yes, so the refund check follows it; else its answer
 *    was lost). It counts as refunded, but the buyer has not been told and no item went back on sale;
 *  - refund_failed: the provider ended the order's last refund without paying it back, and nobody has refunded it since.
 * And `stock_short`, on every order: a `check_stock` event, so some of its units may be gone and a refund should not put them on sale.
 */

/** The payment check's last answer is one only a person can settle, and why. */
const NEEDS_PERSON = `'needs_person', coalesce((o.provider_metadata ->> 'payment_needs_person')::boolean, false),
      'reason', o.provider_metadata ->> 'payment_unknown_reason'`;

/** The facts as columns of `public.orders o` (raw; withPaymentFacts finishes them). */
export const PAYMENT_FACTS_AS_JSON = `(case when ${CHARGE_UNSURE} then jsonb_build_object(
      'since', ${UNSURE_SINCE},
      'latest_attempt_at', (o.provider_metadata ->> 'capture_started_at')::timestamptz,
      'cancel_from', (o.provider_metadata ->> 'capture_started_at')::timestamptz + make_interval(mins => ${STUCK_AFTER_MINUTES}),
      'provider', o.provider,
      'in_progress', coalesce((o.provider_metadata ->> 'payment_in_progress')::boolean, false),
      ${NEEDS_PERSON},
      'last_checked_at', o.provider_metadata ->> 'payment_asked_at',
      'alerted', exists (select 1 from public.order_events e
                          where e.order_id = o.id and e.event_type = 'charge_unanswered_alert'))
    end) as payment_unanswered,
  (select jsonb_build_object('at', e.created_at, 'nothing_taken_at', o.provider_metadata ->> 'payment_checked_at',
            'watching', (${UNSETTLED_CHARGE}), ${NEEDS_PERSON})
     from public.order_events e
    where e.order_id = o.id and e.event_type = 'cancelled' and e.data ->> 'charge_unanswered' = 'true'
    order by e.id desc limit 1) as cancelled_unanswered,
  (select jsonb_build_object('at', e.created_at, 'cancelled_by', e.data ->> 'cancelled_by',
            'stock_short', ${STOCK_FLAGGED}, 'also_paid', ${ALSO_PAID_IDS})
     from public.order_events e
    where e.order_id = o.id and e.event_type = 'paid_after_cancel'
    order by e.id desc limit 1) as paid_after_cancel,
  (select jsonb_build_object('at', r.created_at, 'amount_cents', r.amount_cents, 'provider', o.provider, 'accepted',
            exists (select 1 from public.order_events e where e.order_id = o.id and e.event_type = 'refund_pending'
                       and (e.data ->> 'refund')::int = r.seq))
     from public.order_refunds r
    where r.order_id = o.id and r.status = 'pending'
    order by r.seq limit 1) as refund_pending,
  (select jsonb_build_object('at', e.created_at, 'amount_cents', r.amount_cents, 'provider', o.provider)
     from public.order_refunds r
     join public.order_events e on e.order_id = r.order_id and e.event_type = 'refund_failed' and (e.data ->> 'refund')::int = r.seq
    where r.order_id = o.id
      and not exists (select 1 from public.order_refunds later
                       where later.order_id = r.order_id and later.seq > r.seq and later.status <> 'failed')
    order by r.seq desc limit 1) as refund_failed,
  ${STOCK_FLAGGED} as stock_short`;

export interface PaymentUnanswered {
  since: string;
  latest_attempt_at: string;
  /** When staff may cancel it (STUCK_AFTER_MINUTES after its latest attempt), unless the provider says it is in progress. */
  cancel_from: string;
  provider: 'square' | 'paypal';
  /** The payment check's last answer: the provider still has the payment in progress (staff cancel is refused). */
  in_progress: boolean;
  /** The provider holds a payment the shop does not record by itself (`reason`): a person settles it there. */
  needs_person: boolean;
  /** The payment check's last reason for no definite answer, if it has asked. */
  reason: string | null;
  last_checked_at: string | null;
  /** The owner and staff were emailed "Payment unanswered" about it. */
  alerted: boolean;
  /** The payment check is running (PAYMENT_RECOVERY_INTERVAL_MINUTES above 0): with it off, nobody asks the provider. */
  payment_check_on: boolean;
}
export interface CancelledUnanswered {
  at: string;
  /** The provider has said since that it took nothing. */
  nothing_taken_at: string | null;
  /** The payment check still asks the provider about it, and records a payment that arrives. */
  watching: boolean;
  needs_person: boolean;
  reason: string | null;
}
export interface PaidAfterCancel {
  at: string;
  cancelled_by: 'staff' | 'hold' | 'other';
  /** A `check_stock` event: some of its units may already be gone. */
  stock_short: boolean;
  /** Other orders the same buyer paid for these items. */
  also_paid: number[];
  /** Still waits for staff: paid and neither refunded nor shipped. */
  open: boolean;
}

export interface RefundPending {
  at: string;
  amount_cents: number;
  provider: 'square' | 'paypal';
  accepted: boolean;
  /** The refund check is running (REFUND_CHECK_INTERVAL_MINUTES above 0): with it off, only repeating the refund asks the provider. */
  refund_check_on: boolean;
}
export type RefundFailed = Pick<RefundPending, 'at' | 'amount_cents' | 'provider'>;

type FactsRow = {
  status: string;
  shipped_at?: string | null;
  payment_unanswered?: Omit<PaymentUnanswered, 'payment_check_on'> | null;
  cancelled_unanswered?: CancelledUnanswered | null;
  paid_after_cancel?: Omit<PaidAfterCancel, 'open'> | null;
  refund_pending?: Omit<RefundPending, 'refund_check_on'> | null;
  refund_failed?: RefundFailed | null;
};

/** The admin's order with its payment facts finished (always present, null when they do not apply). */
export function withPaymentFacts<T extends FactsRow>(order: T) {
  const unanswered = order.payment_unanswered ?? null;
  const cancelled = order.cancelled_unanswered ?? null;
  const late = order.paid_after_cancel ?? null;
  const checkOn = paymentRecoveryIntervalMinutes() > 0;
  return {
    ...order,
    payment_unanswered: unanswered ? { ...unanswered, payment_check_on: checkOn } : null,
    cancelled_unanswered: cancelled
      ? { ...cancelled, watching: checkOn && cancelled.watching }
      : null,
    paid_after_cancel: late
      ? {
          ...late,
          also_paid: (late.also_paid ?? []).map(Number),
          open: awaitsDecision(order),
        }
      : null,
    refund_pending: order.refund_pending
      ? { ...order.refund_pending, refund_check_on: refundCheckIntervalMinutes() > 0 }
      : null,
    refund_failed: order.refund_failed ?? null,
  };
}
