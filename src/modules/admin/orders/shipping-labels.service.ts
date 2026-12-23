import { Injectable, Logger } from '@nestjs/common';
import { AppError, errorText, notFound } from '../../../common/errors.js';
import { shipFrom, shippingLabelsEnabled } from '../../../config/shipping.config.js';
import { Db, type Queryable } from '../../../database/db.service.js';
import type { AddressJson, OrderRow, StoreSettingsRow } from '../../../database/rows.js';
import {
  EasyPostClient,
  EasyPostRefusal,
  type BoughtLabel,
  type LabelAddress,
  type LabelRate,
} from '../../../integrations/easypost/easypost.client.js';
import { isPickup, type OrderDeliveryColumns } from '../../orders/delivery.js';
import { normalizePostal, type ParcelSize } from '../../shipping/shipping-math.js';
import { ShippingRatesService } from '../../shipping/shipping-rates.service.js';
import { StoreService } from '../../store/store.service.js';
import { AdminLog } from '../admin-log.service.js';
import type { BuyLabelDto } from './dto/shipping-labels.dto.js';
import { REFUND_TOTALS_AS_JSON } from './order-refunds.service.js';
import { orderStage } from './order-stage.js';

/**
 * How long a purchase holds off another press. Longer than one press can take (the client's time limits: a look, the purchase and
 * another look), so two presses never talk to EasyPost about one shipment at the same time.
 */
const ATTEMPT_SECONDS = 60;

type LabelOrder = Pick<
  OrderRow,
  'id' | 'status' | 'total_cents' | 'shipped_at' | 'shipping_address' | 'billing_address'
> &
  OrderDeliveryColumns & { refunded_cents: number };

interface LabelRow {
  status: 'quoted' | 'buying' | 'bought';
  shipment_id: string;
  parcel: ParcelSize;
  rates: LabelRate[];
  rate_id: string | null;
  carrier: string | null;
  service: string | null;
  cost_cents: number | null;
  tracking_number: string | null;
  label_url: string | null;
  bought_at: string | null;
  /** Asked for less than ATTEMPT_SECONDS ago. */
  in_progress: boolean;
}

/** An order's label as staff see it: bought, or asked for with EasyPost's answer still missing (`buying`). */
export interface OrderLabel {
  status: 'buying' | 'bought';
  /** What a repeated purchase must name again (BuyLabelDto). */
  shipmentId: string;
  rateId: string;
  carrier: string;
  service: string;
  costCents: number;
  trackingNumber: string | null;
  labelUrl: string | null;
  boughtAt: string | null;
}

const ORDER = `select o.id, o.status, o.total_cents, o.shipped_at, o.delivery_method, o.shipping_address, o.billing_address, ${REFUND_TOTALS_AS_JSON}
  from public.orders o where o.id = $1`;
const LABEL = `select status, shipment_id, parcel, rates, rate_id, carrier, service, cost_cents, tracking_number, label_url, bought_at,
    coalesce(attempted_at > now() - interval '${ATTEMPT_SECONDS} seconds', false) as in_progress
  from public.order_shipping_labels where order_id = $1`;

const text = (value: unknown) => (typeof value === 'string' ? value.trim() : '');

const orderLabel = (row: LabelRow | null): OrderLabel | null =>
  row && row.status !== 'quoted'
    ? {
        status: row.status,
        shipmentId: row.shipment_id,
        rateId: row.rate_id!,
        carrier: row.carrier!,
        service: row.service!,
        costCents: row.cost_cents!,
        trackingNumber: row.tracking_number,
        labelUrl: row.label_url,
        boughtAt: row.bought_at,
      }
    : null;

/** Why no label may be bought for the order, or null when one may: it must be one staff can ship now, within Canada. */
function whyNoLabel(order: LabelOrder): string | null {
  if (isPickup(order)) return 'This order is picked up in Calgary, so it needs no shipping label.';
  // a refund still waiting for its answer can cover the whole order before its status says so
  const refunded = order.refunded_cents > 0 && order.refunded_cents >= order.total_cents;
  if (refunded || order.shipped_at || !orderStage(order).actions.includes('ship'))
    return 'Only a paid order that has not shipped can have a shipping label.';
  if (order.shipping_address?.country !== 'CA')
    return 'Labels can be bought here for orders within Canada only. Buy this one with its customs form at the courier.';
  return null;
}

/** The buyer's address as a label needs it (early orders keep the name and street in another shape: AddressJson). */
function labelTo(order: LabelOrder): LabelAddress {
  const a: AddressJson = order.shipping_address;
  const to = {
    country: 'CA' as const,
    name: [text(a.firstName ?? a.name?.first), text(a.lastName ?? a.name?.last)]
      .filter(Boolean)
      .join(' '),
    street: text(a.address1 ?? a.address?.primary),
    street2: text(a.address2 ?? a.address?.secondary) || null,
    city: text(a.city),
    province: text(a.province).toUpperCase(),
    postalCode: normalizePostal('CA', a.postalCode),
    // the courier may need to call the buyer
    phone: text(a.phone) || text(order.billing_address?.phone) || null,
  };
  if (!to.name || !to.street || !to.city || !to.province || !to.postalCode)
    throw new AppError(
      "This order's shipping address is not complete, so no label can be bought for it.",
    );
  return { ...to, postalCode: to.postalCode };
}

/** The shop's return address: its street and phone from the server's settings, the rest from Admin > Settings. */
function labelFrom(settings: StoreSettingsRow): LabelAddress {
  const { name, street, phone } = shipFrom();
  const { ship_from_city: city, ship_from_province: province } = settings;
  const postalCode = settings.ship_from_postal;
  if (!street || !phone || !city || !province || !postalCode)
    throw new AppError(
      'The return address is not complete. It needs SHIP_FROM_STREET and SHIP_FROM_PHONE on the server, and the ship-from city, province and postal code in Admin > Settings.',
      409,
    );
  return { country: 'CA', name, street, phone, city, province, postalCode };
}

/**
 * Buying an order's shipping label through EasyPost (SHIPPING_LABELS, off by default). It spends the shop's money, so an order never
 * gets two labels, whatever is pressed twice or lost on the way:
 *  - an order has one row in order_shipping_labels, and it is marked `buying`, with the order locked, before EasyPost is asked;
 *  - while the outcome is unknown the row keeps its shipment, no new prices can be fetched, and a later press first asks EasyPost
 *    whether that shipment was bought. Only the same shipment is ever asked for again, and EasyPost sells its label once;
 *  - the row is let go only when EasyPost refused and says nothing was bought.
 * The price is the one the owner confirmed: the request names it, and any other is refused. The order itself is not touched: the
 * label's carrier and tracking number fill in the drawer's fields, and marking the order shipped stays its own step.
 */
@Injectable()
export class ShippingLabelsService {
  private readonly logger = new Logger(ShippingLabelsService.name);

  constructor(
    private readonly db: Db,
    private readonly log: AdminLog,
    private readonly store: StoreService,
    private readonly shipping: ShippingRatesService,
    private readonly easypost: EasyPostClient,
  ) {}

  private get enabled() {
    return shippingLabelsEnabled() && this.easypost.configured;
  }

  private checkEnabled() {
    if (!this.enabled)
      throw new AppError(
        'Buying shipping labels is switched off on this server (SHIPPING_LABELS and EASYPOST_API_KEY).',
        403,
        'SHIPPING_LABELS_OFF',
      );
  }

  private async order(orderId: number, tx?: Queryable) {
    const order = await this.db.one<LabelOrder>(
      tx ? `${ORDER} for update of o` : ORDER,
      [orderId],
      tx,
    );
    if (!order) throw notFound('Order');
    return order;
  }

  private label(orderId: number, tx?: Queryable) {
    return this.db.one<LabelRow>(tx ? `${LABEL} for update` : LABEL, [orderId], tx);
  }

  /** The order's label, if one was bought or asked for, and whether one can be bought now. */
  async get(orderId: number) {
    const order = await this.order(orderId);
    const label = orderLabel(await this.label(orderId));
    return { canBuy: this.enabled && !label && !whyNoLabel(order), label };
  }

  /** Asks EasyPost what a label for the order costs and keeps the answer, so only one of these prices can be bought. Buys nothing. */
  async rates(orderId: number) {
    this.checkEnabled();
    const order = await this.order(orderId);
    const refusal = whyNoLabel(order);
    if (refusal) throw new AppError(refusal);
    if (orderLabel(await this.label(orderId))) throw this.alreadyAsked();
    const settings = await this.store.settings();
    const from = labelFrom(settings);
    const to = labelTo(order);
    const items = await this.db.many<{ variationId: string; quantity: number }>(
      'select square_variation_id as "variationId", quantity from public.order_items where order_id = $1',
      [orderId],
    );
    const parcel = await this.shipping.parcel(items, settings);
    const quote = await this.easypost.labelRates(from, to, parcel).catch((e: unknown) => {
      this.logger.warn(`Label prices for #${orderId} failed: ${errorText(e)}`);
      throw new AppError(`EasyPost gave no prices for this order.${this.reason(e)}`, 502);
    });
    const rates = quote.rates.sort((a, b) => a.cents - b.cents);
    if (!rates.length)
      throw new AppError('No courier on the EasyPost account ships this parcel.', 409);
    const saved = await this.db.one(
      `insert into public.order_shipping_labels as l (order_id, shipment_id, parcel, rates) values ($1, $2, $3, $4)
       on conflict (order_id) do update set shipment_id = excluded.shipment_id, parcel = excluded.parcel, rates = excluded.rates
        where l.status = 'quoted'
       returning l.order_id`,
      [orderId, quote.shipmentId, JSON.stringify(parcel), JSON.stringify(rates)],
    );
    if (!saved) throw this.alreadyAsked();
    return { shipmentId: quote.shipmentId, parcel, rates };
  }

  /**
   * Buys the label at the price the owner confirmed. The same request again returns the label already bought (`replayed`), or finishes
   * a purchase whose answer was lost.
   */
  async buy(adminId: string, orderId: number, dto: BuyLabelDto) {
    this.checkEnabled();
    const claim = await this.claim(orderId, dto);
    if (claim.done) return { label: claim.done, replayed: true };
    if (claim.retry) {
      const bought = await this.easypost.bought(dto.shipmentId).catch((e: unknown) => {
        throw this.unconfirmed(orderId, e);
      });
      if (bought)
        return { label: await this.record(adminId, orderId, dto, bought), replayed: false };
      if (claim.refusal) {
        await this.release(orderId, claim.attempt);
        throw new AppError(`EasyPost says no label was bought. ${claim.refusal}`);
      }
    }
    const bought = await this.purchase(orderId, claim.attempt, dto);
    return { label: await this.record(adminId, orderId, dto, bought), replayed: false };
  }

  /** With the order locked: finds the label already bought, or checks the request and marks the row as being bought. */
  private claim(orderId: number, dto: BuyLabelDto) {
    return this.db.transaction(async (tx) => {
      const refusal = whyNoLabel(await this.order(orderId, tx));
      const row = await this.label(orderId, tx);
      if (row?.status === 'bought') return { done: orderLabel(row)! };
      const rate = row?.rates.find((r) => r.id === dto.rateId);
      if (!row || row.shipment_id !== dto.shipmentId || !rate || rate.cents !== dto.cents)
        throw new AppError(
          'The prices for this label have changed. Get them again before buying.',
          409,
          'LABEL_PRICES_CHANGED',
        );
      const retry = row.status === 'buying';
      if (retry && row.in_progress)
        throw new AppError(
          'This label is being bought right now. Look again in a minute.',
          409,
          'LABEL_IN_PROGRESS',
        );
      if (retry && row.rate_id !== rate.id) throw this.alreadyAsked();
      if (!retry && refusal) throw new AppError(refusal);
      const claimed = await this.db.one<{ attempts: number }>(
        `update public.order_shipping_labels
            set status = 'buying', rate_id = $2, carrier = $3, service = $4, cost_cents = $5, attempted_at = now(), attempts = attempts + 1
          where order_id = $1
          returning attempts`,
        [orderId, rate.id, rate.carrier, rate.service, rate.cents],
        tx,
      );
      return { done: null, retry, refusal, attempt: claimed!.attempts };
    });
  }

  /** Asks EasyPost for the label. When that fails, what EasyPost says of the shipment decides: bought, not bought, or not known. */
  private async purchase(orderId: number, attempt: number, dto: BuyLabelDto): Promise<BoughtLabel> {
    let failure: unknown = new Error('EasyPost answered without a label.');
    try {
      const bought = await this.easypost.buy(dto.shipmentId, dto.rateId);
      if (bought) return bought;
    } catch (e) {
      failure = e;
    }
    const found = await this.easypost.bought(dto.shipmentId).catch(() => {
      throw this.unconfirmed(orderId, failure);
    });
    if (found) return found;
    const refused =
      failure instanceof EasyPostRefusal &&
      failure.status >= 400 &&
      failure.status < 500 &&
      failure.status !== 408 &&
      failure.status !== 429;
    if (!refused) throw this.unconfirmed(orderId, failure);
    await this.release(orderId, attempt);
    throw new AppError(
      `EasyPost refused, and no label was bought.${this.reason(failure)}`,
      502,
      'LABEL_REFUSED',
    );
  }

  /** Nothing was bought: the row goes back to its prices, so the owner can choose again. */
  private release(orderId: number, attempt: number) {
    return this.db.exec(
      "update public.order_shipping_labels set status = 'quoted' where order_id = $1 and status = 'buying' and attempts = $2",
      [orderId, attempt],
    );
  }

  /** Keeps what was bought, with the order's history and the admin log. */
  private record(adminId: string, orderId: number, dto: BuyLabelDto, bought: BoughtLabel) {
    return this.db.transaction(async (tx) => {
      const row = await this.db.one<{ cost_cents: number; carrier: string; service: string }>(
        `update public.order_shipping_labels
            set status = 'bought', cost_cents = coalesce($2, cost_cents), tracking_number = $3, label_url = $4, bought_by = $5, bought_at = now()
          where order_id = $1 and shipment_id = $6 and status <> 'bought'
          returning cost_cents, carrier, service`,
        [orderId, bought.cents, bought.trackingNumber, bought.labelUrl, adminId, dto.shipmentId],
        tx,
      );
      if (row) {
        const data = {
          carrier: row.carrier,
          service: row.service,
          cost_cents: row.cost_cents,
          tracking_number: bought.trackingNumber,
        };
        await this.db.exec(
          "insert into public.order_events (order_id, actor_id, event_type, data) values ($1, $2, 'label_bought', $3)",
          [orderId, adminId, JSON.stringify(data)],
          tx,
        );
        await this.log.write(adminId, 'order.label_bought', String(orderId), data, tx);
      }
      return orderLabel(await this.label(orderId, tx));
    });
  }

  private alreadyAsked() {
    return new AppError(
      'A label was already bought or asked for on this order. Open the order again to see it.',
      409,
      'LABEL_EXISTS',
    );
  }

  /** The outcome is not known: the row stays `buying`, and pressing again finishes the same purchase. */
  private unconfirmed(orderId: number, error: unknown) {
    this.logger.error(`Label purchase for #${orderId} not confirmed: ${errorText(error)}`);
    return new AppError(
      'EasyPost did not confirm the purchase, so the label may or may not be bought. Try again in a minute: it finishes this same purchase and never buys a second label.',
      502,
      'LABEL_UNCONFIRMED',
    );
  }

  private reason(error: unknown) {
    return error instanceof EasyPostRefusal && error.reason ? ` It says: ${error.reason}` : '';
  }
}
