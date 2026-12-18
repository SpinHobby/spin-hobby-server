import { Injectable, Logger } from '@nestjs/common';
import { RewardsService } from '../../rewards/rewards.service.js';
import { AppError, notFound } from '../../../common/errors.js';
import { Db } from '../../../database/db.service.js';
import type { OrderRow, OrderWithDetails, OrderWithItems } from '../../../database/rows.js';
import { EmailService } from '../../../integrations/email/email.service.js';
import {
  isPickup,
  PICKUP_NOT_SHIPPED_MESSAGE,
  type OrderDeliveryColumns,
} from '../../orders/delivery.js';
import { EVENTS_AS_JSON, ITEMS_AS_JSON } from '../../orders/order-history.service.js';
import { AdminLog } from '../admin-log.service.js';
import type { ShipOrderDto } from './dto/orders.dto.js';
import { REFUND_TOTALS_AS_JSON } from './order-refunds.service.js';
import { packingSlipHtml } from './packing-slip.js';

const ORDER_STATUSES = [
  'pending',
  'paid',
  'preorder_reserved',
  'fulfilled',
  'shipped',
  'cancelled',
  'refunded',
];
/** Paid and not shipped yet: a pre-order that has arrived ships from preorder_reserved. */
const SHIPPABLE = ['paid', 'preorder_reserved', 'fulfilled'];

/** Looking at and shipping customers' orders (refunds and cancels: OrderRefundsService). */
@Injectable()
export class AdminOrdersService {
  private readonly logger = new Logger(AdminOrdersService.name);

  constructor(
    private readonly db: Db,
    private readonly log: AdminLog,
    private readonly email: EmailService,
    private readonly rewards: RewardsService,
  ) {}

  /** Newest first, with their items; optionally only one status. */
  async list(status?: string, limitParam?: string) {
    const limit = Math.min(Math.max(Number(limitParam ?? 50) || 50, 1), 100);
    const filtered = Boolean(status && status !== 'all');
    if (filtered && !ORDER_STATUSES.includes(status!)) throw new AppError('Invalid order status.');
    const params = filtered ? [status] : [];
    const [items, count] = await Promise.all([
      this.db.many<OrderWithItems>(
        `select o.*, ${ITEMS_AS_JSON}, ${REFUND_TOTALS_AS_JSON} from public.orders o ${filtered ? 'where o.status = $1::public.order_status' : ''} order by o.created_at desc limit ${limit}`,
        params,
      ),
      this.db.one<{ total: number }>(
        `select count(*)::int as total from public.orders ${filtered ? 'where status = $1::public.order_status' : ''}`,
        params,
      ),
    ]);
    return { items, total: count?.total ?? 0 };
  }

  /** One order with its items and full history. */
  async detail(orderId: number) {
    const order = await this.db.one<OrderWithDetails>(
      `select o.*, ${ITEMS_AS_JSON}, ${EVENTS_AS_JSON}, ${REFUND_TOTALS_AS_JSON} from public.orders o where o.id = $1`,
      [orderId],
    );
    if (!order) throw notFound('Order');
    return order;
  }

  async packingSlip(orderId: number) {
    return packingSlipHtml(await this.detail(orderId));
  }

  /**
   * Marks a paid order (or an arrived, paid pre-order) shipped and records the tracking number. Emailing the customer is best-effort: the
   * shipment is already recorded, so a mail problem never fails the request. Returns whether the email went out.
   */
  async ship(adminId: string, orderId: number, dto: ShipOrderDto) {
    const order = await this.db.transaction(async (tx) => {
      const current = await this.db.one<
        Pick<OrderRow, 'id' | 'status' | 'billing_email'> & OrderDeliveryColumns
      >(
        'select id, status, billing_email, delivery_method from public.orders where id = $1 for update',
        [orderId],
        tx,
      );
      if (!current || !SHIPPABLE.includes(current.status))
        throw new AppError('Only paid orders can be shipped.');
      // a pickup order is handed over in Calgary, never shipped: no carrier, no tracking, no "has shipped" email
      if (isPickup(current)) throw new AppError(PICKUP_NOT_SHIPPED_MESSAGE);
      await this.db.exec(
        "update public.orders set status = 'shipped', tracking_number = $2, carrier = $3, shipped_at = now() where id = $1",
        [orderId, dto.trackingNumber, dto.carrier],
        tx,
      );
      await this.db.exec(
        "insert into public.order_events (order_id, actor_id, event_type, data) values ($1, $2, 'shipped', $3)",
        [
          orderId,
          adminId,
          JSON.stringify({ tracking_number: dto.trackingNumber, carrier: dto.carrier }),
        ],
        tx,
      );
      // the order's rewards points become usable once its return window has passed
      await this.rewards.startReturnClock(orderId, tx);
      await this.log.write(
        adminId,
        'order.shipped',
        String(orderId),
        { trackingNumber: dto.trackingNumber, carrier: dto.carrier },
        tx,
      );
      return current;
    });
    if (!this.email.configured) return false;
    return this.email
      .send(
        order.billing_email,
        `Your Spin Hobby order #${orderId} has shipped`,
        this.email.shippedHtml(orderId, dto.carrier, dto.trackingNumber),
      )
      .catch((e) => {
        this.logger.warn(`Shipping email for #${orderId} failed: ${e}`);
        return false;
      });
  }
}
