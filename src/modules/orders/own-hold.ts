import { createHash, randomBytes } from 'node:crypto';

/*
 * A buyer's own unfinished checkout must not block them (a PayPal window closed, a 3-D Secure step abandoned, a payment that
 * failed in the browser). "Own" is proven, never guessed: a signed-in buyer by their account, a guest by a random token that
 * POST /checkout/intent hands back once (`holdToken`). The browser keeps it for the tab and sends it back with /cart/quote and
 * /checkout/intent; the server keeps only its SHA-256 (provider_metadata.hold_token_hash), so the token can't be read back from
 * the database, an admin answer or a log. An email address is not proof: anyone can type one.
 *
 * What the proof allows is narrow (QuoteService.ownReleasable): the buyer's pending checkouts that no charge was asked for yet
 * (capture_started_at unset) leave the quote's stock and code count, and the next checkout cancels them as `superseded`. A paid
 * order, or one whose charge may be moving, is never touched. A missing, malformed or wrong token simply proves nothing.
 */

/**
 * What the buyer is told while their own earlier checkout for these items or this code has a charge that may still go through
 * (QuoteService.ownCharging): by POST /checkout/intent's 504 PAYMENT_UNCONFIRMED, and by POST /cart/quote's `paymentChecking`.
 */
export const OWN_CHECKING_MESSAGE =
  "We're still checking whether your earlier payment for this order went through. Please don't pay again yet. The check usually takes 5 to 10 minutes, sometimes a little longer: if it went through, we'll email your receipt; if it didn't, you haven't been charged and can pay again.";

/**
 * How long POST /cart/quote keeps telling a proven buyer how their own unsure payment ended (QuoteService.ownSettled), counted from
 * when it was settled. The payment check usually settles a charge 5 to 7 minutes after it was asked for, a provider that reports a
 * payment as in progress can take longer, and a buyer often leaves the tab and comes back much later (that evening, the next
 * morning): a day covers that. After it the receipt email has told them, and an old outcome must not read as news about a new cart.
 */
export const SETTLED_SHOWN_MINUTES = 24 * 60;

/** The provider_metadata key holding the token's hash. */
export const HOLD_TOKEN_HASH = 'hold_token_hash';

/** 32 random bytes, base64url: exactly 43 characters. */
const TOKEN_SHAPE = /^[A-Za-z0-9_-]{43}$/;

/** A new token for a checkout: the token goes to the browser once, only its hash is stored. */
export function newHoldToken(): { token: string; hash: string } {
  const token = randomBytes(32).toString('base64url');
  return { token, hash: holdTokenHash(token) };
}

export function holdTokenHash(token: string): string {
  return createHash('sha256').update(token).digest('hex');
}

/** The DTO rule: a token of the right shape, else null (a wrong one is treated as none, never as an error). */
export function holdToken(value: unknown): string | null {
  return typeof value === 'string' && TOKEN_SHAPE.test(value) ? value : null;
}

/** Who is asking, as far as it is proven: the signed-in account (set by the server) and the tab's token (from the browser). */
export interface HoldOwner {
  userId: string | null;
  holdToken: string | null;
}

/** An order row for staff (the admin's order answers): the same row without the token's hash, which is of no use to anyone. */
export function withoutHoldHash<T extends { provider_metadata?: unknown }>(order: T): T {
  const meta = order.provider_metadata;
  if (!meta || typeof meta !== 'object' || !(HOLD_TOKEN_HASH in meta)) return order;
  const { [HOLD_TOKEN_HASH]: _hash, ...rest } = meta as Record<string, unknown>;
  return { ...order, provider_metadata: rest };
}
