import { SquareRequestError } from '../../integrations/square/square-http.client.js';

/**
 * 4xx answers that settle nothing: 408 and 425 (try again later), 409 (a request with the same key is still running, so the first
 * attempt may yet take the money) and 429 (too many requests). PayPal's mean the same.
 */
export const UNSETTLED_STATUSES = new Set([408, 409, 425, 429]);
/** A 400 for a key already used with other details: the earlier request with that key may have charged. */
const UNSETTLED_CODES = new Set(['IDEMPOTENCY_KEY_REUSED']);

/**
 * Square refused this request itself, for certain (a 4xx whose meaning is final, such as an invalid value): no payment was made by
 * it, so its payment list saying "nothing for this order" a moment later can be trusted at once (PaymentsService.askProvider). Refunds
 * go by the same rule (OrderRefundsService).
 * A 5xx (a gateway 502 or 504 above all), a conflict or a rate limit proves nothing: the charge may still have gone through. Nor does
 * a 4xx that is not Square's own JSON error list (a proxy or a load balancer answered, not Square), or one with an unsettled code
 * anywhere in its list.
 */
export function squareRefusedForCertain(error: unknown): boolean {
  return (
    error instanceof SquareRequestError &&
    error.httpStatus >= 400 &&
    error.httpStatus < 500 &&
    !UNSETTLED_STATUSES.has(error.httpStatus) &&
    error.squareCodes.length > 0 &&
    !error.squareCodes.some((code) => UNSETTLED_CODES.has(code))
  );
}
