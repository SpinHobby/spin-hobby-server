import { IsOptional } from 'class-validator';
import { AppError } from '../../../../common/errors.js';
import { isCalendarDay } from '../../../../common/shop-day.js';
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

  /**
   * One of the Orders screen's tabs (checked by AdminOrdersService): `all` (default), `to-ship`, `to-pick-up`, `preorder`, `shipped`,
   * `refunded`. The answer's `counts` has every tab's count.
   */
  @IsOptional()
  view?: string;

  /** Search: part of the order number, the buyer's email or name. */
  @Provided()
  @OptionalText(100)
  q?: string | null;

  /** How many orders to skip, for the next pages (0 to 100000, default 0). */
  @IsOptional()
  offset?: string;
}

/** The order ids in a batch: "12,15,9" (or an array) of 1 to 100 order numbers. */
const orderIds = (value: unknown) => {
  const list = Array.isArray(value) ? value : typeof value === 'string' ? value.split(',') : [];
  const ids = list.map((v) => Number(typeof v === 'string' ? v.trim() : v));
  if (!ids.length || ids.length > MAX_BATCH || !ids.every((n) => Number.isInteger(n) && n > 0))
    throw new AppError(`ids must be 1 to ${MAX_BATCH} order numbers, separated by commas.`);
  return [...new Set(ids)];
};
/** The most packing slips printed in one go. */
export const MAX_BATCH = 100;

/** `GET /admin/orders/packing-slips`: the orders whose slips print together. */
export class PackingSlipsQuery {
  /** Order numbers separated by commas, e.g. `12,15,9`; 1 to 100. They print oldest paid first, the order they are packed in. */
  @Rule(orderIds)
  ids!: number[];
}

const day = (field: string) => (value: unknown) => {
  if (isCalendarDay(value)) return value;
  throw new AppError(`${field} must be a date like 2026-12-01.`);
};

/** `GET /admin/orders/export.csv`: orders paid in a period, both days included, Calgary days (checked by OrdersExportService). */
export class OrdersExportQuery {
  /** First day, e.g. `2026-12-01`. */
  @Rule(day('from'))
  from!: string;

  /** Last day, e.g. `2026-12-31`. */
  @Rule(day('to'))
  to!: string;
}

/** `GET /admin/orders/new-paid`: how many orders were paid after a moment. */
export class NewPaidQuery {
  /** A moment the server gave before (`asOf`), ISO 8601. Left out, the count is 0 and `asOf` starts the clock. */
  @Provided()
  @Rule((value) => {
    if (typeof value === 'string' && value.length <= 40 && !Number.isNaN(Date.parse(value)))
      return value;
    throw new AppError('since must be a date and time like 2026-12-18T01:00:00Z.');
  })
  since?: string;

  /** The `recentPaid` order numbers the server gave with `since`, already seen: "12,15" (up to 100). */
  @Provided()
  @Rule((value) => (value === '' || (Array.isArray(value) && !value.length) ? [] : orderIds(value)))
  seen?: number[];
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

/** Correcting the tracking of an order already marked shipped. */
export class CorrectTrackingDto {
  /** The right tracking number (the same one again only sends the email again). */
  @Text('trackingNumber', 200)
  trackingNumber!: string;

  /** e.g. `Canada Post`. Left out, the order keeps the carrier it has; blank clears it. */
  @Provided()
  @OptionalText(100)
  carrier?: string | null;

  /** Email the buyer the tracking again (default no). */
  @Provided()
  @Flag('emailCustomer')
  emailCustomer?: boolean;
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
