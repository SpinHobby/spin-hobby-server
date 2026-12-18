import { Injectable, Logger } from '@nestjs/common';
import { errorText } from '../../common/errors.js';
import { Db } from '../../database/db.service.js';
import type { OrderItemRow, OrderRow } from '../../database/rows.js';
import { EmailService } from '../../integrations/email/email.service.js';
import { orderAlertEmails } from '../../config/email.config.js';

/**
 * For each Square-stocked line of an order: how many it bought, what the stock snapshot says is left, and how many units paid web orders
 * (this one included) have taken since that snapshot was last set from Square. The same rule as QuoteService.held: a paid order counts
 * until Square's count catches up with it (paid after synced_at). Hand-entered products are left out: the website is their only seller,
 * and markPaid takes their sale off the snapshot itself.
 */
const STOCK_AFTER_PAYMENT = `select it.square_variation_id, min(it.name) as name, sum(it.quantity)::int as quantity, s.quantity as in_stock,
       (select coalesce(sum(oi.quantity), 0)::int
          from public.order_items oi
          join public.orders o on o.id = oi.order_id
         where oi.square_variation_id = it.square_variation_id and not oi.is_preorder
           and o.paid_at is not null and o.status not in ('pending', 'cancelled', 'refunded')
           and (s.synced_at is null or o.paid_at > s.synced_at)) as sold_since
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
}

/**
 * What happens for the shop after a web order is first paid (OrdersService.markPaid), once the payment is safely recorded:
 *  1. the stock check: the same units are sold in person through Square, so each line is compared with what the stock snapshot says
 *     now. When the paid web orders outnumber what is left (a unit sold at the booth while this buyer paid, or a late payment for an
 *     order whose hold had run out), a `check_stock` order event names the items, so a person can sort it out with the buyer that day;
 *  2. the "New order #N" email to the owner and staff (ORDER_ALERT_EMAILS), with the stock warning at the top when there is one.
 * Best effort throughout: nothing here throws, so the payment and the order never depend on it.
 */
@Injectable()
export class OrderAlertsService {
  private readonly logger = new Logger(OrderAlertsService.name);

  constructor(
    private readonly db: Db,
    private readonly email: EmailService,
  ) {}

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
    await this.db.exec(
      "insert into public.order_events (order_id, event_type, data) values ($1, 'check_stock', $2)",
      [
        orderId,
        JSON.stringify({
          items: issues.map((i) => ({
            variation_id: i.variationId,
            name: i.name,
            quantity: i.quantity,
            in_stock: i.inStock,
            sold_online_since: i.soldOnlineSince,
          })),
        }),
      ],
    );
    return issues;
  }

  /** One "New order #N" email to each alert address (kind 'order': it shares the order emails' quota and queue). */
  private async emailShop(orderId: number, issues: StockIssue[]) {
    const recipients = orderAlertEmails();
    if (!recipients.length || !this.email.configured) return;
    const [order, items] = await Promise.all([
      this.db.one<OrderRow>('select * from public.orders where id = $1', [orderId]),
      this.db.many<Pick<OrderItemRow, 'name' | 'quantity' | 'is_preorder'>>(
        'select name, quantity, is_preorder from public.order_items where order_id = $1 order by id',
        [orderId],
      ),
    ]);
    if (!order) return;
    const subject = `${issues.length ? 'Check stock: ' : ''}New order #${orderId}, $${(Number(order.total_cents) / 100).toFixed(2)}`;
    const html = this.email.orderAlertHtml(order, items, issues);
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
