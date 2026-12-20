/*
 * The one rule for an unsure charge: an order whose charge was asked for and for which the provider has given no definite answer yet.
 * Its money may still arrive (a timeout, a Square 5xx, 409 or 429, a payment still in progress), so for as long as it is unsure:
 *  - its units and its claimed use of a limited code stay held for everyone (QuoteService.held), past the order's hold too;
 *  - its own buyer is told the payment is still being checked and cannot start a second charge (QuoteService.ownCharging);
 *  - the hold's clean-up leaves it alone (OrdersService.expireStale);
 *  - the payment check asks the provider about it every few minutes (PaymentRecoveryService, through UNSETTLED_CHARGE, which holds
 *    every order this rule holds), and settles it: paid (markPaid), or a certain "no" (releaseFailedCapture).
 *
 * Upper bound: UNSURE_CHARGE_HOLD_HOURS after its earliest unsure attempt. From STUCK_AFTER_MINUTES on, the order is on the stuck-payment
 * alert (GET /health, `checks.payments`) and staff may cancel it by hand (OrdersService.cancelUnpaid). If still nobody (provider or
 * person) has settled it at the bound, the hold's clean-up cancels it, records `charge_unanswered` on it, and the order stays on the
 * alert and in the payment check for up to a week (UNSETTLED_CHARGE): a payment that still lands is recorded late, never lost.
 *
 * Two keys of provider_metadata carry the attempts (OrdersService.beginCapture, noteAnsweredFailure):
 *  - capture_answered_for: the latest attempt (capture_started_at) was refused for certain (squareRefusedForCertain);
 *  - capture_unsure_since: an earlier attempt of the order had no definite answer when the latest one began (the earliest such). A
 *    certain refusal of a later attempt then says nothing of it: only the provider's answer for the whole order settles it.
 */

/** How long an unsure charge keeps its hold and its guard with no definite answer: a day for the provider or a person to settle it. */
export const UNSURE_CHARGE_HOLD_HOURS = 24;

/** Charges with no answer for longer than this are on the stuck-payment alert: the payment check should have settled them by then. */
export const STUCK_AFTER_MINUTES = 15;

/** Every attempt to charge the order (as `o`) was refused for certain, so none of them can still take money. */
export const EVERY_ATTEMPT_REFUSED = `(o.provider_metadata ->> 'capture_answered_for' is not null
   and o.provider_metadata ->> 'capture_answered_for' = o.provider_metadata ->> 'capture_started_at'
   and o.provider_metadata ->> 'capture_unsure_since' is null)`;

/** When the order's (as `o`) earliest attempt with no definite answer began. */
export const UNSURE_SINCE = `coalesce(o.provider_metadata ->> 'capture_unsure_since', o.provider_metadata ->> 'capture_started_at')::timestamptz`;

/** The rule, as SQL on an order `o`: pending and unpaid, a charge asked for, not every attempt refused for certain, inside the bound. */
export const CHARGE_UNSURE = `(o.status = 'pending' and o.paid_at is null and o.provider_payment_id is null
   and o.provider_metadata ->> 'capture_started_at' is not null
   and not ${EVERY_ATTEMPT_REFUSED}
   and ${UNSURE_SINCE} > now() - make_interval(hours => ${UNSURE_CHARGE_HOLD_HOURS}))`;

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
