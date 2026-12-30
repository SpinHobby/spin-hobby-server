import { Injectable } from '@nestjs/common';
import { Db } from '../../database/db.service.js';
import { HELD_FOR_CANCELLED } from '../orders/held-payment.js';
import { STUCK_AFTER_MINUTES, UNSURE_SINCE } from '../orders/unsure-charge.js';

/**
 * Orders (as `o`) whose charge was asked for (capture_started_at) and for which no answer is recorded: no payment id, and either still
 * pending (however old) or cancelled unpaid (by staff once it was stuck, or by the hold before the unsure-charge rule) within the
 * last week, counted from the cancel (`cancelled_at`, which every cancel writes; an order cancelled before it was written counts from
 * its latest attempt), without the provider having said since that it holds nothing. A definite "no" (payment_failed) and an order the payment check already
 * settled (payment_checked_at) are not among them, unless the provider was found to hold money for the cancelled order that the shop
 * does not record by itself (HELD_FOR_CANCELLED). Every order held by the unsure-charge rule (orders/unsure-charge.ts,
 * CHARGE_UNSURE: pending, with no time limit) is among them, so the payment check asks about each one it holds and the alert shows
 * it until the provider or a person settles it.
 */
export const UNSETTLED_CHARGE = `o.provider_payment_id is null
   and o.provider_metadata ->> 'capture_started_at' is not null
   and (o.status = 'pending'
        or ${HELD_FOR_CANCELLED}
        or (o.status = 'cancelled'
            and coalesce(o.provider_metadata ->> 'cancelled_at', o.provider_metadata ->> 'capture_started_at')::timestamptz
                > now() - interval '7 days'
            and o.provider_metadata ->> 'payment_checked_at' is null
            and not exists (select 1 from public.order_events e where e.order_id = o.id and e.event_type = 'payment_failed')))`;

/** Staff cancelled the order (`o`) once its charge was unanswered (OrdersService.cancelUnpaid): a person has looked at it. */
export const CANCELLED_BY_STAFF_UNANSWERED = `exists (select 1 from public.order_events e
   where e.order_id = o.id and e.event_type = 'cancelled' and e.data ->> 'charge_unanswered' = 'true')`;

/**
 * The alert's count: unsettled charges past the threshold, except those staff already cancelled (still in the payment check), and the
 * cancelled orders the provider still holds money for (`held`), whoever cancelled them.
 */
const STUCK = `select count(*)::int as n, (count(*) filter (where ${HELD_FOR_CANCELLED}))::int as held,
        floor(extract(epoch from now() - min(${UNSURE_SINCE})) / 60)::int as oldest
   from public.orders o
  where ${UNSETTLED_CHARGE}
    and (${HELD_FOR_CANCELLED}
         or (${UNSURE_SINCE} < now() - make_interval(mins => $1::int)
             and not (o.status = 'cancelled' and ${CANCELLED_BY_STAFF_UNANSWERED})))`;

const count = (n: number) => `${n} order${n === 1 ? '' : 's'}`;
const theOrders = (n: number) => `the order${n === 1 ? '' : 's'}`;
const unansweredWarning = (n: number) =>
  `${count(n)} had a charge started more than ${STUCK_AFTER_MINUTES} minutes ago with no answer from the payment provider. Look ${theOrders(n)} up in Square or PayPal before contacting the buyer.`;
const heldWarning = (n: number) =>
  `${count(n)} ${n === 1 ? 'was' : 'were'} cancelled, but Square or PayPal still holds a payment for ${n === 1 ? 'it' : 'them'} that the shop does not record by itself. Look ${theOrders(n)} up there and refund what is left.`;

export interface StuckPayments {
  /**
   * False when some charge has had no answer for longer than `thresholdMinutes`, or the provider holds money for a cancelled order that
   * a person must settle (orders/held-payment.ts).
   */
  ok: boolean;
  /** How many orders are in either state. */
  stuck: number;
  /** Whole minutes since the oldest of them was charged; null when there are none. */
  oldestMinutes: number | null;
  thresholdMinutes: number;
  /** A plain sentence for staff when something needs doing. */
  warning?: string;
}

/**
 * Charges whose outcome the shop still does not know, for GET /health: normally zero, since PaymentRecoveryService asks the provider
 * within minutes. A count that stays up means the provider cannot be asked (keys, outage) or gives an answer that needs a person.
 */
@Injectable()
export class StuckPaymentsService {
  constructor(private readonly db: Db) {}

  async report(): Promise<StuckPayments> {
    const row = await this.db.one<{ n: number; held: number; oldest: number | null }>(STUCK, [
      STUCK_AFTER_MINUTES,
    ]);
    const stuck = Number(row?.n ?? 0) || 0;
    const held = Number(row?.held ?? 0) || 0;
    const oldestMinutes = stuck && row?.oldest != null ? Number(row.oldest) : null;
    return {
      ok: stuck === 0,
      stuck,
      oldestMinutes,
      thresholdMinutes: STUCK_AFTER_MINUTES,
      ...(stuck
        ? {
            warning: [
              ...(stuck > held ? [unansweredWarning(stuck - held)] : []),
              ...(held ? [heldWarning(held)] : []),
            ].join(' '),
          }
        : {}),
    };
  }
}
