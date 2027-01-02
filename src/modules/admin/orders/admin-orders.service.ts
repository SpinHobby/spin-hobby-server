import { Injectable, Logger } from '@nestjs/common';
import { RewardsService } from '../../rewards/rewards.service.js';
import { AppError, notFound } from '../../../common/errors.js';
import { Db, type Queryable } from '../../../database/db.service.js';
import type { OrderRow, OrderWithDetails, OrderWithItems } from '../../../database/rows.js';
import { EmailService } from '../../../integrations/email/email.service.js';
import {
  isPickup,
  PICKUP_NOT_SHIPPED_MESSAGE,
  type OrderDeliveryColumns,
} from '../../orders/delivery.js';
import { FREE_SHIPPING_CODE, withFreeShippingCode } from '../../discounts/free-shipping-code.js';
import { EVENTS_AS_JSON, ITEMS_AS_JSON } from '../../orders/order-history.service.js';
import { AdminLog } from '../admin-log.service.js';
import type { AdminOrdersQuery, CorrectTrackingDto, ShipOrderDto } from './dto/orders.dto.js';
import { REFUND_TOTALS_AS_JSON, STAGE_FACTS_AS_JSON } from './order-refunds.service.js';
import { REFUNDING_MESSAGE, refundingRest, withStage } from './order-stage.js';
import { lockStock } from '../../orders/lock-stock.js';
import { withoutHoldHash } from '../../orders/own-hold.js';
import { PAYMENT_RECORDED_AT } from '../../orders/payment-recorded.js';
import { PAYMENT_FACTS_AS_JSON, withPaymentFacts } from './payment-facts.js';
import { packingSlipHtml, packingSlipsHtml } from './packing-slip.js';

const ORDER_STATUSES = [
  'pending',
  'paid',
  'preorder_reserved',
  'fulfilled',
  'shipped',
  'cancelled',
  'refunded',
];
/**
 * The Orders screen's tabs, as conditions on `public.orders o`. A pickup order is never "to ship": it is handed over in Calgary.
 * (Its "To pick up" tab shows only while the website's localPickup flag is on; the count is always here.)
 */
const ORDER_VIEWS = {
  all: 'true',
  'to-ship': "o.status in ('paid', 'fulfilled') and o.delivery_method <> 'pickup'",
  'to-pick-up': "o.status = 'paid' and o.delivery_method = 'pickup'",
  preorder: "o.status = 'preorder_reserved'",
  shipped: "o.status = 'shipped'",
  refunded: "o.status = 'refunded'",
} as const;
export type OrderView = keyof typeof ORDER_VIEWS;

/** The list's search ($1, lower case, or null for none): part of the order number, the buyer's email, or a name on the order. */
const ORDER_SEARCH = `($1::text is null
  or strpos(o.id::text, $1::text) > 0
  or strpos(lower(o.billing_email), $1::text) > 0
  or strpos(lower(concat_ws(' ',
       coalesce(o.shipping_address->>'firstName', o.shipping_address->'name'->>'first'),
       coalesce(o.shipping_address->>'lastName', o.shipping_address->'name'->>'last'),
       coalesce(o.billing_address->>'firstName', o.billing_address->'name'->>'first'),
       coalesce(o.billing_address->>'lastName', o.billing_address->'name'->>'last'))), $1::text) > 0)`;

/** Paid and not shipped yet: a pre-order that has arrived ships from preorder_reserved. */
const SHIPPABLE = ['paid', 'preorder_reserved', 'fulfilled'];

/** Order $1's pre-ordered hand-entered units, by variation; none for a product since moved to Square. */
const OWN_PREORDERS = `select it.square_variation_id as variation_id, sum(it.quantity)::int as qty
  from public.order_items it
  join public.catalog_products p on p.square_item_id = it.square_item_id and p.source = 'manual'
 where it.order_id = $1 and it.is_preorder
   and not exists (select 1 from public.moved_products mp where mp.old_item_id = it.square_item_id)
 group by 1`;

/**
 * Takes them off the shop's own count as they leave (RESERVED_PREORDER kept them for their buyer until now). What an in-stock sale
 * takes off when it is paid: OrdersService.recordPayment. Returns how many really came off: what a refund may put back.
 */
const TAKE_OWN_PREORDERS = `update public.inventory_snapshots s
    set quantity = greatest(s.quantity - sent.qty, 0)
   from (select o.variation_id, o.qty, i.quantity as had
           from (${OWN_PREORDERS}) o
           join public.inventory_snapshots i on i.square_variation_id = o.variation_id and i.quantity is not null
            for update of i) sent
  where s.square_variation_id = sent.variation_id
  returning s.square_variation_id as variation_id, least(sent.had, sent.qty)::int as quantity`;

const shippedSubject = (orderId: number) => `Your Spin Hobby order #${orderId} has shipped`;

/** How far back the "new" badge looks past its last read, for a payment that commits just after it (see newPaid). */
const PAYMENT_GRACE = '30 seconds';
/** The orders paid within PAYMENT_GRACE of now, at most 100: what a read has already shown (the badge's `seen` next time). */
const RECENT_PAID_SQL = `(select coalesce(array_agg(r.id order by r.id), '{}'::int[]) from (
    select o.id from public.orders o where ${PAYMENT_RECORDED_AT} > now() - interval '${PAYMENT_GRACE}' order by ${PAYMENT_RECORDED_AT} desc limit 100) r)`;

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

  /**
   * A page of orders, newest first, with their items: optionally one of the Orders screen's tabs (`view`), one status, and a search
   * (part of the order number, the buyer's email or name). `total` counts every order that matches; `counts` counts each tab among the
   * orders the search matches, so the tab chips stay right whatever page is shown. `asOf` is the database's clock when it was read,
   * for asking about newer orders later.
   */
  async list(query: Pick<AdminOrdersQuery, 'status' | 'limit' | 'view' | 'q' | 'offset'> = {}) {
    const limit = Math.min(Math.max(Number(query.limit ?? 50) || 50, 1), 100);
    const offset = Math.min(Math.max(Math.trunc(Number(query.offset ?? 0)) || 0, 0), 100_000);
    const { status } = query;
    const filtered = Boolean(status && status !== 'all');
    if (filtered && !ORDER_STATUSES.includes(status!)) throw new AppError('Invalid order status.');
    const view = query.view ?? 'all';
    if (!Object.hasOwn(ORDER_VIEWS, view)) throw new AppError('Invalid order view.');
    const search = query.q?.trim().toLowerCase().replace(/^#/, '') || null;
    // $1 is the search (null for none), $2 the status (null for any)
    const where = `${ORDER_SEARCH} and ($2::public.order_status is null or o.status = $2::public.order_status) and ${ORDER_VIEWS[view as OrderView]}`;
    const params = [search, filtered ? status : null];
    const [items, count, counts] = await Promise.all([
      this.db.many<OrderWithItems>(
        `select o.*, ${FREE_SHIPPING_CODE}, ${ITEMS_AS_JSON}, ${REFUND_TOTALS_AS_JSON}, ${STAGE_FACTS_AS_JSON}, ${PAYMENT_FACTS_AS_JSON} from public.orders o where ${where}
          order by o.created_at desc, o.id desc limit ${limit} offset ${offset}`,
        params,
      ),
      this.db.one<{ total: number }>(
        `select count(*)::int as total from public.orders o where ${where}`,
        params,
      ),
      this.db.one<Record<string, number | string>>(
        `select ${Object.entries(ORDER_VIEWS)
          .map(([key, sql]) => `count(*) filter (where ${sql})::int as "${key}"`)
          .join(
            ', ',
          )}, now() as as_of, ${RECENT_PAID_SQL} as recent_paid from public.orders o where ${ORDER_SEARCH}`,
        [search],
      ),
    ]);
    const {
      as_of: asOf,
      recent_paid: recentPaid,
      ...tabCounts
    } = (counts ?? {}) as Record<string, unknown>;
    return {
      // each order's stage, label and actions (order-stage.ts), and what is known of its payment (payment-facts.ts), added to the row
      items: items.map((o) =>
        withPaymentFacts(withStage(withFreeShippingCode(withoutHoldHash(o)))),
      ),
      total: count?.total ?? 0,
      counts: tabCounts as Record<OrderView, number>,
      asOf: new Date((asOf as string | undefined) ?? Date.now()).toISOString(),
      recentPaid: (recentPaid as number[] | undefined) ?? [],
      offset,
      limit,
    };
  }

  /**
   * How many orders were paid after `since` (a moment this server gave before), for the Orders tab's "new" badge, the database's
   * clock now (the next `since`) and the orders paid just before it (`recentPaid`, the next `seen`). Without `since` the count is 0:
   * the admin has just started looking.
   *
   * An order counts from when its payment transaction began, so one that commits just after a read can carry a time before that
   * read's `asOf`. The count therefore looks PAYMENT_GRACE further back and leaves out the orders already `seen` then.
   */
  async newPaid(since?: string, seen: number[] = []) {
    const row = await this.db.one<{ count: number; as_of: string; recent: number[] }>(
      `select (select count(*)::int from public.orders o
                where $1::timestamptz is not null and ${PAYMENT_RECORDED_AT} > $1::timestamptz - interval '${PAYMENT_GRACE}'
                  and not (o.id = any($2::int[]))) as count,
              now() as as_of, ${RECENT_PAID_SQL} as recent`,
      [since ?? null, seen],
    );
    return {
      count: row?.count ?? 0,
      asOf: new Date(row?.as_of ?? Date.now()).toISOString(),
      recentPaid: row?.recent ?? [],
    };
  }

  /** One order with its items and full history. */
  async detail(orderId: number) {
    const order = await this.db.one<OrderWithDetails>(
      `select o.*, ${FREE_SHIPPING_CODE}, ${ITEMS_AS_JSON}, ${EVENTS_AS_JSON}, ${REFUND_TOTALS_AS_JSON}, ${STAGE_FACTS_AS_JSON}, ${PAYMENT_FACTS_AS_JSON}
         from public.orders o where o.id = $1`,
      [orderId],
    );
    if (!order) throw notFound('Order');
    return withPaymentFacts(withStage(withFreeShippingCode(withoutHoldHash(order))));
  }

  async packingSlip(orderId: number) {
    return packingSlipHtml(await this.detail(orderId));
  }

  /**
   * Several orders' packing slips as one printable page, one slip per sheet, in the order they are packed: oldest paid first (an
   * order not paid yet last), then by order number. Any order number that does not exist is a 404, so no slip goes missing unnoticed.
   */
  async packingSlips(ids: number[]) {
    const orders = await this.db.many<OrderWithItems>(
      `select o.*, ${ITEMS_AS_JSON}, ${REFUND_TOTALS_AS_JSON}, ${STAGE_FACTS_AS_JSON} from public.orders o where o.id = any($1::int[])
        order by o.paid_at asc nulls last, o.id asc`,
      [ids],
    );
    const missing = ids.filter((id) => !orders.some((o) => o.id === id));
    if (missing.length) throw notFound(`Order #${missing.join(', #')}`);
    return packingSlipsHtml(orders.map((o) => withStage(withoutHoldHash(o))));
  }

  /**
   * Makes shipping wait its turn with checkouts for the order's pre-ordered hand-entered products (lockStock, also
   * taken before the order's row), so none of them counts a unit both as kept and as sent. Returns whether there are any.
   */
  private async lockOwnPreorders(orderId: number, tx: Queryable): Promise<boolean> {
    const own = await this.db.many<{ variation_id: string }>(OWN_PREORDERS, [orderId], tx);
    await lockStock(
      this.db,
      own.map((line) => line.variation_id),
      tx,
    );
    return own.length > 0;
  }

  /**
   * Marks a paid order (or an arrived, paid pre-order) shipped and records the tracking number. Emailing the customer is best-effort: the
   * shipment is already recorded, so a mail problem never fails the request. Returns whether the email went out.
   */
  async ship(adminId: string, orderId: number, dto: ShipOrderDto) {
    const order = await this.db.transaction(async (tx) => {
      const ownPreorders = await this.lockOwnPreorders(orderId, tx);
      const current = await this.db.one<
        Pick<OrderRow, 'id' | 'status' | 'billing_email' | 'total_cents'> &
          OrderDeliveryColumns & { refunded_cents: number }
      >(
        `select o.id, o.status, o.billing_email, o.delivery_method, o.total_cents, ${REFUND_TOTALS_AS_JSON}
           from public.orders o where o.id = $1 for update`,
        [orderId],
        tx,
      );
      if (!current || !SHIPPABLE.includes(current.status))
        throw new AppError('Only paid orders can be shipped.');
      // a pickup order is handed over in Calgary, never shipped: no carrier, no tracking, no "has shipped" email
      if (isPickup(current)) throw new AppError(PICKUP_NOT_SHIPPED_MESSAGE);
      if (refundingRest(current)) throw new AppError(REFUNDING_MESSAGE, 409);
      await this.db.exec(
        "update public.orders set status = 'shipped', tracking_number = $2, carrier = $3, shipped_at = now() where id = $1",
        [orderId, dto.trackingNumber, dto.carrier],
        tx,
      );
      const taken =
        ownPreorders && current.status === 'preorder_reserved'
          ? await this.db.many<{ variation_id: string; quantity: number }>(
              TAKE_OWN_PREORDERS,
              [orderId],
              tx,
            )
          : [];
      await this.db.exec(
        "insert into public.order_events (order_id, actor_id, event_type, data) values ($1, $2, 'shipped', $3)",
        [
          orderId,
          adminId,
          JSON.stringify({
            tracking_number: dto.trackingNumber,
            carrier: dto.carrier,
            ...(taken.length ? { own_preorders: taken } : {}),
          }),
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
    return this.emailTracking(
      order.billing_email,
      orderId,
      shippedSubject(orderId),
      dto.carrier,
      dto.trackingNumber,
    );
  }

  /**
   * Corrects the carrier and tracking number of an order already marked shipped. Nothing else moves: not when it shipped, its rewards
   * or its review request. With the same values again nothing is written, and only the email is sent (one that never went out, say).
   */
  async correctTracking(adminId: string, orderId: number, dto: CorrectTrackingDto) {
    const saved = await this.db.transaction(async (tx) => {
      const current = await this.db.one<
        Pick<OrderRow, 'status' | 'billing_email' | 'tracking_number' | 'carrier'> &
          OrderDeliveryColumns
      >(
        `select o.status, o.billing_email, o.tracking_number, o.carrier, o.delivery_method
           from public.orders o where o.id = $1 for update`,
        [orderId],
        tx,
      );
      if (!current) throw notFound('Order');
      if (isPickup(current))
        throw new AppError('This order is picked up in Calgary, so it has no tracking to correct.');
      if (current.status !== 'shipped')
        throw new AppError('Only the tracking of a shipped order can be corrected.');
      const trackingNumber = dto.trackingNumber;
      const carrier = dto.carrier === undefined ? current.carrier : dto.carrier;
      const changed = trackingNumber !== current.tracking_number || carrier !== current.carrier;
      if (changed) {
        await this.db.exec(
          'update public.orders set tracking_number = $2, carrier = $3 where id = $1',
          [orderId, trackingNumber, carrier],
          tx,
        );
        const change = {
          from: { tracking_number: current.tracking_number, carrier: current.carrier },
          to: { tracking_number: trackingNumber, carrier },
        };
        await this.db.exec(
          "insert into public.order_events (order_id, actor_id, event_type, data) values ($1, $2, 'tracking_corrected', $3)",
          [orderId, adminId, JSON.stringify(change)],
          tx,
        );
        await this.log.write(adminId, 'order.tracking_corrected', String(orderId), change, tx);
      }
      // now or in an earlier save whose email never went out: either way the buyer is told of an update
      const numberCorrected = await this.db.one(
        `select 1 from public.order_events
          where order_id = $1 and event_type = 'tracking_corrected'
            and data->'from'->>'tracking_number' is distinct from data->'to'->>'tracking_number'
          limit 1`,
        [orderId],
        tx,
      );
      return {
        email: current.billing_email,
        trackingNumber,
        carrier,
        changed,
        numberCorrected: !!numberCorrected,
      };
    });
    const customerEmailed =
      dto.emailCustomer === true &&
      (await this.emailTracking(
        saved.email,
        orderId,
        saved.numberCorrected
          ? `Updated tracking for your Spin Hobby order #${orderId}`
          : shippedSubject(orderId),
        saved.carrier,
        saved.trackingNumber,
      ));
    return { changed: saved.changed, customerEmailed };
  }

  /** Emails the buyer their tracking, best-effort: a mail problem is logged and answers false. */
  private async emailTracking(
    to: string,
    orderId: number,
    subject: string,
    carrier: string | null,
    trackingNumber: string,
  ) {
    if (!this.email.configured) return false;
    return this.email
      .send(to, subject, this.email.shippedHtml(orderId, carrier, trackingNumber), 'order')
      .catch((e) => {
        this.logger.warn(`Shipping email for #${orderId} failed: ${e}`);
        return false;
      });
  }
}
