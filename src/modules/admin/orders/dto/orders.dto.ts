import { IsOptional } from 'class-validator';
import { AppError } from '../../../../common/errors.js';
import {
  Flag,
  OptionalText,
  Provided,
  Rule,
  Text,
} from '../../../../common/validation/decorators.js';

/** `GET /admin/orders` filters. Checked by AdminOrdersService (an unknown status is a 400). */
export class AdminOrdersQuery {
  /** `all` (default) or one of: `pending`, `paid`, `preorder_reserved`, `fulfilled`, `shipped`, `cancelled`, `refunded`. */
  @IsOptional()
  status?: string;

  /** How many orders to return, 1 to 100 (default 50). */
  @IsOptional()
  limit?: string;
}

/** Marking a paid order as shipped. */
export class ShipOrderDto {
  /** The carrier's tracking number; it is emailed to the customer. */
  @Text('trackingNumber', 200)
  trackingNumber!: string;

  /** e.g. `Canada Post`. */
  @OptionalText(100)
  carrier: string | null = null;
}

/** 8 to 100 letters, digits, `-` or `_` (a UUID fits). */
const requestKey = (value: unknown) => {
  if (typeof value !== 'string' || !/^[A-Za-z0-9_-]{8,100}$/.test(value))
    throw new AppError('requestKey must be 8 to 100 letters, digits, - or _.');
  return value;
};

/** A refund amount, when one is sent: a whole number of cents, 1 or more (null is refused, never read as "everything"). */
const amountCents = (value: unknown) => {
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 1)
    throw new AppError('amountCents must be a whole number of cents, 1 or more.');
  return value;
};

/** Refunding an order. */
export class RefundOrderDto {
  /** A refund may be requested with no body at all, which means "refund everything that is left". */
  static readonly allowEmptyBody = true;

  /**
   * How much to refund, in cents (1 up to what is still unrefunded). Leave out to refund everything that is left.
   * The upper limit depends on the order and its earlier refunds, so OrderRefundsService checks it.
   */
  @Provided()
  @Rule(amountCents)
  amountCents?: number;

  /**
   * Put the order's items back on sale. Only with the refund that completes the order's refund. Left out, nothing is restocked (as
   * before this choice existed); the admin's refund dialog always sends it, ticked by default when the order has not shipped.
   */
  @Provided()
  @Flag('restock')
  restock?: boolean;

  /**
   * The admin's own key for this one refund (a new one each time the refund dialog opens). Sending the same key again returns the first
   * request's result instead of refunding twice.
   */
  @Provided()
  @Rule(requestKey)
  requestKey?: string;
}

/** Cancelling an order: an unpaid one is simply let go, a paid one that has not shipped is refunded in full. */
export class CancelOrderDto {
  /** A cancel may be requested with no body at all. */
  static readonly allowEmptyBody = true;

  /** For a paid order: put its items back on sale (default yes). */
  @Provided()
  @Flag('restock')
  restock?: boolean;

  /** As for a refund: the same key again returns the first request's result. */
  @Provided()
  @Rule(requestKey)
  requestKey?: string;
}
