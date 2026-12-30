import { Readable } from 'node:stream';
import { Injectable } from '@nestjs/common';
import { AppError } from '../../../common/errors.js';
import { shopDateTime } from '../../../common/shop-day.js';
import { shopInstantSql } from '../../../common/shop-time.js';
import { Db } from '../../../database/db.service.js';
import type { AddressJson, OrderRow } from '../../../database/rows.js';
import { isPickup, type OrderDeliveryColumns } from '../../orders/delivery.js';
import { PAYMENT_RECORDED_AT } from '../../orders/payment-recorded.js';
import { REFUND_TOTALS_AS_JSON, STAGE_FACTS_AS_JSON } from './order-refunds.service.js';
import { orderStage, type StageFacts } from './order-stage.js';

/** The longest period one export covers (a little over a year, as for the audit sales report). */
const MAX_DAYS = 400;
/** Orders read from the database at a time: memory stays flat however long the period. */
export const EXPORT_BATCH = 500;

/**
 * One batch of the orders paid in a period ($1 first day, $2 last day, both Calgary days, included), after order number $3, with
 * their items as "2 × Name" lines and what has been refunded. An unpaid checkout was never an order and is left out.
 */
const EXPORT_BATCH_SQL = `select o.id, o.paid_at, o.status, o.provider, o.provider_payment_id, o.billing_email,
       o.subtotal_cents, o.discount_cents, o.shipping_cents, o.tax_cents, o.total_cents, o.carrier, o.tracking_number,
       o.shipping_address, o.billing_address, o.delivery_method,
       coalesce((select string_agg(i.quantity || ' × ' || i.name, '; ' order by i.id) from public.order_items i where i.order_id = o.id), '') as items,
       o.shipped_at, o.restocked_at, ${PAYMENT_RECORDED_AT} as recorded_at, ${REFUND_TOTALS_AS_JSON}, ${STAGE_FACTS_AS_JSON}
  from public.orders o
 where o.paid_at >= ${shopInstantSql('$1::date::timestamp')}
   and o.paid_at < ${shopInstantSql('($2::date + 1)::timestamp')}
   and o.id > $3
 order by o.id
 limit ${EXPORT_BATCH}`;

type ExportRow = Pick<
  OrderRow,
  | 'id'
  | 'status'
  | 'provider'
  | 'provider_payment_id'
  | 'subtotal_cents'
  | 'discount_cents'
  | 'shipping_cents'
  | 'tax_cents'
  | 'total_cents'
  | 'carrier'
  | 'tracking_number'
  | 'shipping_address'
  | 'billing_address'
> &
  OrderDeliveryColumns &
  StageFacts & {
    paid_at: string;
    items: string;
    refunded_cents: number;
    shipped_at: string | null;
    restocked_at: string | null;
    /** When the shop learned of the payment: later than paid_at for one recorded after the fact, so a past period can gain a sale. */
    recorded_at: string;
  };

const HEADER = [
  'Order',
  'Paid (Calgary time)',
  'Status',
  'Buyer',
  'Destination',
  'Items',
  'Subtotal',
  'Discount',
  'Shipping',
  'Tax',
  'Total',
  'Refunded',
  'Currency',
  'Payment provider',
  'Payment ID',
  'Carrier',
  'Tracking',
  'Recorded (Calgary time)',
];

/** Cents as dollars, "1234.50", from whole numbers only (no floating point). */
export function dollars(cents: number | string | null | undefined): string {
  const n = Math.trunc(Number(cents ?? 0));
  const abs = Math.abs(n);
  return `${n < 0 ? '-' : ''}${Math.floor(abs / 100)}.${String(abs % 100).padStart(2, '0')}`;
}

/**
 * One CSV cell. Quoted when it holds a comma, quote or line break; a cell a spreadsheet would read as a formula (starting with
 * = + - @ or a tab) gets a leading apostrophe, so a buyer's name can never run anything when the file is opened. Money cells are
 * written by `dollars` and pass through as numbers.
 */
export function csvCell(
  value: string | number | null | undefined,
  { number = false } = {},
): string {
  let text = value === null || value === undefined ? '' : String(value);
  if (!number && /^[=+\-@\t\r]/.test(text)) text = `'${text}`;
  return /[",\r\n]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text;
}

const fullName = (a: AddressJson | null | undefined) =>
  [a?.firstName ?? a?.name?.first, a?.lastName ?? a?.name?.last]
    .filter((p) => p && String(p).trim())
    .join(' ');

function destination(o: ExportRow) {
  if (isPickup(o)) return 'Pickup in Calgary';
  const a = o.shipping_address ?? {};
  return [a.city, a.province, a.country].filter((p) => p && String(p).trim()).join(', ');
}

/** An order's status in the words of the admin's Orders screen (its stage: order-stage.ts), not the database's codes. */
export function statusLabel(o: Parameters<typeof orderStage>[0] & StageFacts) {
  return orderStage(o, o).label;
}

function csvLine(o: ExportRow) {
  const money = [
    o.subtotal_cents,
    o.discount_cents,
    o.shipping_cents,
    o.tax_cents,
    o.total_cents,
    o.refunded_cents,
  ].map((c) => csvCell(dollars(c), { number: true }));
  return [
    csvCell(o.id, { number: true }),
    csvCell(shopDateTime(o.paid_at)),
    csvCell(statusLabel(o)),
    csvCell(fullName(o.shipping_address) || fullName(o.billing_address)),
    csvCell(destination(o)),
    csvCell(o.items),
    ...money,
    'CAD',
    csvCell(o.provider === 'square' ? 'Square' : o.provider === 'paypal' ? 'PayPal' : o.provider),
    csvCell(o.provider_payment_id),
    csvCell(o.carrier),
    csvCell(o.tracking_number),
    csvCell(shopDateTime(o.recorded_at)),
  ].join(',');
}

/** The owner's orders export for bookkeeping: a CSV of the orders paid in a period, written as it is read. */
@Injectable()
export class OrdersExportService {
  constructor(private readonly db: Db) {}

  /** Refuses a period that ends before it starts or is longer than MAX_DAYS, before anything is sent. */
  check(from: string, to: string) {
    const days = (Date.parse(to) - Date.parse(from)) / 86_400_000 + 1;
    if (days < 1) throw new AppError('The period ends before it starts.');
    if (days > MAX_DAYS) throw new AppError(`Export at most ${MAX_DAYS} days at a time.`);
  }

  /**
   * The CSV as a stream, a piece at a time: a byte-order mark (so Excel reads the names and items as UTF-8), the header, then the
   * orders by order number, EXPORT_BATCH at a time. The first batch is read before this returns, so a database error there is an
   * ordinary error reply rather than a file with only the header.
   */
  async open(from: string, to: string): Promise<Readable> {
    const first = await this.batch(from, to, 0);
    return Readable.from(this.lines(from, to, first), { objectMode: false });
  }

  private batch(from: string, to: string, after: number) {
    return this.db.many<ExportRow>(EXPORT_BATCH_SQL, [from, to, after]);
  }

  private async *lines(from: string, to: string, first: ExportRow[]): AsyncGenerator<string> {
    yield `\ufeff${HEADER.join(',')}\r\n`;
    let rows = first;
    for (;;) {
      if (rows.length) yield rows.map((o) => `${csvLine(o)}\r\n`).join('');
      if (rows.length < EXPORT_BATCH) return;
      rows = await this.batch(from, to, rows[rows.length - 1].id);
    }
  }
}
