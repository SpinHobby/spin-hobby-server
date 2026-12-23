/*
 * The one rule for an unsure charge: an order whose charge was asked for and for which the provider has given no definite answer yet.
 * Its money may still arrive (a timeout, a Square 5xx, 409 or 429, a payment still in progress), so for as long as it is unsure:
 *  - its units and its claimed use of a limited code stay held for everyone (QuoteService.held), past the order's hold too;
 *  - its own buyer is told the payment is still being checked and cannot start a second charge (QuoteService.ownCharging);
 *  - the hold's clean-up leaves it alone (OrdersService.expireStale);
 *  - the payment check asks the provider about it every few minutes (PaymentRecoveryService, through UNSETTLED_CHARGE, which holds
 *    every order this rule holds), and settles it: paid (markPaid), or a certain "no" (releaseFailedCapture).
 *
 * No upper bound on the hold itself: only the provider or a person ends it, because a charge that may still land must never leave its
 * one-of-a-kind unit on sale. What bounds it is that a person is always told:
 *  - from STUCK_AFTER_MINUTES after its earliest unsure attempt (UNSURE_SINCE) the order is on the stuck-payment alert (GET /health,
 *    `checks.payments`), and the owner and staff get one "Payment unanswered: order #N" email (OrderAlertsService, on its own timer,
 *    PAYMENT_ALERT_INTERVAL_MINUTES; an email that reached nobody is tried again); a reminder follows UNANSWERED_REMINDER_HOURS after
 *    that first email if it is still unsettled. The payment check keeps asking all along. The admin's order answers say all of it
 *    (admin/orders/payment-facts.ts, built on this rule).
 *  - staff may then cancel it by hand (OrdersService.cancelUnpaid, the admin's Cancel order) once they have looked it up in Square or
 *    PayPal, except while the payment check's last answer says the payment is still in progress at the provider
 *    (`payment_in_progress`, written with `payment_unknown_reason`): that one may still complete, so it is refused until the
 *    provider finishes it or a person voids it there (the next check then releases it on its own).
 *  - staff cancel counts its STUCK_AFTER_MINUTES from the latest attempt (capture_started_at), not the earliest: that attempt's own
 *    request may still be running. So after a retry the order can be on the alert a few minutes before Cancel is allowed.
 * A cancelled order stays in the payment check until the provider says it took nothing, for a week from its cancel at most
 * (UNSETTLED_CHARGE, `cancelled_at`). A payment that still lands is recorded late, by the check or, however long after and whatever the
 * check was told, by the provider's webhook; the owner and staff are emailed that it was paid after it was cancelled and needs a
 * decision (OrderAlertsService, "Paid after it was cancelled"). A staff-cancelled order leaves the stuck-payment count at once (STUCK).
 *
 * Two keys of provider_metadata carry the attempts (OrdersService.beginCapture, noteAnsweredFailure):
 *  - capture_answered_for: the latest attempt (capture_started_at) was refused for certain (squareRefusedForCertain);
 *  - capture_unsure_since: an earlier attempt of the order had no definite answer when the latest one began (the earliest such). A
 *    certain refusal of a later attempt then says nothing of it: only the provider's answer for the whole order settles it.
 */

/** How long after its first "Payment unanswered" email an unsure charge still unsettled gets a second one (its unit is still held). */
export const UNANSWERED_REMINDER_HOURS = 24;

/** Charges with no answer for longer than this are on the stuck-payment alert: the payment check should have settled them by then. */
export const STUCK_AFTER_MINUTES = 15;

/** Every attempt to charge the order (as `o`) was refused for certain, so none of them can still take money. */
export const EVERY_ATTEMPT_REFUSED = `(o.provider_metadata ->> 'capture_answered_for' is not null
   and o.provider_metadata ->> 'capture_answered_for' = o.provider_metadata ->> 'capture_started_at'
   and o.provider_metadata ->> 'capture_unsure_since' is null)`;

/** When the order's (as `o`) earliest attempt with no definite answer began. */
export const UNSURE_SINCE = `coalesce(o.provider_metadata ->> 'capture_unsure_since', o.provider_metadata ->> 'capture_started_at')::timestamptz`;

/** The rule, as SQL on an order `o`: pending and unpaid, a charge asked for, and not every attempt refused for certain. */
export const CHARGE_UNSURE = `(o.status = 'pending' and o.paid_at is null and o.provider_payment_id is null
   and o.provider_metadata ->> 'capture_started_at' is not null
   and not ${EVERY_ATTEMPT_REFUSED})`;

/**
 * provider_metadata after a new attempt to charge begins (SQL for OrdersService.beginCapture's update, reading the row before it): the
 * attempt's start, and the earliest earlier attempt that had no definite answer, kept until the whole order is settled.
 */
export const BEGIN_ATTEMPT = `provider_metadata || jsonb_build_object('capture_started_at', now())
   || case when provider_metadata ->> 'capture_started_at' is not null
                and provider_metadata ->> 'capture_answered_for' is distinct from provider_metadata ->> 'capture_started_at'
           then jsonb_build_object('capture_unsure_since',
                  coalesce(provider_metadata ->> 'capture_unsure_since', provider_metadata ->> 'capture_started_at'))
           else '{}'::jsonb end`;

/** The same test as EVERY_ATTEMPT_REFUSED, on an order's provider_metadata in hand (PaymentsService.askProvider). */
export function everyAttemptRefused(meta: Record<string, unknown> | null | undefined): boolean {
  const startedAt = meta?.capture_started_at;
  return (
    typeof startedAt === 'string' &&
    meta?.capture_answered_for === startedAt &&
    meta?.capture_unsure_since == null
  );
}

/**
 * Records, once per order and stage, that the owner and staff are to be told about an unsure charge (a `charge_unanswered_alert` event,
 * `delivered: false` until its email reached every address, OrderAlertsService.deliverAlerts), and returns the orders to tell: stage
 * 'stuck' once it is on the stuck-payment alert ($1 minutes since UNSURE_SINCE), stage 'reminder' $2 minutes after the 'stuck' email
 * first reached someone (its `first_sent_at`; an event from before delivery was recorded counts from when it was written) if still
 * unsettled. So an order first seen late gets one email and the reminder a day after it, and a first email held up by a mail outage
 * or by nobody being named is never followed at once by the reminder. A second pass finds the
 * event already there; two processes run it one after the other (the lock in OrdersService.flagUnanswered), since neither would see
 * the other's uncommitted event.
 */
export const RECORD_UNANSWERED_ALERTS = `insert into public.order_events (order_id, event_type, data)
  select o.id, 'charge_unanswered_alert', jsonb_build_object('stage', s.stage, 'delivered', false)
    from public.orders o
    cross join lateral (
      select 'stuck' as stage
       where ${UNSURE_SINCE} < now() - make_interval(mins => $1::int)
         and not exists (select 1 from public.order_events e
                          where e.order_id = o.id and e.event_type = 'charge_unanswered_alert' and e.data ->> 'stage' = 'stuck')
      union all
      select 'reminder'
       where exists (select 1 from public.order_events e
                      where e.order_id = o.id and e.event_type = 'charge_unanswered_alert' and e.data ->> 'stage' = 'stuck'
                        and coalesce((e.data ->> 'first_sent_at')::timestamptz,
                                     case when e.data ->> 'delivered' is null then e.created_at end)
                            < now() - make_interval(mins => $2::int))
         and not exists (select 1 from public.order_events e
                          where e.order_id = o.id and e.event_type = 'charge_unanswered_alert' and e.data ->> 'stage' = 'reminder')
    ) s
   where ${CHARGE_UNSURE}
  returning id, order_id, data ->> 'stage' as stage`;
