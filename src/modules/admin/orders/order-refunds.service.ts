import { Injectable, Logger } from '@nestjs/common';
import { inventoryEvents } from '../../../common/inventory-events.js';
import { AppError, errorText, notFound } from '../../../common/errors.js';
import { moneyText } from '../../../common/money.js';
import { Db, type Queryable } from '../../../database/db.service.js';
import type { MovedProductRow, OrderRow } from '../../../database/rows.js';
import { EmailService, type RefundEmailKind } from '../../../integrations/email/email.service.js';
import { PayPalClient } from '../../../integrations/paypal/paypal.client.js';
import { SquareCatalogClient } from '../../../integrations/square/square-catalog.client.js';
import {
  SquareHttpClient,
  SquareRequestError,
} from '../../../integrations/square/square-http.client.js';
import { isManualId, MANUAL_ID_PREFIX } from '../../catalog/manual-id.js';
import { OrderAlertsService } from '../../orders/order-alerts.service.js';
import { OrdersService } from '../../orders/orders.service.js';
import { AWAITING_DECISION } from '../../orders/paid-after-cancel.js';
import {
  LOCK_MOVED_OF,
  LOCK_STOCK_OF,
  MOVE_TO_WAITING,
  MOVED_FROM,
  TAKEN_BEFORE_MOVE,
  TOOK_UNITS,
  UNITS_OF,
} from '../../orders/short-stock.js';
import { STUCK_AFTER_MINUTES } from '../../orders/unsure-charge.js';
import { formatShopTime } from '../../../common/shop-time.js';
import type { ExternalJson } from '../../../common/external-json.js';
import { refundCheckIntervalMinutes } from '../../../config/payments.config.js';
import { RewardsService } from '../../rewards/rewards.service.js';
import { squareRefusedForCertain, UNSETTLED_STATUSES } from '../../payments/square-answers.js';
import { testPaymentsActive } from '../../payments/test-payments.js';
import { SAMPLE_PREFIX } from '../../sample/catalog.js';
import { AdminLog } from '../admin-log.service.js';
import type { CancelOrderDto, RefundOrderDto } from './dto/orders.dto.js';

/** A timestamp as a fixed ISO string (to the second, UTC), so a repeated Square call sends exactly the same body. */
const ISO = (column: string) =>
  `to_char(${column} at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"')`;

/** Statuses an order has been paid in, so it can still be refunded. */
const REFUNDABLE = ['paid', 'preorder_reserved', 'shipped', 'fulfilled'];

/**
 * What an order has been refunded so far (pending refunds count: their money may already have moved), for the admin's lists and
 * reports, as an expression on `public.orders o`.
 */
export const REFUNDED_CENTS_SQL = `(select coalesce(sum(r.amount_cents), 0) from public.order_refunds r
     where r.order_id = o.id and r.status <> 'failed')::int`;
export const REFUND_TOTALS_AS_JSON = `${REFUNDED_CENTS_SQL} as refunded_cents`;

/**
 * Every refund of the order was recorded by these refund tools: each of its 'refunded' events carries the refund's number (older refunds'
 * events don't), and none is older. An order refunded in part before them and in full after has lines whose stock nobody recorded.
 */
const ALL_REFUNDS_RECORDED = `exists (select 1 from public.order_events e where e.order_id = o.id and e.event_type = 'refunded' and e.data->>'refund' is not null)
  and not exists (select 1 from public.order_events e where e.order_id = o.id and e.event_type = 'refunded' and e.data->>'refund' is null)`;

/**
 * What an order's history adds to its stage (order-stage.ts, StageFacts; stageFacts() reads the same from events in hand): marked
 * ready for pickup, cancelled by Cancel order (its refund says so), and refunded by these refund tools. Expects `public.orders o`.
 */
export const STAGE_FACTS_AS_JSON = `exists (select 1 from public.order_events e where e.order_id = o.id and e.event_type = 'pickup_ready') as pickup_ready,
  exists (select 1 from public.order_events e where e.order_id = o.id and e.event_type = 'refunded' and e.data->>'cancel' = 'true') as cancelled_by_staff,
  (${ALL_REFUNDS_RECORDED}) as refund_recorded`;

/** The order's refunds, oldest first. */
const REFUNDS_OF = `select id, seq, amount_cents, status, restock, cancel, request_key
  from public.order_refunds where order_id = $1 order by seq`;

/** The provider's own id of refund $2 of order $1, once it accepted that refund without finishing it (recordAccepted). */
const ACCEPTED_AS = `select data ->> 'provider_refund_id' as id from public.order_events
  where order_id = $1 and event_type = 'refund_pending' and (data ->> 'refund')::int = $2 limit 1`;

/**
 * Order $1's hand-entered units that go back on sale in our own count: what it took (TOOK_UNITS), less what MOVE_TO_WAITING gave to waiting
 * orders. Those of a product since moved to Square go back there instead (GONE_UNITS).
 */
const SHOP_UNITS_BACK = `select it.square_variation_id, ${UNITS_OF('$1')} as qty
       from public.order_items it
       join public.catalog_products p on p.square_item_id = it.square_item_id and p.source = 'manual'
      where it.order_id = $1 and ${TOOK_UNITS}
        and not exists (select 1 from public.moved_products mp where mp.old_item_id = it.square_item_id)
      group by 1`;

/**
 * Order $1's hand-entered units that our own count can't take back, since the product is no longer in it: `moved_to` is its variation in
 * Square when it was moved there, null when nobody knows where it went. Left out are the units no longer owed: of a payment recorded
 * after the move (nothing was taken off for it), of an order whose units were back in our count before the move (Square was given them
 * with the rest), and of a product the shop kept no count for. Read once orders.shop_restocked_at is set.
 */
const GONE_UNITS = `select min(it.name) as name, m.square_variation_id as moved_to, ${UNITS_OF('$1')} as quantity
       from public.order_items it
       join public.orders o on o.id = it.order_id
       left join public.moved_products m on m.old_item_id = it.square_item_id and m.old_variation_id = it.square_variation_id
      where it.order_id = $1 and ${TOOK_UNITS} and starts_with(it.square_item_id, '${MANUAL_ID_PREFIX}')
        and case when m.old_item_id is null
                 then not exists (select 1 from public.catalog_products p where p.square_item_id = it.square_item_id)
                 else ${TAKEN_BEFORE_MOVE} and m.moved_at <= o.shop_restocked_at
            end
      group by it.square_variation_id, m.square_variation_id
     having ${UNITS_OF('$1')} > 0
      order by 2`;

/**
 * Puts a hand-entered product's units back: the exact reverse of what OrdersService.recordPayment took off when it was paid, or
 * AdminOrdersService.ship when a pre-order left.
 */
const RESTOCK_SHOP_ITEMS = `update public.inventory_snapshots s
    set quantity = s.quantity + back.qty
   from (
     ${SHOP_UNITS_BACK}
   ) back
  where s.square_variation_id = back.square_variation_id and s.quantity is not null
  returning s.square_variation_id as variation_id, back.qty as quantity`;

/**
 * Staff pressed Cancel order on a checkout whose latest charge attempt is younger than STUCK_AFTER_MINUTES: that request may still be
 * answered, so the cancel is refused, with why and when (on the shop's clock) it can be pressed again (OrdersService.cancelUnpaid).
 * `order` is read after the refusal, so a retry that started meanwhile is counted from its own start.
 */
function tooSoonToCancel(order: Pick<OrderRow, 'provider'> & { started_at: string | null }) {
  const provider = order.provider === 'paypal' ? 'PayPal' : 'Square';
  const started = order.started_at ? Date.parse(order.started_at) : Date.now();
  const ago = Math.max(0, Math.floor((Date.now() - started) / 60_000));
  const from = started + STUCK_AFTER_MINUTES * 60_000;
  const left = Math.max(1, Math.ceil((from - Date.now()) / 60_000));
  const at = formatShopTime(Math.max(from, Date.now() + 60_000), {
    hour: 'numeric',
    minute: '2-digit',
  });
  return new AppError(
    `A payment for this order is in progress: its charge was asked for ${ago < 1 ? 'less than a minute' : `${ago} minute${ago === 1 ? '' : 's'}`} ago and ${provider} may still answer it, so the order can't be cancelled yet. Try again at ${at} (in ${left} minute${left === 1 ? '' : 's'}), after looking the order up in ${provider}: if the money is there, don't cancel.`,
    409,
    'PAYMENT_IN_PROGRESS',
  );
}

interface RefundRow {
  id: number;
  seq: number;
  amount_cents: number;
  status: 'pending' | 'completed' | 'failed';
  restock: boolean;
  cancel: boolean;
  request_key: string | null;
}
type Order = OrderRow & { restocked_at: string | null; shop_restocked_at: string | null };
type PutBack = Pick<RefundResult, 'restocked' | 'restockError' | 'handCount'>;
interface SquareLine {
  square_variation_id: string;
  quantity: number;
}

/** What staff are told when some of a refunded order's products are in neither our own list nor Square's: only a person can count them. */
const notOurs = (names: string[]) =>
  names.length === 1
    ? `${names[0]} is no longer in our own stock list, so trying again can't add it. Correct its count in Square or Admin > Products.`
    : `${names.join(', ')} are no longer in our own stock list, so trying again can't add them. Correct their counts in Square or Admin > Products.`;

/** The products of a restock that only a person can count (notOurs): trying again never puts them back. */
export interface HandCount {
  items: string[];
  /** Everything else is back on sale, so nothing is left to try again. */
  othersBack: boolean;
}

/** Where an order's freed units went, when some went to paid orders that were waiting for them instead of on sale. */
export interface UnitsWent {
  /** The waiting orders, and how many units each got. */
  toOrders: { orderId: number; quantity: number }[];
  /** How many units went on sale. */
  onSale: number;
}

export interface RefundResult {
  status: string;
  /** Whether the refund email went out this time (never on a repeated request). */
  customerEmailed: boolean;
  /** This refund's amount. */
  amountCents: number;
  /** Everything refunded on the order so far, this refund included. */
  refundedCents: number;
  /** What can still be refunded. */
  remainingCents: number;
  /** Whether the order's items are back on sale (by this request or an earlier one), those in `unitsWent.toOrders` aside. */
  restocked: boolean;
  /** Only when some of its units went to waiting orders, by this request or an earlier one. */
  unitsWent?: UnitsWent;
  /**
   * Why putting the items back in Square failed. The refund stands and our own stock already has its units back; POST
   * /admin/orders/:id/restock ("Put items back on sale") tries Square again.
   */
  restockError?: string;
  /** Only when `restockError` names products that have to be counted by hand. */
  handCount?: HandCount;
  /** True when this was a repeat of a request that had already gone through: nothing was refunded again. */
  replayed?: boolean;
}

interface Request {
  amountCents?: number;
  restock?: boolean;
  requestKey?: string;
  cancel: boolean;
}

/** Where a refund the provider answered about stands: the money went back, it is still on its way, or it ended without going back. */
export type RefundProgress = 'completed' | 'waiting' | 'failed';
/** Square's FAILED and REJECTED, PayPal's FAILED and CANCELLED. */
const ENDED_UNPAID = new Set(['FAILED', 'REJECTED', 'CANCELLED']);
/** Only a plain COMPLETED is a finished refund: a status this code does not know waits, and is asked about again. */
const progressOf = (refund: ExternalJson): RefundProgress =>
  refund?.status === 'COMPLETED'
    ? 'completed'
    : ENDED_UNPAID.has(String(refund?.status))
      ? 'failed'
      : 'waiting';

const hasShipped = (order: Pick<OrderRow, 'status' | 'shipped_at'>) =>
  order.status === 'shipped' || !!order.shipped_at;
/** Money that is not refused for certain: pending and completed refunds. */
const counted = (refunds: RefundRow[]) =>
  refunds.filter((r) => r.status !== 'failed').reduce((sum, r) => sum + r.amount_cents, 0);

/**
 * The provider said no for certain (a final 4xx, by the rule charges go by: square-answers.ts), or was never asked (no keys: our
 * client's own 503), so no money moved and the refund can be let go. Anything else (a network error, a 5xx, a conflict with a request
 * still running) leaves the outcome unknown, so the refund stays pending and counts against what is left.
 */
const definitelyRefused = (error: unknown) => {
  if (error instanceof SquareRequestError) return squareRefusedForCertain(error);
  if (!(error instanceof AppError)) return false;
  if (error.status === 503) return true;
  const status = Number(error.extra?.providerStatus);
  return status >= 400 && status < 500 && !UNSETTLED_STATUSES.has(status);
};

/**
 * Answers given before the request itself is read: our keys were turned down (401, 403) or are missing (our client's own 503). They say
 * nothing about an earlier try of the same refund.
 */
const notEvenRead = (error: unknown) => {
  if (error instanceof SquareRequestError) return [401, 403].includes(error.httpStatus);
  if (!(error instanceof AppError)) return false;
  return error.status === 503 || [401, 403].includes(Number(error.extra?.providerStatus));
};

const providerOf = (order: Pick<OrderRow, 'provider'>) =>
  order.provider === 'paypal' ? 'PayPal' : 'Square';

/** What staff are told when a refund's outcome is unknown: the same dialog's button repeats this refund, never a new one. */
const unconfirmed = (order: Pick<OrderRow, 'provider'>, refund: RefundRow, error?: unknown) => {
  const provider = providerOf(order);
  return new AppError(
    `${provider} has not confirmed the ${moneyText(refund.amount_cents)} refund on this order, so it is not known yet whether the money went back. Don't start another refund, here or in ${provider}. Leave this window open and press its button again in a few minutes: that asks ${provider} about this same refund. If it still isn't confirmed, look the order up in ${provider}.`,
    error instanceof AppError ? error.status : 502,
    'REFUND_UNCONFIRMED',
  );
};

/** What staff are told when the provider accepted a refund but has not finished it: who follows it from here. */
const stillOnItsWay = (order: Pick<OrderRow, 'provider'>, refund: RefundRow) => {
  const provider = providerOf(order);
  const next = refundCheckIntervalMinutes()
    ? `The shop keeps asking ${provider} and finishes this refund by itself, so you can close this window. If it does not go through, the owner and staff are emailed.`
    : `Leave this window open and press its button again in a few minutes: that asks ${provider} about this same refund.`;
  return new AppError(
    `${provider} has accepted the ${moneyText(refund.amount_cents)} refund on this order but has not finished it yet. Until it has, the buyer is not emailed and no items go back on sale. Don't start another refund, here or in ${provider}. ${next}`,
    409,
    'REFUND_PENDING',
  );
};
/** What staff are told when the provider ended a refund it had accepted: it no longer counts, so they can start a new one. */
const notRefunded = (order: Pick<OrderRow, 'provider'>, refund: RefundRow) =>
  new AppError(
    `${providerOf(order)} did not complete the ${moneyText(refund.amount_cents)} refund on this order. Nothing was refunded by it, and the buyer was not emailed. Close this window and start the refund again.`,
    409,
    'REFUND_FAILED',
  );

/**
 * Refunds (whole or partial) and cancels, so that the money adds up and a one-of-a-kind item goes back on sale.
 *
 * Each refund is a row in order_refunds, reserved (pending) with the order locked before the provider is asked, so the amount left
 * is always the total minus what was really refunded, two presses can't both take the same remainder, and the provider's idempotency
 * key comes from the refund's own number. A request repeated with the same `requestKey` returns the first one's result; with another
 * amount it is refused with what the first one refunded (EARLIER_REFUND_COMPLETED), and after a refusal with REFUND_REFUSED.
 *
 * A refund the provider accepted but has not finished stays pending too, with a 'refund_pending' event holding the provider's id for
 * it. From then on it is looked up, never sent again, by the next request for the order and by RefundCheckService. Only once it is
 * completed is it recorded, the buyer emailed and the stock put back; one that ends unpaid is marked failed ('refund_failed').
 *
 * Restocking happens at most once per order (orders.restocked_at) and mirrors what a paid web order took: hand-entered products get
 * back the units it really took from our own stock (none for a unit already gone when the payment arrived, and none that another paid
 * order is still waiting for: that order gets it, short-stock.ts), or get them in Square when the product was moved there since the
 * payment, however it was paid (GONE_UNITS); and Square-stocked products paid through Square (whose Square order
 * took them off Square's count) get their units added back in Square, the way a cancelled eBay sale's are; Square's webhook then
 * brings our snapshot up to date as it does after a sale. A PayPal or test order never touched Square's count, so it gets nothing
 * there.
 */
@Injectable()
export class OrderRefundsService {
  private readonly logger = new Logger(OrderRefundsService.name);

  constructor(
    private readonly db: Db,
    private readonly log: AdminLog,
    private readonly email: EmailService,
    private readonly paypal: PayPalClient,
    private readonly square: SquareHttpClient,
    private readonly squareCatalog: SquareCatalogClient,
    private readonly rewards: RewardsService,
    private readonly orders: OrdersService,
    private readonly alerts: OrderAlertsService,
  ) {}

  /** Refunds `amountCents`, or everything that is left; see RefundOrderDto for the restock default. */
  refund(adminId: string, orderId: number, dto: RefundOrderDto): Promise<RefundResult> {
    return this.run(adminId, orderId, {
      amountCents: dto.amountCents,
      restock: dto.restock,
      requestKey: dto.requestKey,
      cancel: false,
    });
  }

  /**
   * Cancels an order. An unpaid checkout is let go at once (its hold on the stock ends now). A paid order that has not shipped is
   * refunded in full (what is left of it), its items go back on sale unless `restock` is false, and the buyer gets the refund email.
   * A shipped order is refused: refund it instead. Refunding is the owner's (`isOwner`), as for POST /refund.
   */
  async cancel(
    adminId: string,
    isOwner: boolean,
    orderId: number,
    dto: CancelOrderDto,
  ): Promise<RefundResult> {
    const read = () =>
      this.db.one<
        Pick<OrderRow, 'status' | 'total_cents' | 'provider'> & { started_at: string | null }
      >(
        `select status, total_cents, provider, provider_metadata ->> 'capture_started_at' as started_at
           from public.orders where id = $1`,
        [orderId],
      );
    const order = await read();
    if (!order) throw notFound('Order');
    if (order.status === 'pending' || order.status === 'cancelled') {
      const unpaid =
        order.status === 'pending' ? await this.orders.cancelUnpaid(orderId, adminId) : null;
      const first = !!unpaid?.cancelled;
      if (unpaid?.inProgress)
        throw new AppError(
          'The payment provider says the payment for this order is still in progress, so it may still go through. Let it finish, or void it in Square or PayPal; the shop then lets the order go on its own.',
          409,
        );
      // refused: word it from the order as it is now, not as it was before cancelUnpaid locked it
      const now = unpaid && !first ? await read() : null;
      if (now && now.status === 'pending') throw tooSoonToCancel(now);
      if (now && now.status !== 'cancelled')
        throw new AppError(
          'This order was paid a moment ago, so it was not cancelled. Open it again: cancelling a paid order refunds it.',
          409,
          'ORDER_PAID',
        );
      if (first) await this.log.write(adminId, 'order.cancelled', String(orderId), { paid: false });
      return {
        status: 'cancelled',
        customerEmailed: false,
        amountCents: 0,
        refundedCents: 0,
        remainingCents: 0,
        restocked: false,
        ...(first ? {} : { replayed: true }),
      };
    }
    if (!isOwner)
      throw new AppError(
        'Only the owner can cancel a paid order, because it refunds the payment.',
        403,
      );
    return this.run(adminId, orderId, {
      restock: dto.restock,
      requestKey: dto.requestKey,
      cancel: true,
    });
  }

  private async run(adminId: string, orderId: number, request: Request): Promise<RefundResult> {
    const { order, refund, replay, earlier, repeated } = await this.reserve(
      adminId,
      orderId,
      request,
    );
    const progress = replay ? 'completed' : await this.ask(order, refund, repeated);
    if (progress === 'waiting') throw stillOnItsWay(order, refund);
    if (progress === 'failed') {
      await this.fail(adminId, order, refund);
      throw notRefunded(order, refund);
    }
    // an earlier refund finished by this request is recorded, restocked and emailed like any other
    const { first, refundedCents, restocked, restockError, handCount, customerEmailed } =
      await this.finish(adminId, order, refund);
    if (earlier)
      throw new AppError(
        `An earlier refund of ${moneyText(refund.amount_cents)} on this order had not been confirmed; it has now gone through. Check what is left before refunding again.`,
        409,
        'EARLIER_REFUND_COMPLETED',
      );
    const total = Number(order.total_cents);
    const status = refundedCents >= total ? 'refunded' : order.status;
    return {
      status,
      customerEmailed,
      amountCents: refund.amount_cents,
      refundedCents,
      remainingCents: Math.max(total - refundedCents, 0),
      restocked,
      ...(await this.unitsWent(order, restocked)),
      ...(restockError ? { restockError } : {}),
      ...(handCount ? { handCount } : {}),
      ...(first ? {} : { replayed: true }),
    };
  }

  /**
   * Asks the provider again about a refund it accepted earlier, and records how it ended (RefundCheckService): completed like one that
   * was answered at once, or failed, with an email to the owner and staff. In the name of whoever asked for the refund. Null when it
   * has been settled meanwhile.
   */
  async followUp(refundId: number): Promise<RefundProgress | null> {
    const refund = await this.db.one<RefundRow & { order_id: number; actor_id: string | null }>(
      "select * from public.order_refunds where id = $1 and status = 'pending'",
      [refundId],
    );
    if (!refund) return null;
    const order = (await this.db.one<Order>('select * from public.orders where id = $1', [
      refund.order_id,
    ]))!;
    const progress = await this.ask(order, refund, true);
    if (progress === 'completed') await this.finish(refund.actor_id, order, refund);
    if (progress === 'failed') {
      await this.fail(refund.actor_id, order, refund, { alert: true });
      await this.alerts.notifyPending();
    }
    return progress;
  }

  /** Records a completed refund, puts the items back on sale when it asked for that, and emails the buyer the first time. */
  private async finish(actorId: string | null, order: Order, refund: RefundRow) {
    const { first, refundedCents } = await this.complete(actorId, order, refund);
    const { restocked, restockError, handCount }: PutBack = refund.restock
      ? await this.putBack(actorId, order)
      : { restocked: await this.isRestocked(order.id) };
    const customerEmailed = first ? await this.emailBuyer(order, refund, refundedCents) : false;
    return { first, refundedCents, restocked, restockError, handCount, customerEmailed };
  }

  /**
   * With the order locked: finds the refund this request repeats, or an earlier one whose outcome is still unknown (finished first,
   * with its own key), or checks the request and reserves a new refund for it.
   */
  private reserve(adminId: string, orderId: number, request: Request) {
    return this.db.transaction(async (tx) => {
      const order = await this.db.one<Order>(
        'select * from public.orders where id = $1 for update',
        [orderId],
        tx,
      );
      if (!order) throw notFound('Order');
      const refunds = await this.db.many<RefundRow>(REFUNDS_OF, [orderId], tx);
      const same = request.requestKey
        ? refunds.find((r) => r.request_key === request.requestKey)
        : undefined;
      if (same?.status === 'failed')
        throw new AppError(
          'The payment provider refused this refund. Nothing was refunded.',
          409,
          'REFUND_REFUSED',
        );
      // the same key with another amount is not a repeat: that refund is finished first and its real amount told, never answered as
      // if the new amount had been refunded
      if (same)
        return {
          order,
          refund: same,
          replay: same.status === 'completed',
          earlier: request.amountCents !== undefined && request.amountCents !== same.amount_cents,
          repeated: true,
        };
      const pending = refunds.find((r) => r.status === 'pending');
      if (pending) {
        // the same press sent twice without a key (a double click) is this refund; anything else is told about it afterwards
        const repeat =
          !request.requestKey &&
          !pending.request_key &&
          pending.cancel === request.cancel &&
          (request.amountCents === undefined || request.amountCents === pending.amount_cents);
        return { order, refund: pending, replay: false, earlier: !repeat, repeated: true };
      }

      if (request.cancel && hasShipped(order))
        throw new AppError("A shipped order can't be cancelled. Refund it instead.", 409);
      if (!order.provider_payment_id || !REFUNDABLE.includes(order.status))
        throw new AppError('This order cannot be refunded.');
      const total = Number(order.total_cents);
      const remaining = total - counted(refunds);
      if (remaining <= 0) throw new AppError('This order has already been refunded in full.');
      const amount = request.amountCents ?? remaining;
      if (!Number.isInteger(amount) || amount < 1)
        throw new AppError('amountCents must be a whole number of cents, 1 or more.');
      if (amount > remaining)
        throw new AppError(
          `Only ${moneyText(remaining)} is left to refund on this order.`,
          400,
          'MORE_THAN_LEFT',
          { remainingCents: remaining },
        );
      const completes = amount === remaining;
      // a refund restocks only when asked (the admin's refund dialog always says, ticked by default for an order that has not
      // shipped), so a request that leaves it out (the older Refund button) never puts items back unannounced; a cancel restocks
      // unless told not to, since only an unshipped order can be cancelled
      const restock = request.restock ?? (request.cancel && completes);
      if (restock && !completes)
        throw new AppError(
          'Items go back on sale only with the refund that completes the order’s refund.',
        );
      const refund = await this.db.one<RefundRow>(
        `insert into public.order_refunds (order_id, seq, amount_cents, restock, cancel, request_key, actor_id)
         values ($1, $2, $3, $4, $5, $6, $7)
         returning id, seq, amount_cents, status, restock, cancel, request_key`,
        [
          orderId,
          (refunds.at(-1)?.seq ?? 0) + 1,
          amount,
          restock,
          request.cancel,
          request.requestKey ?? null,
          adminId,
        ],
        tx,
      );
      return { order, refund: refund!, replay: false, earlier: false, repeated: false };
    });
  }

  /**
   * Asks the provider that took the payment, and says where the refund stands. One key per refund, spin-hobby-refund-{order}-n{seq}:
   * asking again (a retry, a double press) returns the provider's first answer, never a second refund. One it accepted without
   * finishing is looked up instead, since that first answer never changes. A definite "no" lets the reserved refund go; an unknown
   * outcome, a failed lookup always included, keeps it pending, and staff are told so (REFUND_UNCONFIRMED). So does a `repeated` try
   * (the refund was already pending) that the provider turned away unread: the first try's outcome is still unknown.
   */
  private async ask(order: Order, refund: RefundRow, repeated: boolean): Promise<RefundProgress> {
    // a test payment on a local copy with no payment keys (PaymentsService.captureTest) moved no money, so its refund moves none either
    if (order.provider_payment_id === `test-${order.id}` && testPaymentsActive(order.provider))
      return 'completed';
    const accepted = await this.db.one<{ id: string }>(ACCEPTED_AS, [order.id, refund.seq]);
    let answer: ExternalJson;
    try {
      answer = accepted ? await this.lookUp(order, accepted.id) : await this.request(order, refund);
    } catch (error) {
      if (accepted || !definitelyRefused(error) || (repeated && notEvenRead(error))) {
        this.logger.warn(
          `Refund ${refund.seq} of order #${order.id} is not confirmed: ${errorText(error)}`,
        );
        throw unconfirmed(order, refund, error);
      }
      await this.db.exec(
        "update public.order_refunds set status = 'failed' where id = $1 and status = 'pending'",
        [refund.id],
      );
      throw error;
    }
    const progress = progressOf(answer);
    if (progress === 'waiting' && !accepted) {
      // an answer that names no refund (not the provider's own, say) can't be followed, so its outcome is unknown
      if (!answer?.id) throw unconfirmed(order, refund);
      await this.recordAccepted(order, refund, String(answer.id));
    }
    return progress;
  }

  /** Sends the refund to the provider and returns the provider's refund. */
  private async request(order: Order, refund: RefundRow): Promise<ExternalJson> {
    const key = `spin-hobby-refund-${order.id}-n${refund.seq}`;
    if (order.provider === 'paypal')
      return this.paypal.refund(order.provider_payment_id!, refund.amount_cents, key);
    const answer = await this.square.request(
      '/v2/refunds',
      {
        idempotency_key: key,
        payment_id: order.provider_payment_id,
        amount_money: { amount: refund.amount_cents, currency: 'CAD' },
      },
      key,
    );
    return answer.refund;
  }

  /** The provider's refund as it is now. */
  private async lookUp(order: Order, providerRefundId: string): Promise<ExternalJson> {
    if (order.provider === 'paypal') return this.paypal.getRefund(providerRefundId);
    return (await this.square.get(`/v2/refunds/${encodeURIComponent(providerRefundId)}`)).refund;
  }

  /** Notes once, in the order's history, that the provider accepted the refund and under which id it is followed. */
  private recordAccepted(order: Order, refund: RefundRow, providerRefundId: string) {
    return this.db.transaction(async (tx) => {
      await this.db.exec('select 1 from public.orders where id = $1 for update', [order.id], tx);
      if (await this.db.one(ACCEPTED_AS, [order.id, refund.seq], tx)) return;
      await this.event(tx, order.id, null, 'refund_pending', {
        amount_cents: refund.amount_cents,
        refund: refund.seq,
        provider_refund_id: providerRefundId,
      });
    });
  }

  /**
   * The provider ended the refund without paying anything back: it no longer counts, so staff can refund again. With `alert` (nobody
   * is there to read the answer) the event is also a money alert to the owner and staff (OrderAlertsService).
   */
  private fail(
    actorId: string | null,
    order: Order,
    refund: RefundRow,
    { alert = false }: { alert?: boolean } = {},
  ) {
    return this.db.transaction(async (tx) => {
      await this.db.exec('select 1 from public.orders where id = $1 for update', [order.id], tx);
      const first = await this.db.one(
        "update public.order_refunds set status = 'failed' where id = $1 and status = 'pending' returning id",
        [refund.id],
        tx,
      );
      if (first)
        await this.event(tx, order.id, actorId, 'refund_failed', {
          amount_cents: refund.amount_cents,
          refund: refund.seq,
          ...(alert ? { delivered: false } : {}),
        });
    });
  }

  /**
   * Puts a fully refunded order's items back on sale when that did not happen with the refund: staff left restock unticked, or
   * Square refused its half ("Put items back on sale" in the admin; owner only, as for a refund). Repeating it changes nothing.
   *
   * Only when every refund was recorded by these refund tools (order-stage.ts offers it on the same rule): an order refunded, even
   * in part, before them never had restocked_at set, so its items may have gone back by hand or been sold again long since; adding them now could
   * sell what the shop no longer has. Those are left to Admin > Products.
   */
  async restock(adminId: string, orderId: number) {
    const order = await this.db.one<Order & { refund_recorded: boolean }>(
      `select o.*, (${ALL_REFUNDS_RECORDED}) as refund_recorded
         from public.orders o where o.id = $1`,
      [orderId],
    );
    if (!order) throw notFound('Order');
    if (order.status !== 'refunded')
      throw new AppError(
        'Only a fully refunded order’s items can be put back on sale this way.',
        409,
      );
    if (order.restocked_at)
      return {
        status: order.status,
        restocked: true,
        ...(await this.unitsWent(order, true)),
        replayed: true,
      };
    if (!order.refund_recorded)
      throw new AppError(
        'This order was refunded before the refund tools recorded whether its items went back on sale. Check the stock in Admin > Products instead.',
        409,
        'REFUND_TOO_OLD_TO_RESTOCK',
      );
    const { restocked, restockError, handCount } = await this.putBack(adminId, order);
    await this.log.write(adminId, 'order.restocked', String(orderId), { restocked });
    return {
      status: order.status,
      restocked,
      ...(await this.unitsWent(order, restocked)),
      ...(restockError ? { restockError } : {}),
      ...(handCount ? { handCount } : {}),
    };
  }

  /**
   * Records the refund once (the first request to complete it; a repeat finds it done), in one transaction with the order's status,
   * history, the admin log and the rewards points the refunded money had earned.
   */
  private async complete(actorId: string | null, order: Order, refund: RefundRow) {
    return this.db.transaction(async (tx) => {
      await this.db.exec('select 1 from public.orders where id = $1 for update', [order.id], tx);
      const first = !!(await this.db.one(
        "update public.order_refunds set status = 'completed', completed_at = now() where id = $1 and status = 'pending' returning id",
        [refund.id],
        tx,
      ));
      const refundedCents = await this.refundedCents(order.id, tx);
      if (first) {
        if (refundedCents >= Number(order.total_cents))
          await this.db.exec(
            "update public.orders set status = 'refunded' where id = $1",
            [order.id],
            tx,
          );
        await this.event(tx, order.id, actorId, 'refunded', {
          amount_cents: refund.amount_cents,
          refund: refund.seq,
          ...(refund.cancel ? { cancel: true } : {}),
        });
        if (refund.cancel)
          await this.event(tx, order.id, actorId, 'cancelled', {
            refunded_cents: refund.amount_cents,
          });
        // the admin log names a person; a refund finished later can be of someone whose account is gone
        if (actorId)
          await this.log.write(
            actorId,
            refund.cancel ? 'order.cancelled' : 'order.refunded',
            String(order.id),
            { amountCents: refund.amount_cents, restock: refund.restock },
            tx,
          );
        // the refunded share of the rewards points the order earned
        await this.rewards.takeBackForRefund(order.id, refund.amount_cents, actorId, tx);
      }
      return { first, refundedCents };
    });
  }

  /**
   * Puts the order's items back on sale, at most once per order, in two halves marked apart so that a Square outage never keeps
   * our own units off sale: first our own stock (hand-entered products, orders.shop_restocked_at), then Square's count for the
   * Square-stocked lines of a Square-paid order and for products moved to Square since. orders.restocked_at is set (with a 'restocked'
   * event) once both are done; a Square failure is recorded as 'restock_failed' and the next try asks Square again with the same keys.
   * So is a unit whose product is in neither count any more: that order is never said to be back on sale.
   */
  private async putBack(actorId: string | null, order: Order): Promise<PutBack> {
    const own = await this.db.transaction(async (tx) => {
      const row = await this.db.one<{ done: boolean; shop_at: string | null }>(
        `select restocked_at is not null as done, ${ISO('shop_restocked_at')} as shop_at
           from public.orders where id = $1 for update`,
        [order.id],
        tx,
      );
      if (row!.done)
        return {
          done: true,
          at: null,
          changed: [] as string[],
          lines: [] as SquareLine[],
          gone: [] as string[],
        };
      let at = row!.shop_at;
      let changed: string[] = [];
      if (!at) {
        // with the stock locked, so a product moving to Square right now is clearly moved before or after this (GONE_UNITS)
        await this.db.exec(LOCK_STOCK_OF, [order.id], tx);
        await this.db.exec(LOCK_MOVED_OF, [order.id], tx);
        at = (await this.db.one<{ at: string }>(
          `update public.orders set shop_restocked_at = clock_timestamp() where id = $1 returning ${ISO('shop_restocked_at')} as at`,
          [order.id],
          tx,
        ))!.at;
        await this.db.exec(MOVE_TO_WAITING, [order.id, AWAITING_DECISION], tx);
        changed = (
          await this.db.many<{ variation_id: string }>(RESTOCK_SHOP_ITEMS, [order.id], tx)
        ).map((r) => r.variation_id);
      }
      const { lines, gone } = await this.linesForSquare(order, tx);
      const done = !lines.length && !gone.length;
      if (done) await this.markRestocked(tx, order.id, actorId);
      return { done, at, changed, lines, gone };
    });
    inventoryEvents.changed(own.changed);
    if (own.done) return { restocked: true };

    // Square's half is asked for until it is done, and never again after: an item named in `gone` can keep this order open for weeks
    const sent = await this.db.one(
      `select 1 from public.order_events
        where order_id = $1 and event_type = 'restock_failed' and data ->> 'square_back' = 'true' limit 1`,
      [order.id],
    );
    const refused = sent ? undefined : await this.restockSquare(order, own.lines, own.at!);
    const error = [refused, own.gone.length ? notOurs(own.gone) : null].filter(Boolean).join(' ');
    if (error) {
      await this.event(undefined, order.id, actorId, 'restock_failed', {
        error,
        own_stock_back: true,
        square_back: !refused,
      });
      return {
        restocked: false,
        restockError: error,
        ...(own.gone.length ? { handCount: { items: own.gone, othersBack: !refused } } : {}),
      };
    }
    await this.db.transaction(async (tx) => {
      await this.db.exec('select 1 from public.orders where id = $1 for update', [order.id], tx);
      await this.markRestocked(tx, order.id, actorId);
    });
    return { restocked: true };
  }

  /** Sets orders.restocked_at and records the 'restocked' event, once. */
  private async markRestocked(tx: Queryable, orderId: number, actorId: string | null) {
    const marked = await this.db.one(
      'update public.orders set restocked_at = now() where id = $1 and restocked_at is null returning id',
      [orderId],
      tx,
    );
    if (marked) {
      const items = await this.db.many<{ square_variation_id: string; quantity: number }>(
        `select it.square_variation_id, ${UNITS_OF('$1')} as quantity from public.order_items it where it.order_id = $1 group by 1 order by 1`,
        [orderId],
        tx,
      );
      await this.event(tx, orderId, actorId, 'restocked', { items });
    }
  }

  private async isRestocked(orderId: number) {
    return !!(await this.db.one(
      'select 1 from public.orders where id = $1 and restocked_at is not null',
      [orderId],
    ));
  }

  /**
   * The answer's `unitsWent`, when some of the order's units went to waiting orders; nothing for an ordinary restock or none. Read
   * from the order's history, so a repeated request answers the same as the one that moved them. Square's units count once its half
   * is done.
   */
  private async unitsWent(order: Order, restocked: boolean): Promise<{ unitsWent?: UnitsWent }> {
    const toOrders = await this.db.many<UnitsWent['toOrders'][number]>(MOVED_FROM, [order.id]);
    if (!toOrders.length) return {};
    const own = await this.db.many<{ qty: number }>(SHOP_UNITS_BACK, [order.id]);
    const square = restocked ? (await this.linesForSquare(order)).lines : [];
    const onSale =
      own.reduce((sum, line) => sum + line.qty, 0) +
      square.reduce((sum, line) => sum + line.quantity, 0);
    return { unitsWent: { toOrders, onSale } };
  }

  /**
   * What goes back into Square's count: the lines it took at payment (squareLines) and those of products moved there since. `gone`
   * names the products that are neither in our count nor known to be in Square. Once orders.shop_restocked_at is set.
   */
  private async linesForSquare(order: Order, tx?: Queryable) {
    const units = await this.db.many<{
      name: string;
      moved_to: MovedProductRow['square_variation_id'] | null;
      quantity: number;
    }>(GONE_UNITS, [order.id], tx);
    const lines = await this.squareLines(order, tx);
    for (const { moved_to, quantity } of units)
      if (moved_to) lines.push({ square_variation_id: moved_to, quantity });
    return { lines, gone: units.filter((u) => !u.moved_to).map((u) => u.name) };
  }

  /**
   * The lines whose units Square's own count took when the order was paid: only for an order paid through Square, and only the
   * lines its Square order carried with their catalog id (PaymentsService.createSquareOrder), not hand-entered or sample products.
   */
  private async squareLines(order: Order, tx?: Queryable): Promise<SquareLine[]> {
    if (order.provider !== 'square' || !order.square_order_id) return [];
    const lines = await this.db.many<SquareLine & { square_item_id: string }>(
      `select square_item_id, square_variation_id, sum(quantity)::int as quantity
         from public.order_items where order_id = $1 group by 1, 2 order by 2`,
      [order.id],
      tx,
    );
    return lines.filter(
      (l) => !isManualId(l.square_item_id) && !l.square_item_id.startsWith(SAMPLE_PREFIX),
    );
  }

  /**
   * The Square half: adds each line's units back to Square's count the way the shop already does when a sale elsewhere is
   * cancelled (SquareCatalogClient.adjustStock, as for a cancelled eBay sale: NONE to IN_STOCK). One key per order and variation
   * and a fixed time (when our own half was done) name the change, so a retry, even days later, counts once (adjustStock sees to the
   * time Square accepts). Returns why it failed, or nothing.
   */
  private async restockSquare(
    order: Order,
    lines: SquareLine[],
    occurredAt: string,
  ): Promise<string | undefined> {
    try {
      for (const line of lines)
        await this.squareCatalog.adjustStock(
          line.square_variation_id,
          line.quantity,
          `spin-hobby-restock-${order.id}-${line.square_variation_id}`,
          occurredAt,
        );
      inventoryEvents.changed(lines.map((l) => l.square_variation_id));
      return undefined;
    } catch (error) {
      this.logger.warn(`Restocking order #${order.id} in Square failed: ${errorText(error)}`);
      return errorText(error);
    }
  }

  private async refundedCents(orderId: number, tx: Queryable): Promise<number> {
    const row = await this.db.one<{ cents: number }>(
      "select coalesce(sum(amount_cents), 0)::int as cents from public.order_refunds where order_id = $1 and status = 'completed'",
      [orderId],
      tx,
    );
    return Number(row?.cents ?? 0);
  }

  private event(
    tx: Queryable | undefined,
    orderId: number,
    actorId: string | null,
    type: string,
    data: Record<string, unknown>,
  ) {
    return this.db.exec(
      'insert into public.order_events (order_id, actor_id, event_type, data) values ($1, $2, $3, $4)',
      [orderId, actorId, type, JSON.stringify(data)],
      tx,
    );
  }

  /**
   * The existing refund email; a mail problem never undoes the refund. Cancel order's says "cancelled and refunded" (as its dialog
   * promises), a refund that completes the order's says "refunded in full", and a part "we've refunded $X"; each with the amount.
   */
  private async emailBuyer(
    order: Order,
    refund: RefundRow,
    refundedCents: number,
  ): Promise<boolean> {
    if (!order.billing_email || !this.email.configured) return false;
    const kind: RefundEmailKind = refund.cancel
      ? 'cancelled'
      : refundedCents >= Number(order.total_cents)
        ? 'full'
        : 'part';
    const cents = kind === 'part' ? refund.amount_cents : refundedCents;
    const subject = {
      cancelled: `Your Spin Hobby order #${order.id} has been cancelled and refunded (${moneyText(cents)})`,
      full: `Your Spin Hobby order #${order.id} has been refunded (${moneyText(cents)})`,
      part: `A refund of ${moneyText(cents)} on your Spin Hobby order #${order.id}`,
    }[kind];
    return this.email
      .send(order.billing_email, subject, this.email.refundedHtml(order.id, cents, kind), 'order')
      .catch((e) => {
        this.logger.warn(`Refund email for #${order.id} failed: ${e}`);
        return false;
      });
  }
}
