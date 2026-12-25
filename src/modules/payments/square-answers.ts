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

/** The error categories that are always about the request or our keys, so Square stopped before taking any payment. */
const FINAL_CATEGORIES = new Set<string | undefined>([
  'INVALID_REQUEST_ERROR',
  'AUTHENTICATION_ERROR',
]);
/** Codes that say "not now" rather than "no", whatever category they come with. */
const TEMPORARY_CODES = new Set([
  'TEMPORARY_ERROR',
  'BAD_GATEWAY',
  'GATEWAY_TIMEOUT',
  'REQUEST_TIMEOUT',
  'CONFLICT',
  'RATE_LIMITED',
  'INTERNAL_SERVER_ERROR',
  'SERVICE_UNAVAILABLE',
]);

/**
 * The stricter rule for letting an order go at once (PaymentsService.captureSquare), after which the payment check no longer asks Square
 * about it: a certain refusal (squareRefusedForCertain) in which every error is of a kind known to be final. Any other or missing
 * category leaves the order to the payment check.
 */
export function squareRefusalIsFinal(error: unknown): boolean {
  return (
    error instanceof SquareRequestError &&
    squareRefusedForCertain(error) &&
    error.squareCategories.length > 0 &&
    error.squareCategories.every((category) => FINAL_CATEGORIES.has(category)) &&
    !error.squareCodes.some((code) => TEMPORARY_CODES.has(code))
  );
}
