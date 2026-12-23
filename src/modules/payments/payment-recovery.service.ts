import { Injectable, Logger, OnModuleDestroy, OnModuleInit } from '@nestjs/common';
import { errorText } from '../../common/errors.js';
import type { ExternalJson } from '../../common/external-json.js';
import { Db } from '../../database/db.service.js';
import type { OrderRow } from '../../database/rows.js';
import { PayPalClient } from '../../integrations/paypal/paypal.client.js';
import { SquareHttpClient } from '../../integrations/square/square-http.client.js';
import { squareLocationId } from '../../config/square.config.js';
import {
  paymentRecoveryAfterMinutes,
  paymentRecoveryIntervalMinutes,
} from '../../config/payments.config.js';
import { OrdersService, type ChargeAtProvider } from '../orders/orders.service.js';
import { SquareOrderCloser } from './square-order-closer.service.js';
import { testPaymentsActive } from './test-payments.js';
import { UNSETTLED_CHARGE } from './stuck-payments.service.js';

type Order = Pick<
  OrderRow,
  | 'id'
  | 'provider'
  | 'status'
  | 'total_cents'
  | 'square_order_id'
  | 'provider_metadata'
  | 'created_at'
>;
const COLUMNS =
  'o.id, o.provider, o.status, o.total_cents, o.square_order_id, o.provider_metadata, o.created_at';

/**
 * Orders whose charge started more than $1 minutes ago with no answer recorded: those never asked about first, then the longest
 * since they were last asked, so orders that keep giving an answer for a person (payment_asked_at) never crowd out newer ones.
 */
const DUE = `select ${COLUMNS} from public.orders o
  where ${UNSETTLED_CHARGE}
    and (o.provider_metadata ->> 'capture_started_at')::timestamptz < now() - make_interval(mins => $1::int)
  order by (o.provider_metadata ->> 'payment_asked_at')::timestamptz nulls first, o.id
  limit 50`;
const BY_SQUARE_ORDER = `select ${COLUMNS} from public.orders o
  where o.provider = 'square' and o.square_order_id = $1 and ${UNSETTLED_CHARGE}`;
const BY_PAYPAL_ORDER = `select ${COLUMNS} from public.orders o
  where o.provider = 'paypal' and o.provider_metadata ->> 'paypal_order_id' = $1 and ${UNSETTLED_CHARGE}`;
/** Settled by the check: an order the hold already cancelled and the provider took nothing for is not asked about again. */
const MARK_CHECKED = `update public.orders
    set provider_metadata = provider_metadata || jsonb_build_object('payment_checked_at', now())
  where id = $1 and provider_payment_id is null`;
/**
 * When the provider was last asked about the order, whatever it said (orders the check keeps asking about take turns), and, when it
 * gave no definite answer, why ($2) and whether it said the payment is still in progress ($3: staff cancel waits for it then,
 * OrdersService.cancelUnpaid). $3 null (the provider could not be asked) keeps what its last real answer said: one failed lookup must
 * never let staff cancel a payment the provider still has in progress.
 */
const MARK_ASKED = `update public.orders
    set provider_metadata = provider_metadata
      || jsonb_build_object('payment_asked_at', now(), 'payment_unknown_reason', $2::text,
           'payment_in_progress', coalesce($3::boolean, (provider_metadata ->> 'payment_in_progress')::boolean, false))
  where id = $1`;

/** What the provider says became of an order's charge. */
type Verdict =
  | {
      kind: 'paid';
      paymentId: string;
      receiptUrl: string | null;
      /** When Square took the money. Not given for PayPal, whose payments never reach Square's stock count. */
      takenAt: string | null;
      data: Record<string, unknown>;
    }
  /** The provider holds no payment for it (or only failed ones): no money moved. */
  | { kind: 'none' }
  /**
   * Still in progress (`inProgress`: the provider may still complete it), or an answer that needs a person (an amount that does not
   * match): asked again next time.
   */
  | { kind: 'unknown'; reason: string; inProgress?: boolean };

export type RecoveryOutcome = 'recovered' | 'released' | 'unknown';
export interface RecoverySummary {
  checked: number;
  recovered: number;
  released: number;
  unknown: number;
}
type Via = 'payment_check' | 'square_webhook' | 'paypal_webhook';

/** Square's ListPayments pages followed for one order (100 payments each) before giving up for this pass. */
const MAX_PAGES = 20;

/** When the order's charge was asked for (NaN if never). */
const startedAt = (order: Order) => {
  const at = order.provider_metadata?.capture_started_at;
  return typeof at === 'string' ? Date.parse(at) : NaN;
};
const cents = (value: unknown) => Math.round(Number(value) * 100);
/** When Square captured the payment (its stock count includes the sale from then on), or null when it does not say. */
const takenAt = (payment: ExternalJson): string | null => {
  const at = payment.card_details?.card_payment_timeline?.captured_at ?? payment.created_at;
  return typeof at === 'string' && !Number.isNaN(Date.parse(at)) ? at : null;
};

/**
 * Finishes charges whose answer was lost (a timeout, a restart, the browser closing between the provider taking the money and the shop
 * recording it). Every PAYMENT_RECOVERY_INTERVAL_MINUTES it asks the provider about each order whose charge started more than
 * PAYMENT_RECOVERY_AFTER_MINUTES ago with no answer: Square by the Square order the charge was made for, PayPal by its checkout order.
 * A completed payment is recorded through OrdersService.markPaid, the same path as a live answer (stock, receipt, the shop's alert),
 * which only ever records it once; a provider holding no payment lets the order go, as a declined card does. Anything else is left
 * as it is and asked again. A provider's payment webhook is a second way to learn of a completed payment. Safe to run twice, in two
 * processes at once and across a restart: every write is conditional on the order's current state.
 */
@Injectable()
export class PaymentRecoveryService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(PaymentRecoveryService.name);
  private timer?: NodeJS.Timeout;
  private running: Promise<RecoverySummary> | null = null;

  constructor(
    private readonly db: Db,
    private readonly orders: OrdersService,
    private readonly square: SquareHttpClient,
    private readonly paypal: PayPalClient,
    private readonly squareOrders: SquareOrderCloser,
  ) {}

  onModuleInit() {
    const minutes = paymentRecoveryIntervalMinutes();
    if (!minutes) return;
    this.timer = setInterval(() => {
      this.run()
        .then((s) => {
          if (s.recovered || s.released)
            this.logger.log(
              `Payment check: ${s.recovered} payment(s) recovered, ${s.released} order(s) released.`,
            );
        })
        .catch((e) => this.logger.error(`Payment check failed: ${errorText(e)}`));
    }, minutes * 60_000);
    this.timer.unref();
  }

  onModuleDestroy() {
    clearInterval(this.timer);
  }

  /** One pass over the orders due a check. A pass already running in this process is joined rather than started twice. */
  run(): Promise<RecoverySummary> {
    this.running ??= this.pass().finally(() => {
      this.running = null;
    });
    return this.running;
  }

  private async pass(): Promise<RecoverySummary> {
    const due = await this.db.many<Order>(DUE, [paymentRecoveryAfterMinutes()]);
    const summary: RecoverySummary = { checked: 0, recovered: 0, released: 0, unknown: 0 };
    for (const order of due) {
      // a local copy with no payment keys has no provider to ask; noted as asked, so it takes its turn behind the others
      if (testPaymentsActive(order.provider)) {
        await this.db.exec(MARK_ASKED, [order.id, 'a test payment: no provider to ask', null]);
        continue;
      }
      summary.checked++;
      let unknown: { reason: string; inProgress: boolean | null } | null = null;
      try {
        const outcome = await this.check(order);
        summary[outcome.kind]++;
        if (outcome.kind === 'unknown') unknown = outcome;
      } catch (e) {
        summary.unknown++;
        unknown = { reason: 'the payment provider could not be asked', inProgress: null };
        this.logger.warn(`Payment check for order #${order.id} failed: ${errorText(e)}`);
      }
      await this.db.exec(MARK_ASKED, [
        order.id,
        unknown?.reason ?? null,
        // a real answer (paid, nothing there, or no definite answer) says whether it is in progress; a failed lookup keeps the last one
        unknown ? unknown.inProgress : false,
      ]);
    }
    return summary;
  }

  /**
   * What the provider holds for an order's charge right now (PaymentsService asks this before a retry whose stock no longer fits). It
   * never moves money; a provider that cannot be asked throws, which the caller treats as no certain answer.
   */
  async chargeAtProvider(order: Order): Promise<ChargeAtProvider> {
    return (await this.ask(order)).kind;
  }

  private ask(order: Order): Promise<Verdict> {
    return order.provider === 'square' ? this.askSquare(order) : this.askPayPal(order);
  }

  private async check(
    order: Order,
  ): Promise<
    { kind: 'recovered' | 'released' } | { kind: 'unknown'; reason: string; inProgress: boolean }
  > {
    const verdict = await this.ask(order);
    if (verdict.kind === 'paid') {
      await this.settle(order.id, verdict, 'payment_check');
      return { kind: 'recovered' };
    }
    if (verdict.kind === 'unknown') {
      this.logger.warn(`Order #${order.id}: payment still unknown (${verdict.reason}).`);
      return { kind: 'unknown', reason: verdict.reason, inProgress: !!verdict.inProgress };
    }
    // nothing was taken: a pending order is let go as a declined card is (stock and code use freed); one the hold already cancelled is
    // only noted as checked. Both writes leave an order that a late answer has just paid untouched, and the release only lets go the
    // charge that was asked about: if another attempt for the order started meanwhile (a retry), the order waits for the next pass.
    if (order.status === 'pending') {
      const released = await this.orders.releaseFailedCapture(
        order.id,
        { reason: 'no_payment_at_provider', by: 'payment_check' },
        { ifCaptureStartedAt: String(order.provider_metadata?.capture_started_at) },
      );
      if (!released)
        return { kind: 'unknown', reason: 'another attempt to charge it began', inProgress: false };
    }
    await this.db.exec(MARK_CHECKED, [order.id]);
    // Square holds only failed payments (or none) for it, and the shop has cancelled it: its Square order is closed too (when switched on)
    if (order.provider === 'square') await this.squareOrders.closeDeclined(order.id);
    return { kind: 'released' };
  }

  /**
   * Square: the payments made for the order, matched by the Square order it was made for (each of our orders has its own,
   * spin-hobby-{id}). The time window is on Square's created_at: from before the order was created (every attempt to charge it comes
   * after, a retry included, which moves capture_started_at) to well after its latest attempt.
   */
  private async askSquare(order: Order): Promise<Verdict> {
    const squareOrderId = order.square_order_id;
    const started = startedAt(order);
    if (!squareOrderId || Number.isNaN(started))
      return { kind: 'unknown', reason: 'no Square order to look up' };
    const location = squareLocationId();
    if (!location) return { kind: 'unknown', reason: 'Square is not configured' };
    const created = new Date(order.created_at).getTime();
    const from = Number.isNaN(created) ? started : Math.min(created, started);
    const query = new URLSearchParams({
      location_id: location,
      begin_time: new Date(from - 5 * 60_000).toISOString(),
      end_time: new Date(started + 30 * 60_000).toISOString(),
      sort_order: 'ASC',
      limit: '100',
    });
    const mine: ExternalJson[] = [];
    let cursor: string | undefined;
    for (let page = 0; ; page++) {
      if (page === MAX_PAGES)
        return { kind: 'unknown', reason: 'too many Square payments to list' };
      if (cursor) query.set('cursor', cursor);
      const body = await this.square.get(`/v2/payments?${query}`);
      for (const p of (body.payments ?? []) as ExternalJson[])
        if (p.order_id === squareOrderId) mine.push(p);
      cursor = body.cursor;
      if (!cursor) break;
    }
    const done = mine.find((p) => p.status === 'COMPLETED');
    if (done) return this.squareVerdict(order, done);
    // only payments that failed or were cancelled (or none at all) mean no money moved
    const other = mine.find((p) => p.status !== 'FAILED' && p.status !== 'CANCELED');
    if (other)
      return other.status === 'APPROVED' || other.status === 'PENDING'
        ? { kind: 'unknown', reason: 'the Square payment is still in progress', inProgress: true }
        : { kind: 'unknown', reason: `a Square payment with status ${other.status}` };
    return { kind: 'none' };
  }

  private squareVerdict(order: Order, payment: ExternalJson): Verdict {
    const amount = payment.amount_money;
    if (Number(amount?.amount) !== Number(order.total_cents) || amount?.currency !== 'CAD')
      return {
        kind: 'unknown',
        reason: `Square took ${amount?.amount} ${amount?.currency} for a ${order.total_cents} CAD order`,
      };
    return {
      kind: 'paid',
      paymentId: String(payment.id),
      receiptUrl: payment.receipt_url ?? null,
      takenAt: takenAt(payment),
      data: { square_order_id: order.square_order_id, payment_id: payment.id },
    };
  }

  /** PayPal: the checkout order the buyer approved, and its captures (the same lookup a capture's own answer would carry). */
  private async askPayPal(order: Order): Promise<Verdict> {
    const paypalOrderId = order.provider_metadata?.paypal_order_id;
    if (typeof paypalOrderId !== 'string' || !paypalOrderId)
      return { kind: 'unknown', reason: 'no PayPal order to look up' };
    const found = await this.paypal.getOrder(paypalOrderId);
    const captures = ((found.purchase_units ?? []) as ExternalJson[]).flatMap(
      (u) => (u.payments?.captures ?? []) as ExternalJson[],
    );
    const done = captures.find((c) => c.status === 'COMPLETED');
    if (done) return this.paypalVerdict(order, paypalOrderId, done);
    if (captures.some((c) => c.status === 'PENDING'))
      return { kind: 'unknown', reason: 'the PayPal capture is pending', inProgress: true };
    // only declined or failed captures: the buyer's approval never turned into money. Anything else (a capture taken and then refunded
    // in full or in part in PayPal) is for a person to look at, never a reason to put the item back on sale.
    if (captures.length) {
      const other = captures.find((c) => c.status !== 'DECLINED' && c.status !== 'FAILED');
      return other
        ? { kind: 'unknown', reason: `a PayPal capture with status ${other.status}` }
        : { kind: 'none' };
    }
    // no capture at all, and an order PayPal never completed
    if (['CREATED', 'SAVED', 'APPROVED', 'VOIDED', 'PAYER_ACTION_REQUIRED'].includes(found.status))
      return { kind: 'none' };
    return { kind: 'unknown', reason: `PayPal order status ${found.status}` };
  }

  private paypalVerdict(order: Order, paypalOrderId: string, capture: ExternalJson): Verdict {
    const amount = capture.amount;
    if (cents(amount?.value) !== Number(order.total_cents) || amount?.currency_code !== 'CAD')
      return {
        kind: 'unknown',
        reason: `PayPal captured ${amount?.value} ${amount?.currency_code} for a ${order.total_cents} CAD order`,
      };
    return {
      kind: 'paid',
      paymentId: String(capture.id),
      receiptUrl: null,
      takenAt: null,
      data: { paypal_order_id: paypalOrderId, capture_id: capture.id },
    };
  }

  /**
   * Records a payment the charge's own answer did not (yet) record, through the normal paid path. markPaid moves the order only the
   * first time (whoever gets there first: this, a webhook, or the charge's own answer), so the receipt and the shop's alert go out once;
   * only that first time is it noted in the order's history (payment_recovered, with how the shop learned of it).
   */
  private async settle(
    orderId: number,
    verdict: Extract<Verdict, { kind: 'paid' }>,
    via: Via,
  ): Promise<boolean> {
    const { first } = await this.orders.markPaid(
      orderId,
      verdict.paymentId,
      verdict.receiptUrl,
      { ...verdict.data, recovered_by: via },
      verdict.takenAt,
    );
    if (first) {
      await this.db.exec(
        "insert into public.order_events (order_id, event_type, data) values ($1, 'payment_recovered', $2)",
        [orderId, JSON.stringify({ via, payment_id: verdict.paymentId })],
      );
      this.logger.warn(
        `Order #${orderId}: recorded a payment whose answer was lost (${via}, ${verdict.paymentId}).`,
      );
    }
    return first;
  }

  /**
   * Square's payment.created / payment.updated webhook. A completed payment for an order with no answer recorded is recorded at once,
   * even while the charge's own request may still be running (a restart or a closed browser seconds after Square took the money):
   * markPaid makes the two harmless to each other. Returns whether it recorded a payment.
   */
  async fromSquareWebhook(payment: ExternalJson): Promise<boolean> {
    if (payment?.status !== 'COMPLETED' || typeof payment.order_id !== 'string') return false;
    const order = await this.db.one<Order>(BY_SQUARE_ORDER, [payment.order_id]);
    if (!order) return false;
    const verdict = this.squareVerdict(order, payment);
    if (verdict.kind !== 'paid') {
      this.logger.warn(
        `Order #${order.id}: Square webhook not recorded (${'reason' in verdict ? verdict.reason : ''}).`,
      );
      return false;
    }
    return this.settle(order.id, verdict, 'square_webhook');
  }

  /** PayPal's PAYMENT.CAPTURE.COMPLETED webhook (its resource is the capture). Returns whether it recorded a payment. */
  async fromPayPalWebhook(capture: ExternalJson): Promise<boolean> {
    const paypalOrderId = capture?.supplementary_data?.related_ids?.order_id;
    if (capture?.status !== 'COMPLETED' || typeof paypalOrderId !== 'string') return false;
    const order = await this.db.one<Order>(BY_PAYPAL_ORDER, [paypalOrderId]);
    if (!order) return false;
    const verdict = this.paypalVerdict(order, paypalOrderId, capture);
    if (verdict.kind !== 'paid') {
      this.logger.warn(
        `Order #${order.id}: PayPal webhook not recorded (${'reason' in verdict ? verdict.reason : ''}).`,
      );
      return false;
    }
    return this.settle(order.id, verdict, 'paypal_webhook');
  }
}
