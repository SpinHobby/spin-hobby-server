import { Injectable, Logger } from '@nestjs/common';
import { AppError, notFound } from '../../../common/errors.js';
import { localPickupInstructions } from '../../../config/pickup.config.js';
import { Db, type Queryable } from '../../../database/db.service.js';
import type { OrderRow } from '../../../database/rows.js';
import { EmailService } from '../../../integrations/email/email.service.js';
import { isPickup, type OrderDeliveryColumns } from '../../orders/delivery.js';
import { RewardsService } from '../../rewards/rewards.service.js';
import { AdminLog } from '../admin-log.service.js';
import { REFUND_TOTALS_AS_JSON } from './order-refunds.service.js';
import { REFUNDING_MESSAGE, refundingRest } from './order-stage.js';

type PickupOrder = Pick<OrderRow, 'id' | 'status' | 'billing_email' | 'total_cents'> &
  OrderDeliveryColumns & { refunded_cents: number };

/** What a collected pickup order shows where a shipped one shows its carrier. */
export const PICKED_UP_CARRIER = 'Picked up in Calgary';

/** What a pickup_ready event records about the buyer's email: sent, being sent (since attempted_at), or not sent. */
interface ReadyEventData {
  emailed?: boolean;
  sending?: boolean;
  attempted_at?: string;
}
/** How long a "sending" ready email holds off another press; after it, a send that never finished may be tried again. */
const SENDING_GRACE_MS = 2 * 60_000;

const LOCK_ORDER = `select o.id, o.status, o.billing_email, o.delivery_method, o.total_cents, ${REFUND_TOTALS_AS_JSON}
  from public.orders o where o.id = $1 for update`;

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
    if (refundingRest(order)) throw new AppError(REFUNDING_MESSAGE, 409);
    return order;
  }

  /**
   * Marks a paid pickup order ready to collect and emails the buyer, once. The pickup_ready event records whether that email went
   * out (data.emailed); while it has not, a later press sends it again (a failed send, or the email settings fixed since), so staff
   * can always get the email to the buyer. A press while another is still sending (the row lock queues them) sends nothing: the
   * event says "sending" for SENDING_GRACE_MS, after which a send that never finished (the server stopped) may be retried.
   * Returns whether this press emailed the buyer, whether the order had been marked ready before, and whether the buyer has the
   * email now.
   */
  async ready(adminId: string, orderId: number) {
    const willEmail = this.email.configured;
    const step = await this.db.transaction(async (tx) => {
      const order = await this.lockPickup(orderId, tx);
      if (order.status !== 'paid')
        throw new AppError(
          'Only a paid pickup order that is not collected yet can be marked ready.',
        );
      const sending: ReadyEventData = {
        emailed: false,
        sending: true,
        attempted_at: new Date().toISOString(),
      };
      const last = await this.db.one<{ id: number; data: ReadyEventData | null }>(
        "select id, data from public.order_events where order_id = $1 and event_type = 'pickup_ready' order by id desc limit 1",
        [orderId],
        tx,
      );
      if (last) {
        const data = last.data ?? {};
        if (data.emailed === true)
          return { send: false, alreadyReady: true, emailedBefore: true } as const;
        const inFlight =
          data.sending === true &&
          Date.now() - Date.parse(String(data.attempted_at)) < SENDING_GRACE_MS;
        if (!willEmail || !order.billing_email || inFlight)
          return { send: false, alreadyReady: true, emailedBefore: false } as const;
        await this.db.exec(
          'update public.order_events set data = $2 where id = $1',
          [last.id, JSON.stringify(sending)],
          tx,
        );
        await this.log.write(adminId, 'order.pickup_ready_email_retried', String(orderId), {}, tx);
        return {
          send: true,
          alreadyReady: true,
          eventId: last.id,
          email: order.billing_email,
        } as const;
      }
      const send = willEmail && !!order.billing_email;
      const created = await this.db.one<{ id: number }>(
        "insert into public.order_events (order_id, actor_id, event_type, data) values ($1, $2, 'pickup_ready', $3) returning id",
        [orderId, adminId, JSON.stringify(send ? sending : { emailed: false })],
        tx,
      );
      await this.log.write(adminId, 'order.pickup_ready', String(orderId), {}, tx);
      return send
        ? ({
            send: true,
            alreadyReady: false,
            eventId: created!.id,
            email: order.billing_email,
          } as const)
        : ({ send: false, alreadyReady: false, emailedBefore: false } as const);
    });
    if (!step.send)
      return {
        alreadyReady: step.alreadyReady,
        customerEmailed: false,
        buyerHasEmail: step.emailedBefore,
      };
    const customerEmailed = await this.email
      .send(
        step.email,
        `Your Spin Hobby order #${orderId} is ready to pick up`,
        this.email.pickupReadyHtml(orderId, localPickupInstructions()),
        'order',
      )
      .catch((e) => {
        this.logger.warn(`Pickup-ready email for #${orderId} failed: ${e}`);
        return false;
      });
    const done: ReadyEventData = {
      emailed: customerEmailed,
      attempted_at: new Date().toISOString(),
    };
    await this.db.exec('update public.order_events set data = $2 where id = $1', [
      step.eventId,
      JSON.stringify(done),
    ]);
    return { alreadyReady: step.alreadyReady, customerEmailed, buyerHasEmail: customerEmailed };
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
