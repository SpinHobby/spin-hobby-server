import { Injectable, Logger } from '@nestjs/common';
import { AppError, notFound } from '../../../common/errors.js';
import { localPickupInstructions } from '../../../config/pickup.config.js';
import { Db, type Queryable } from '../../../database/db.service.js';
import type { OrderRow } from '../../../database/rows.js';
import { EmailService } from '../../../integrations/email/email.service.js';
import { isPickup, type OrderDeliveryColumns } from '../../orders/delivery.js';
import { RewardsService } from '../../rewards/rewards.service.js';
import { AdminLog } from '../admin-log.service.js';

type PickupOrder = Pick<OrderRow, 'id' | 'status' | 'billing_email'> & OrderDeliveryColumns;

/** What a collected pickup order shows where a shipped one shows its carrier. */
export const PICKED_UP_CARRIER = 'Picked up in Calgary';

const LOCK_ORDER = `select id, status, billing_email, delivery_method from public.orders where id = $1 for update`;

/**
 * The two steps of a pickup order after it is paid, in place of shipping it:
 *  - ready: staff have put it aside; the buyer is emailed once (with the owner's instructions again) and the order stays paid;
 *  - picked up: the buyer collected it. It is recorded as the shipped step without a tracking number (status shipped, carrier
 *    "Picked up in Calgary", shipped_at the handover), so every list, report and refund treats it as a done sale; "fulfilled" would
 *    not do, since the admin and the ship step read it as packed and still to ship. Its rewards points' return window starts, as on
 *    shipping. No email: the buyer was there.
 */
@Injectable()
export class AdminPickupService {
  private readonly logger = new Logger(AdminPickupService.name);

  constructor(
    private readonly db: Db,
    private readonly log: AdminLog,
    private readonly email: EmailService,
    private readonly rewards: RewardsService,
  ) {}

  private async lockPickup(orderId: number, tx: Queryable) {
    const order = await this.db.one<PickupOrder>(LOCK_ORDER, [orderId], tx);
    if (!order) throw notFound('Order');
    if (!isPickup(order)) throw new AppError('This order is shipped, not picked up.');
    return order;
  }

  /**
   * Marks a paid pickup order ready to collect and emails the buyer. Pressing it again (or twice at once: the row lock queues them)
   * records nothing and sends nothing. Returns whether this call emailed the buyer and whether it had been marked ready before.
   */
  async ready(adminId: string, orderId: number) {
    const marked = await this.db.transaction(async (tx) => {
      const order = await this.lockPickup(orderId, tx);
      if (order.status !== 'paid')
        throw new AppError(
          'Only a paid pickup order that is not collected yet can be marked ready.',
        );
      const before = await this.db.one(
        "select 1 from public.order_events where order_id = $1 and event_type = 'pickup_ready' limit 1",
        [orderId],
        tx,
      );
      if (before) return null;
      await this.db.exec(
        "insert into public.order_events (order_id, actor_id, event_type) values ($1, $2, 'pickup_ready')",
        [orderId, adminId],
        tx,
      );
      await this.log.write(adminId, 'order.pickup_ready', String(orderId), {}, tx);
      return order;
    });
    if (!marked) return { alreadyReady: true, customerEmailed: false };
    if (!this.email.configured || !marked.billing_email)
      return { alreadyReady: false, customerEmailed: false };
    const customerEmailed = await this.email
      .send(
        marked.billing_email,
        `Your Spin Hobby order #${orderId} is ready to pick up`,
        this.email.pickupReadyHtml(orderId, localPickupInstructions()),
      )
      .catch((e) => {
        this.logger.warn(`Pickup-ready email for #${orderId} failed: ${e}`);
        return false;
      });
    return { alreadyReady: false, customerEmailed };
  }

  /** Records that the buyer collected a paid pickup order: the shipped step, with no tracking number. */
  async pickedUp(adminId: string, orderId: number) {
    await this.db.transaction(async (tx) => {
      const order = await this.lockPickup(orderId, tx);
      if (order.status !== 'paid')
        throw new AppError(
          'Only a paid pickup order that is not collected yet can be marked picked up.',
        );
      await this.db.exec(
        "update public.orders set status = 'shipped', carrier = $2, tracking_number = null, shipped_at = now() where id = $1",
        [orderId, PICKED_UP_CARRIER],
        tx,
      );
      await this.db.exec(
        "insert into public.order_events (order_id, actor_id, event_type) values ($1, $2, 'picked_up')",
        [orderId, adminId],
        tx,
      );
      // the order's rewards points become usable once its return window has passed, counted from the handover
      await this.rewards.startReturnClock(orderId, tx);
      await this.log.write(adminId, 'order.picked_up', String(orderId), {}, tx);
    });
    return { status: 'shipped' as const };
  }
}
