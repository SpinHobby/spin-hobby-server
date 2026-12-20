import { Injectable, Logger, OnModuleDestroy } from '@nestjs/common';
import { errorText } from '../../common/errors.js';
import { Db } from '../../database/db.service.js';
import type { OrderItemRow, OrderRow } from '../../database/rows.js';
import { EmailService } from '../../integrations/email/email.service.js';
import { orderAlertEmails, orderAlertsOff } from '../../config/email.config.js';
import { isStaging } from '../../config/app.config.js';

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
   and o.status = 'paid' and o.paid_at > now() - interval '30 days'
 group by o.id, o.paid_at, o.square_order_id
 order by o.paid_at desc, o.id desc`;

/**
 * Of the given variations, those that an unshipped paid web order paid without a Square order holds (the same orders as
 * UNSHIPPED_ORDERS_FOR's `off_square`): only for those can a count of 0 or more still be short.
 */
const OFF_SQUARE_VARIATIONS = `select distinct oi.square_variation_id
  from public.orders o
  join public.order_items oi on oi.order_id = o.id
 where oi.square_variation_id = any($1::text[]) and not oi.is_preorder
   and o.square_order_id is null and o.status = 'paid' and o.paid_at > now() - interval '30 days'`;

/** Logged once per process: alerts are on but nobody is named to get them. */
let warnedNoRecipients = false;

/**
 * For each Square-stocked line of an order: how many it bought, what the stock snapshot says is left, and how many units paid web orders
 * (this one included) have taken that the snapshot does not show. The same rule as QuoteService.held: a paid order counts until Square's
 * count catches up with it (paid after synced_at). Except that Square's count never catches up with an order paid without a Square order
 * (PayPal, a test payment), so one of those counts until it is shipped (paid in the last 30 days, as in UNSHIPPED_ORDERS_FOR).
 * Hand-entered products are left out: the website is their only seller, and markPaid takes their sale off the snapshot itself.
 */
const STOCK_AFTER_PAYMENT = `select it.square_variation_id, min(it.name) as name, sum(it.quantity)::int as quantity, s.quantity as in_stock,
       (select coalesce(sum(oi.quantity), 0)::int
          from public.order_items oi
          join public.orders o on o.id = oi.order_id
         where oi.square_variation_id = it.square_variation_id and not oi.is_preorder
           and o.paid_at is not null and o.status not in ('pending', 'cancelled', 'refunded')
           and (s.synced_at is null or o.paid_at > s.synced_at
                or (o.square_order_id is null and o.status = 'paid' and o.paid_at > now() - interval '30 days'))) as sold_since
  from public.order_items it
  join public.inventory_snapshots s on s.square_variation_id = it.square_variation_id and s.quantity is not null
  left join public.catalog_products p on p.square_item_id = it.square_item_id
 where it.order_id = $1 and not it.is_preorder and coalesce(p.source, 'square') = 'square'
 group by it.square_variation_id, s.quantity, s.synced_at
 order by 1`;

/** A line of a just-paid order whose unit the stock snapshot says may already be gone. */
export interface StockIssue {
  variationId: string;
  name: string;
  quantity: number;
  inStock: number;
  soldOnlineSince: number;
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
  notifyPaid(orderId: number): Promise<void> {
    return this.bounded(this.afterPaid(orderId));
  }

  /**
   * OrdersService.flagUnanswered's hook: emails the owner and staff that order #N's charge has no answer and its items stay held
   * ("Payment unanswered", with the payment check's last reason). Best effort, waited for at most ALERT_WAIT_MS.
   */
  notifyUnanswered(orderId: number, reminder: boolean): Promise<void> {
    return this.bounded(
      this.emailUnanswered(orderId, reminder).catch((e) =>
        this.logger.warn(`Payment-unanswered email for order #${orderId} failed: ${errorText(e)}`),
      ),
    );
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

  async afterPaid(orderId: number): Promise<void> {
    let issues: StockIssue[] = [];
    try {
      issues = await this.checkStock(orderId);
    } catch (e) {
      this.logger.warn(`Stock check for order #${orderId} failed: ${errorText(e)}`);
    }
    try {
      await this.emailShop(orderId, issues);
    } catch (e) {
      this.logger.warn(`New-order email for order #${orderId} failed: ${errorText(e)}`);
    }
  }

  /** Compares the order's lines with the stock snapshot and records a `check_stock` event when a unit may be gone. */
  async checkStock(orderId: number): Promise<StockIssue[]> {
    const rows = await this.db.many<{
      square_variation_id: string;
      name: string;
      quantity: number;
      in_stock: number;
      sold_since: number;
    }>(STOCK_AFTER_PAYMENT, [orderId]);
    const issues = rows
      .filter((r) => Number(r.sold_since) > Number(r.in_stock))
      .map((r) => ({
        variationId: r.square_variation_id,
        name: r.name,
        quantity: Number(r.quantity),
        inStock: Number(r.in_stock),
        soldOnlineSince: Number(r.sold_since),
      }));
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

  /**
   * One "New order #N" email to each alert address (kind 'order': it shares the order emails' quota and queue), or with `oversoldLater`
   * the later "Check stock: order #N" email. A test payment, or any order on the staging server, says so in the subject and the body.
   */
  private async emailUnanswered(orderId: number, reminder: boolean) {
    const recipients = orderAlertEmails();
    if (!recipients.length || !this.email.configured) {
      this.logger.warn(
        `Order #${orderId}: no one could be emailed that its payment is unanswered (set ORDER_ALERT_EMAILS); it shows on /health.`,
      );
      return;
    }
    const [order, items] = await Promise.all([
      this.db.one<OrderRow>('select * from public.orders where id = $1', [orderId]),
      this.db.many<Pick<OrderItemRow, 'name' | 'quantity'>>(
        'select name, quantity from public.order_items where order_id = $1 order by id',
        [orderId],
      ),
    ]);
    if (!order) return;
    const reason = order.provider_metadata?.payment_unknown_reason;
    const subject =
      (isStaging() ? '[Staging] ' : '') +
      `${reminder ? 'Still unanswered' : 'Payment unanswered'}: order #${orderId}, items held`;
    const html = this.email.unansweredChargeHtml(order, items, {
      reminder,
      reason: typeof reason === 'string' ? reason : null,
    });
    const results = await Promise.allSettled(
      recipients.map((to) => this.email.send(to, subject, html, 'order')),
    );
    const failed = results.filter((r) => r.status === 'rejected' || r.value === false).length;
    if (failed)
      this.logger.warn(
        `Payment-unanswered email for order #${orderId} did not reach ${failed} of ${recipients.length} address(es).`,
      );
  }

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
    const total = `$${(Number(order.total_cents) / 100).toFixed(2)}`;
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
