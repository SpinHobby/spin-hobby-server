import type { ExternalJson } from '../../common/external-json.js';
import { PayPalRequestError } from '../../integrations/paypal/paypal.client.js';

/**
 * The issues PayPal gives (in a 4xx answer to a capture) when it refused the payment itself: no money moved for this attempt. From
 * PayPal's Orders v2 capture errors. Anything else, ORDER_ALREADY_CAPTURED above all, is not a refusal and is never read as one.
 */
const REFUSED_ISSUES = new Set([
  'INSTRUMENT_DECLINED',
  'TRANSACTION_REFUSED',
  'PAYER_CANNOT_PAY',
  'PAYER_ACTION_REQUIRED',
  'ORDER_NOT_APPROVED',
  'MAX_NUMBER_OF_PAYMENT_ATTEMPTS_EXCEEDED',
  'REDIRECT_PAYER_FOR_ALTERNATE_FUNDING',
  'PAYEE_BLOCKED_TRANSACTION',
  'COMPLIANCE_VIOLATION',
]);

/** Order statuses of a checkout order PayPal never completed (the same ones the payment check reads as "nothing taken"). */
const NEVER_COMPLETED = new Set([
  'CREATED',
  'SAVED',
  'APPROVED',
  'VOIDED',
  'PAYER_ACTION_REQUIRED',
]);

/**
 * The issue, when a capture's error is PayPal definitely refusing the payment; null for everything whose outcome is unknown (a
 * timeout, a network error, a 5xx, an issue not in the list).
 */
export function paypalCaptureRefused(error: unknown): string | null {
  if (!(error instanceof PayPalRequestError)) return null;
  if (error.httpStatus < 400 || error.httpStatus >= 500) return null;
  return error.issue && REFUSED_ISSUES.has(error.issue) ? error.issue : null;
}

/**
 * The status, when a capture PayPal answered (2xx) took no money: its captures were all DECLINED or FAILED, or there is no capture
 * and the order is one PayPal never completed. Null when a capture completed or is pending, or for anything else unexpected (left
 * to the payment check, never released blindly).
 */
export function paypalResultRefused(result: ExternalJson): string | null {
  const captures = ((result?.purchase_units ?? []) as ExternalJson[]).flatMap(
    (u) => (u?.payments?.captures ?? []) as ExternalJson[],
  );
  if (captures.length)
    return captures.every((c) => c?.status === 'DECLINED' || c?.status === 'FAILED')
      ? `capture_${String(captures[0].status).toLowerCase()}`
      : null;
  return typeof result?.status === 'string' && NEVER_COMPLETED.has(result.status)
    ? `order_${result.status.toLowerCase()}`
    : null;
}
