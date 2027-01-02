import { Injectable, Logger, OnModuleDestroy } from '@nestjs/common';
import { errorText } from '../../common/errors.js';
import { moneyText } from '../../common/money.js';
import { Db } from '../../database/db.service.js';
import type { OrderItemRow, OrderRow } from '../../database/rows.js';
import { EmailService } from '../../integrations/email/email.service.js';
import { orderAlertEmails, orderAlertsOff, paymentAlertEmails } from '../../config/email.config.js';
import { isStaging } from '../../config/app.config.js';
import { squareLocationId } from '../../config/square.config.js';
import { paymentRecoveryIntervalMinutes } from '../../config/payments.config.js';
import { CHARGE_UNSURE } from './unsure-charge.js';
import { HELD_FOR_CANCELLED } from './held-payment.js';
import { OUTSIDE_SQUARE, UNSHIPPED } from './outside-square.js';
import { ALSO_PAID_IDS, AWAITING_DECISION } from './paid-after-cancel.js';
import { UNSURE_ELSEWHERE } from './short-stock.js';

/**
 * How long a payment (or a Square webhook) waits for the shop's alert before answering. It normally takes a database query and one
 * Resend call; if Resend is slow, the answer goes anyway and the alert finishes in the background.
 */
export const ALERT_WAIT_MS = 2000;

/**
 * Paid web orders that hold a unit of one Square variation and are not shipped yet (newest first), each with whether it already has a
 * `check_stock` event naming that variation, and whether Square's count leaves it out (`off_square`: paid without a Square order, so
 * through PayPal or a test payment; only a Square payment carries the order's lines into Square's stock). Used when Square reports a
 * count for it (OrderAlertsService.flagOversold).
 */
const UNSHIPPED_ORDERS_FOR = `select o.id, min(oi.name) as name, sum(oi.quantity)::int as quantity, (o.square_order_id is null) as off_square,
       exists (select 1 from public.order_events e
                where e.order_id = o.id and e.event_type = 'check_stock'
                  and e.data->'items' @> jsonb_build_array(jsonb_build_object('variation_id', $1::text))) as flagged
  from public.orders o
  join public.order_items oi on oi.order_id = o.id
  left join public.catalog_products p on p.square_item_id = oi.square_item_id
 where oi.square_variation_id = $1 and not oi.is_preorder and coalesce(p.source, 'square') = 'square'
   and ${UNSHIPPED}
 group by o.id, o.paid_at, o.square_order_id
 order by o.paid_at desc, o.id desc`;

/**
 * Of the given variations, those that an unshipped paid web order paid without a Square order holds (the same orders as
 * UNSHIPPED_ORDERS_FOR's `off_square`): only for those can a count of 0 or more still be short.
 */
const OFF_SQUARE_VARIATIONS = `select distinct oi.square_variation_id
  from public.orders o
  join public.order_items oi on oi.order_id = o.id
 where oi.square_variation_id = any($1::text[]) and ${OUTSIDE_SQUARE}`;

/**
 * The money alerts (a `charge_unanswered_alert`, `paid_after_cancel`, `payment_held_alert` or `refund_failed` event, written
 * `delivered: false`) whose email has not reached every address yet, of the last month (Resend's monthly limit can hold one that long),
 * while they still need a person: a charge still unsure, a late payment not yet refunded or shipped, money still held for a cancelled
 * order, a refund that did not go through and that nobody has made again since (the email asks for exactly that). Events from before
 * delivery was recorded (no `delivered` key) count as delivered. One that was tried and failed waits longer each time (10 minutes after
 * the first try, then 20, 40... at most 4 hours), so a mail service that stays down neither floods it nor the log.
 */
const UNDELIVERED_ALERTS = `select e.id
  from public.order_events e
  join public.orders o on o.id = e.order_id
 where e.event_type in ('charge_unanswered_alert', 'paid_after_cancel', 'payment_held_alert', 'refund_failed')
   and e.data ->> 'delivered' = 'false'
   and e.created_at > now() - interval '31 days'
   and (e.data ->> 'tried_at' is null
        or (e.data ->> 'tried_at')::timestamptz
           < now() - make_interval(mins => least(5 * power(2, coalesce((e.data ->> 'tries')::int, 0)), 240)::int))
   and case e.event_type when 'charge_unanswered_alert' then ${CHARGE_UNSURE}
                         when 'payment_held_alert' then ${HELD_FOR_CANCELLED}
                         when 'refund_failed' then not exists (
                           select 1 from public.order_refunds later
                            where later.order_id = e.order_id and later.seq > (e.data ->> 'refund')::int and later.status <> 'failed')
                         else o.status::text = any($1::text[]) end
 order by e.id
 limit 50`;
/**
 * Takes one alert for this process to send (another pass or process that took it in the last five minutes keeps it), and returns it.
 */
const CLAIM_ALERT = `update public.order_events
    set data = data || jsonb_build_object('sending_at', now())
  where id = $1 and data ->> 'delivered' = 'false'
    and (data ->> 'sending_at' is null or (data ->> 'sending_at')::timestamptz < now() - interval '5 minutes')
  returning id, order_id, event_type, data`;
/**
 * One address the alert reached, recorded at once, so nobody ever gets the same alert twice; the first one also records when the
 * alert first reached anyone (`first_sent_at`, from which RECORD_UNANSWERED_ALERTS counts the reminder's day).
 */
const MARK_SENT = `update public.order_events
    set data = jsonb_set(data, '{sent_to}', coalesce(data -> 'sent_to', '[]'::jsonb) || to_jsonb($2::text))
      || case when data ->> 'first_sent_at' is null then jsonb_build_object('first_sent_at', now()) else '{}'::jsonb end
  where id = $1`;
/** The late payment's stock was looked at (checkStock), so a second try of its email does not flag it again. */
const MARK_STOCK_CHECKED = `update public.order_events
    set data = data || jsonb_build_object('stock_checked', true) where id = $1`;
/** The alert's pass is over: whether it reached every address, whether its failure was logged (once), and when it was tried. */
const SETTLE_ALERT = `update public.order_events
    set data = (data - 'sending_at') || jsonb_build_object('delivered', $2::boolean, 'warned', $3::boolean)
      || case when $2::boolean then '{}'::jsonb
              else jsonb_build_object('tried_at', now(), 'tries', coalesce((data ->> 'tries')::int, 0) + 1) end
  where id = $1`;
/** The order's "paid after it was cancelled" alert, still to be delivered. */
const LATE_ALERT_OF = `select id from public.order_events
  where order_id = $1 and event_type = 'paid_after_cancel' and data ->> 'delivered' = 'false'
  order by id desc limit 1`;

interface AlertEvent {
  id: number;
  order_id: number;
  event_type:
    'charge_unanswered_alert' | 'paid_after_cancel' | 'payment_held_alert' | 'refund_failed';
  data: {
    stage?: 'stuck' | 'reminder';
    sent_to?: string[];
    warned?: boolean;
    cancelled_by?: 'staff' | 'hold' | 'other';
    charge_unanswered?: boolean;
    stock_checked?: boolean;
    /** Hand-entered items that moved to Square before the late payment came (OrdersService.inSquareNow). */
    in_square_now?: { name: string; quantity: number }[];
    amount_cents?: number;
  };
}

/** What the log calls each alert. */
const ALERT_NAMES: Record<AlertEvent['event_type'], string> = {
  charge_unanswered_alert: 'Payment-unanswered',
  paid_after_cancel: 'Paid-after-cancel',
  payment_held_alert: 'Payment-to-settle',
  refund_failed: 'Refund-failed',
};

/** The alerts whose orders GET /health counts as well (StuckPaymentsService). */
const ON_HEALTH = new Set<AlertEvent['event_type']>([
  'charge_unanswered_alert',
  'payment_held_alert',
]);

/** Logged once per process: alerts are on but nobody is named to get them. */
let warnedNoRecipients = false;

/**
 * For each Square-stocked line of an order: how many it bought, what the stock snapshot says is left, and how many units paid web orders
 * (this one included) have taken that the snapshot does not show. The same rule as QuoteService.held: a paid order counts until Square's
 * count catches up with it (paid after synced_at). Except that Square's count never catches up with an order paid without a Square order
 * (PayPal, a test payment), so one of those counts until it is shipped (OUTSIDE_SQUARE; QuoteService.held does so only with
 * HOLD_PAYPAL_UNITS on). Hand-entered products are left out: the website is their only seller, and markPaid takes their sale off the
 * snapshot itself.
 *
 * Two things beside those: `square_count`, the last count Square's webhook gave for the shop's location ($3) since the order was paid (the snapshot is floored at 0,
 * so only this still shows that more were sold than there were), and, for a payment that arrived after a cancel ($2), `unsure`, the
 * units other unsure orders hold: the unit was free in between, and their money may still arrive for it.
 */
const STOCK_AFTER_PAYMENT = `select it.square_variation_id, min(it.name) as name, sum(it.quantity)::int as quantity, s.quantity as in_stock,
       (select coalesce(sum(oi.quantity), 0)::int
          from public.order_items oi
          join public.orders o on o.id = oi.order_id
         where oi.square_variation_id = it.square_variation_id and not oi.is_preorder
           and o.paid_at is not null and o.status not in ('pending', 'cancelled', 'refunded')
           and (s.synced_at is null or o.paid_at > s.synced_at
                or ${OUTSIDE_SQUARE})) as sold_since,
       (select (c.count ->> 'quantity')::numeric::int
          from public.webhook_events w
          cross join lateral jsonb_path_query(w.payload, '$.data.object.inventory_counts[*]') as c(count)
         where w.provider = 'square' and w.event_type = 'inventory.count.updated' and w.received_at >= mine.paid_at
           and c.count ->> 'catalog_object_id' = it.square_variation_id
           and coalesce(c.count ->> 'state', 'IN_STOCK') = 'IN_STOCK'
           and ($3::text is null or c.count ->> 'location_id' is null or c.count ->> 'location_id' = $3)
         order by coalesce(c.count ->> 'calculated_at', w.payload ->> 'created_at') desc nulls last, w.received_at desc limit 1) as square_count,
       case when $2::boolean then ${UNSURE_ELSEWHERE('$1', 'it.square_variation_id')} else 0 end as unsure
  from public.order_items it
  join public.orders mine on mine.id = it.order_id
  join public.inventory_snapshots s on s.square_variation_id = it.square_variation_id and s.quantity is not null
  left join public.catalog_products p on p.square_item_id = it.square_item_id
 where it.order_id = $1 and not it.is_preorder and coalesce(p.source, 'square') = 'square'
 group by it.square_variation_id, s.quantity, s.synced_at, mine.paid_at
 order by 1`;

/** A line of a just-paid order whose unit the stock snapshot says may already be gone. */
export interface StockIssue {
  variationId: string;
  name: string;
  quantity: number;
  inStock: number;
  /** Units of paid web orders the count may not show yet (never for a hand-entered unit, whose count is the shop's own). */
  soldOnlineSince?: number;
  /** Square's own count, when it is what showed the problem (from its webhook). */
  squareCount?: number;
  /** Units paid on the website outside Square (PayPal, a test payment) that Square's count leaves out, when there are any. */
  soldOutsideSquare?: number;
}

/**
 * What happens for the shop after a web order is first paid (OrdersService.markPaid), once the payment is safely recorded:
 *  1. the stock check: the same units are sold in person through Square, so each line is compared with what the stock snapshot says
 *     now. When the paid web orders outnumber what is left (a unit sold at the booth while this buyer paid, or a late payment for an
 *     order whose hold had run out), a `check_stock` order event names the items, so a person can sort it out with the buyer that day;
 *  2. the "New order #N" email to the owner and staff (ORDER_ALERT_EMAILS), with the stock warning at the top when there is one.
 * And later, when Square's own count for a unit falls below zero (its webhook arrived after the buyer paid: a booth sale that Square
 * had not reported yet), the newest unshipped paid order for it gets the same `check_stock` event and a "Check stock: order #N" email.
 * Best effort throughout: nothing here throws, so the payment and the order never depend on it, and the caller waits at most
 * ALERT_WAIT_MS for it.
 */
@Injectable()
export class OrderAlertsService implements OnModuleDestroy {
  private readonly logger = new Logger(OrderAlertsService.name);
  private readonly inFlight = new Set<Promise<void>>();
  /** Square webhooks for the same unit are looked at one after another, so one oversold unit flags one order. */
  private oversoldQueue: Promise<void> = Promise.resolve();

  constructor(
    private readonly db: Db,
    private readonly email: EmailService,
  ) {}

  /** OrdersService.markPaid's hook, the first time an order is paid: afterPaid, waited for at most ALERT_WAIT_MS. */
  notifyPaid(orderId: number, short: StockIssue[] = []): Promise<void> {
    return this.bounded(this.afterPaid(orderId, short));
  }

  /**
   * OrdersService.flagUnanswered's hook: every money alert not yet delivered to all of the shop's addresses goes to those it has not
   * reached ("Payment unanswered" with the payment check's last reason, "Still unanswered", "Paid after it was cancelled", "Payment to
   * settle", "Refund did not go through"). Best effort, waited for at most ALERT_WAIT_MS.
   */
  notifyPending(): Promise<void> {
    return this.bounded(this.deliverAlerts());
  }

  /**
   * OrdersService.markPaid's hook for a payment that arrived after its order was cancelled, instead of notifyPaid: the stock check and
   * one "Paid after it was cancelled: order #N needs a decision" email to the owner and staff (with the stock warning when a unit is
   * gone), never the plain "New order" one. Waited for at most ALERT_WAIT_MS.
   */
  notifyPaidAfterCancel(orderId: number): Promise<void> {
    return this.bounded(this.afterPaidLate(orderId));
  }

  /** WebhooksService's hook for each count Square reports: flagOversold, waited for at most ALERT_WAIT_MS. */
  notifyOversold(variationId: string, squareCount: number): Promise<void> {
    const next = this.oversoldQueue.then(async () => {
      await this.flagOversold(variationId, squareCount);
    });
    this.oversoldQueue = next;
    return this.bounded(next);
  }

  /**
   * The counts of one Square webhook that can show a shortfall: every count below zero, and those of variations an unshipped PayPal (or
   * test-payment) order holds. One query for the whole webhook, so a bulk recount does not wait on one check per count. If the query
   * fails, every count is checked as before.
   */
  async countsToCheck(counts: { variationId: string; quantity: number }[]) {
    const candidates = counts.filter((c) => c.quantity >= 0).map((c) => c.variationId);
    let offSquare: Set<string>;
    try {
      offSquare = candidates.length
        ? new Set(
            (
              await this.db.many<{ square_variation_id: string }>(OFF_SQUARE_VARIATIONS, [
                candidates,
              ])
            ).map((r) => r.square_variation_id),
          )
        : new Set();
    } catch (e) {
      this.logger.warn(`Could not look up PayPal orders for Square's counts: ${errorText(e)}`);
      return counts;
    }
    return counts.filter((c) => c.quantity < 0 || offSquare.has(c.variationId));
  }

  /** Resolves once every alert started so far has finished (tests, and shutdown, so a deploy does not cut an email off). */
  async idle(): Promise<void> {
    while (this.inFlight.size) await Promise.allSettled([...this.inFlight]);
  }

  async onModuleDestroy() {
    let timer: NodeJS.Timeout | undefined;
    await Promise.race([
      this.idle(),
      new Promise((resolve) => (timer = setTimeout(resolve, 10_000))),
    ]);
    clearTimeout(timer);
  }

  private async bounded(work: Promise<void>): Promise<void> {
    this.inFlight.add(work);
    void work.finally(() => this.inFlight.delete(work));
    let timer: NodeJS.Timeout | undefined;
    await Promise.race([
      work,
      new Promise((resolve) => (timer = setTimeout(resolve, ALERT_WAIT_MS))),
    ]);
    clearTimeout(timer);
  }

  /** `short`: the hand-entered units recordPayment already found (and recorded) missing. */
  async afterPaid(orderId: number, short: StockIssue[] = []): Promise<void> {
    let issues = short;
    try {
      issues = [...short, ...(await this.checkStock(orderId))];
    } catch (e) {
      this.logger.warn(`Stock check for order #${orderId} failed: ${errorText(e)}`);
    }
    try {
      await this.emailShop(orderId, issues);
    } catch (e) {
      this.logger.warn(`New-order email for order #${orderId} failed: ${errorText(e)}`);
    }
  }

  /**
   * Compares the order's lines with the stock snapshot and records a `check_stock` event when a unit may be gone. `late`: the payment
   * arrived after its order was cancelled, so another unsure order may be waiting for the same unit.
   */
  async checkStock(orderId: number, late = false): Promise<StockIssue[]> {
    const rows = await this.db.many<{
      square_variation_id: string;
      name: string;
      quantity: number;
      in_stock: number;
      sold_since: number;
      square_count: number | null;
      unsure: number;
    }>(STOCK_AFTER_PAYMENT, [orderId, late, squareLocationId() || null]);
    const issues = rows
      .map((r) => ({
        variationId: r.square_variation_id,
        name: r.name,
        quantity: Number(r.quantity),
        inStock: Number(r.in_stock),
        soldOnlineSince: Number(r.sold_since),
        ...(Number(r.in_stock) === 0 && Number(r.square_count) < 0
          ? { squareCount: Number(r.square_count) }
          : {}),
        unsure: Number(r.unsure),
      }))
      .filter((i) => i.soldOnlineSince + i.unsure > (i.squareCount ?? i.inStock))
      .map(({ unsure: _, ...issue }) => issue);
    if (!issues.length) return [];
    this.logger.warn(
      `Order #${orderId} may have bought units that are already gone: ${issues.map((i) => i.variationId).join(', ')}.`,
    );
    await this.recordCheckStock(
      orderId,
      issues.map((i) => ({
        variation_id: i.variationId,
        name: i.name,
        quantity: i.quantity,
        in_stock: i.inStock,
        sold_online_since: i.soldOnlineSince,
        ...(i.squareCount === undefined ? {} : { square_count: i.squareCount }),
      })),
    );
    return issues;
  }

  /**
   * Square reported its count for a variation. Square's count takes off the web orders paid through Square (their payment carries the
   * order's lines) but never those paid another way (PayPal, a test payment), so what is really left is its count minus the unshipped
   * ones of those. Below zero, more units were sold than there were, so a paid web order may hold a unit that is gone (sold at the
   * booth before Square's webhook reached us, so the check right after payment could not see it). The newest paid, unshipped web orders
   * for it are the suspects, one unit per unit short; those not flagged for it yet get a `check_stock` event and a "Check stock:
   * order #N" email (so a later webhook about the same shortfall flags nobody new). Never throws.
   */
  async flagOversold(variationId: string, squareCount: number): Promise<number[]> {
    try {
      if (!Number.isFinite(squareCount)) return [];
      const orders = await this.db.many<{
        id: number;
        name: string;
        quantity: number;
        off_square: boolean;
        flagged: boolean;
      }>(UNSHIPPED_ORDERS_FOR, [variationId]);
      const outside = orders
        .filter((o) => o.off_square)
        .reduce((sum, o) => sum + Number(o.quantity), 0);
      if (!(squareCount - outside < 0)) return [];
      // The newest orders, one unit per unit short; those already flagged for this unit are not flagged twice.
      let short = outside - squareCount;
      const flag: typeof orders = [];
      for (const o of orders) {
        if (short <= 0) break;
        if (!o.flagged) flag.push(o);
        short -= Number(o.quantity);
      }
      if (!orders.length)
        this.logger.warn(
          `Square counts ${squareCount} of ${variationId}, and no unshipped web order holds it: an in-person oversell to check in Square.`,
        );
      for (const o of flag) {
        const issue: StockIssue = {
          variationId,
          name: o.name,
          quantity: Number(o.quantity),
          inStock: 0,
          soldOnlineSince: Number(o.quantity),
          squareCount,
          ...(outside ? { soldOutsideSquare: outside } : {}),
        };
        this.logger.warn(
          `Square counts ${squareCount} of ${variationId}: order #${o.id} may hold a unit that is gone.`,
        );
        await this.recordCheckStock(Number(o.id), [
          {
            variation_id: variationId,
            name: o.name,
            quantity: issue.quantity,
            square_count: squareCount,
            ...(outside ? { sold_outside_square: outside } : {}),
            source: 'square_webhook',
          },
        ]);
        try {
          await this.emailShop(Number(o.id), [issue], true);
        } catch (e) {
          this.logger.warn(`Check-stock email for order #${o.id} failed: ${errorText(e)}`);
        }
      }
      return flag.map((o) => Number(o.id));
    } catch (e) {
      this.logger.warn(`Oversell check for ${variationId} failed: ${errorText(e)}`);
      return [];
    }
  }

  private recordCheckStock(orderId: number, items: Record<string, unknown>[]) {
    return this.db.exec(
      "insert into public.order_events (order_id, event_type, data) values ($1, 'check_stock', $2)",
      [orderId, JSON.stringify({ items })],
    );
  }

  async afterPaidLate(orderId: number): Promise<void> {
    try {
      const alert = await this.db.one<{ id: number }>(LATE_ALERT_OF, [orderId]);
      if (alert) await this.deliver(Number(alert.id));
    } catch (e) {
      this.logger.warn(`Paid-after-cancel email for order #${orderId} failed: ${errorText(e)}`);
    }
  }

  /** Every money alert still to be delivered (UNDELIVERED_ALERTS), one after another. Never throws. */
  async deliverAlerts(): Promise<void> {
    let due: { id: number }[];
    try {
      due = await this.db.many<{ id: number }>(UNDELIVERED_ALERTS, [AWAITING_DECISION]);
    } catch (e) {
      this.logger.warn(`Looking for undelivered payment alerts failed: ${errorText(e)}`);
      return;
    }
    for (const { id } of due)
      await this.deliver(Number(id)).catch((e) =>
        this.logger.warn(`Payment alert ${id} failed: ${errorText(e)}`),
      );
  }

  /**
   * Sends one money alert to every address of paymentAlertEmails() it has not reached yet, recording each address it reaches. When it
   * reaches nobody (no address, email not set up, every send failed) it stays undelivered and is tried again on the next pass; that
   * is logged once per alert, not on every pass. An email Resend has no room for is not queued: it has reached nobody, and the next try
   * words it from the order as it is then. For a late payment the stock is checked first, by whichever pass took the alert, so its one
   * email always carries the warning.
   */
  private async deliver(eventId: number): Promise<void> {
    const alert = await this.db.one<AlertEvent>(CLAIM_ALERT, [eventId]);
    if (!alert) return; // delivered meanwhile, or another pass is sending it
    const orderId = Number(alert.order_id);
    if (alert.event_type === 'paid_after_cancel' && !alert.data.stock_checked)
      try {
        await this.checkStock(orderId, true);
        await this.db.exec(MARK_STOCK_CHECKED, [eventId]);
      } catch (e) {
        this.logger.warn(`Stock check for order #${orderId} failed: ${errorText(e)}`);
      }
    const what = ALERT_NAMES[alert.event_type];
    const warned = alert.data.warned === true;
    const recipients = paymentAlertEmails();
    const reached = new Set(alert.data.sent_to ?? []);
    const due = recipients.filter((to) => !reached.has(to));
    if (!recipients.length || (due.length && !this.email.configured)) {
      if (!warned)
        this.logger.warn(
          `Order #${orderId}: no one could be emailed (${what} alert): ${recipients.length ? 'email is not set up' : 'set OWNER_EMAILS and STAFF_EMAILS'}. It is tried again later${ON_HEALTH.has(alert.event_type) ? '; it shows on /health' : ''}.`,
        );
      await this.db.exec(SETTLE_ALERT, [eventId, false, true]);
      return;
    }
    const message = due.length ? await this.compose(alert) : null;
    if (due.length && !message) {
      await this.db.exec(SETTLE_ALERT, [eventId, true, warned]); // the order is gone
      return;
    }
    let failed = 0;
    for (const to of due) {
      const outcome = await this.email
        .deliver(to, message!.subject, message!.html, 'order', { queue: false })
        .catch(() => 'failed' as const);
      if (outcome === 'sent') {
        reached.add(to);
        await this.db.exec(MARK_SENT, [eventId, to]);
      } else failed++;
    }
    const delivered = recipients.every((to) => reached.has(to));
    if (failed && !warned)
      this.logger.warn(
        `${what} email for order #${orderId} did not reach ${failed} of ${recipients.length} address(es); it is tried again later.`,
      );
    if (delivered && warned)
      this.logger.log(`${what} email for order #${orderId} has now reached every address.`);
    await this.db.exec(SETTLE_ALERT, [eventId, delivered, warned || !delivered]);
  }

  /** The subject and body of a money alert, or null when its order is gone. */
  async compose(alert: Pick<AlertEvent, 'order_id' | 'event_type' | 'data'>) {
    const orderId = Number(alert.order_id);
    const [order, items] = await Promise.all([
      this.db.one<OrderRow>('select * from public.orders where id = $1', [orderId]),
      this.db.many<Pick<OrderItemRow, 'name' | 'quantity'>>(
        'select name, quantity from public.order_items where order_id = $1 order by id',
        [orderId],
      ),
    ]);
    if (!order) return null;
    const staging = isStaging() ? '[Staging] ' : '';
    const reason = order.provider_metadata?.payment_unknown_reason;
    if (alert.event_type === 'payment_held_alert')
      return {
        subject: `${staging}Payment to settle: order #${orderId} was cancelled`,
        html: this.email.heldPaymentHtml(order, items, typeof reason === 'string' ? reason : null),
      };
    if (alert.event_type === 'refund_failed')
      return {
        subject: `${staging}Refund did not go through: order #${orderId}`,
        html: this.email.refundFailedHtml(order, items, Number(alert.data.amount_cents)),
      };
    if (alert.event_type === 'charge_unanswered_alert') {
      const reminder = alert.data.stage === 'reminder';
      return {
        subject: `${staging}${reminder ? 'Still unanswered' : 'Payment unanswered'}: order #${orderId}, items held`,
        html: this.email.unansweredChargeHtml(order, items, {
          reminder,
          reason: typeof reason === 'string' ? reason : null,
          needsPerson: order.provider_metadata?.payment_needs_person === true,
          paymentCheckOn: paymentRecoveryIntervalMinutes() > 0,
        }),
      };
    }
    const [stock, also] = await Promise.all([
      this.db.many<{ items: Record<string, unknown>[] }>(
        "select data -> 'items' as items from public.order_events where order_id = $1 and event_type = 'check_stock' order by id",
        [orderId],
      ),
      this.db.one<{ ids: number[] }>(
        `select ${ALSO_PAID_IDS} as ids from public.orders o where o.id = $1`,
        [orderId],
      ),
    ]);
    const test = String(order.provider_payment_id ?? '').startsWith('test-') ? '[Test] ' : '';
    return {
      subject: `${test || staging}Paid after it was cancelled: order #${orderId} needs a decision`,
      html: this.email.paidAfterCancelHtml(order, items, {
        short: stock.flatMap((s) => s.items ?? []).map((i) => String(i.name ?? i.variation_id)),
        alsoPaid: (also?.ids ?? []).map(Number),
        cancelledBy: alert.data.cancelled_by ?? 'other',
        chargeUnanswered: alert.data.charge_unanswered === true,
        inSquare: alert.data.in_square_now ?? [],
      }),
    };
  }

  /**
   * One "New order #N" email to each alert address (kind 'order': it shares the order emails' quota and queue), or with `oversoldLater`
   * the later "Check stock: order #N" email. A test payment, or any order on the staging server, says so in the subject and the body.
   */
  private async emailShop(orderId: number, issues: StockIssue[], oversoldLater = false) {
    const recipients = orderAlertEmails();
    if (!recipients.length && !orderAlertsOff() && !warnedNoRecipients) {
      warnedNoRecipients = true;
      this.logger.warn(
        'New-order alerts go to nobody: set OWNER_EMAILS, STAFF_EMAILS or ORDER_ALERT_EMAILS (or ORDER_ALERT_EMAILS=off to mean it).',
      );
    }
    if (!recipients.length || !this.email.configured) return;
    const [order, items] = await Promise.all([
      this.db.one<OrderRow>('select * from public.orders where id = $1', [orderId]),
      this.db.many<Pick<OrderItemRow, 'name' | 'quantity' | 'is_preorder'>>(
        'select name, quantity, is_preorder from public.order_items where order_id = $1 order by id',
        [orderId],
      ),
    ]);
    if (!order) return;
    const test = String(order.provider_payment_id ?? '').startsWith('test-')
      ? 'payment'
      : isStaging()
        ? 'staging'
        : undefined;
    const total = moneyText(order.total_cents);
    const subject =
      (test === 'payment' ? '[Test] ' : test === 'staging' ? '[Staging] ' : '') +
      (oversoldLater
        ? `Check stock: order #${orderId}, ${total}`
        : `${issues.length ? 'Check stock: ' : ''}New order #${orderId}, ${total}`);
    const html = this.email.orderAlertHtml(order, items, issues, { test, oversoldLater });
    const results = await Promise.allSettled(
      recipients.map((to) => this.email.send(to, subject, html, 'order')),
    );
    const failed = results.filter((r) => r.status === 'rejected' || r.value === false).length;
    if (failed)
      this.logger.warn(
        `New-order email for order #${orderId} did not reach ${failed} of ${recipients.length} address(es).`,
      );
  }
}
