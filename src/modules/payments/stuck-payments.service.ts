import { Injectable } from '@nestjs/common';
import { Db } from '../../database/db.service.js';

/**
 * Orders (as `o`) whose charge was asked for (capture_started_at) and for which no answer is recorded: no payment id, and either still
 * pending or cancelled by the hold running out (expireStale) without the provider having been asked since. A definite "no"
 * (payment_failed) and an order the payment check already settled (payment_checked_at) are not among them. Charges older than a
 * week are left to staff and the provider's dashboard.
 */
export const UNSETTLED_CHARGE = `o.provider_payment_id is null
   and o.provider_metadata ->> 'capture_started_at' is not null
   and (o.provider_metadata ->> 'capture_started_at')::timestamptz > now() - interval '7 days'
   and (o.status = 'pending'
        or (o.status = 'cancelled'
            and o.provider_metadata ->> 'payment_checked_at' is null
            and not exists (select 1 from public.order_events e where e.order_id = o.id and e.event_type = 'payment_failed')))`;

/** Charges with no answer for longer than this are reported as stuck: the payment check should have settled them by then. */
export const STUCK_AFTER_MINUTES = 15;

const STUCK = `select count(*)::int as n,
        floor(extract(epoch from now() - min((o.provider_metadata ->> 'capture_started_at')::timestamptz)) / 60)::int as oldest
   from public.orders o
  where ${UNSETTLED_CHARGE}
    and (o.provider_metadata ->> 'capture_started_at')::timestamptz < now() - make_interval(mins => $1::int)`;

export interface StuckPayments {
  /** False when some charge has had no answer for longer than `thresholdMinutes`. */
  ok: boolean;
  /** How many orders are in that state. */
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
    const row = await this.db.one<{ n: number; oldest: number | null }>(STUCK, [
      STUCK_AFTER_MINUTES,
    ]);
    const stuck = Number(row?.n ?? 0) || 0;
    const oldestMinutes = stuck && row?.oldest != null ? Number(row.oldest) : null;
    return {
      ok: stuck === 0,
      stuck,
      oldestMinutes,
      thresholdMinutes: STUCK_AFTER_MINUTES,
      ...(stuck
        ? {
            warning: `${stuck} order${stuck === 1 ? '' : 's'} had a charge started more than ${STUCK_AFTER_MINUTES} minutes ago with no answer from the payment provider. Look the order${stuck === 1 ? '' : 's'} up in Square or PayPal before contacting the buyer.`,
          }
        : {}),
    };
  }
}
