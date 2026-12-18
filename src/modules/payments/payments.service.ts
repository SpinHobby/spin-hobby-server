import { Injectable, Logger } from '@nestjs/common';
import type { AppUser } from '../auth/auth.service.js';
import type { QuoteInput } from '../orders/quote.service.js';
import { AppError } from '../../common/errors.js';
import { Db } from '../../database/db.service.js';
import type { OrderItemRow, OrderRow } from '../../database/rows.js';
import { OrdersService, type OrderDetails } from '../orders/orders.service.js';
import { PayPalClient } from '../../integrations/paypal/paypal.client.js';
import { isManualId } from '../catalog/manual-id.js';
import { SAMPLE_PREFIX } from '../sample/catalog.js';
import { SquareHttpClient } from '../../integrations/square/square-http.client.js';
import { squareLocationId } from '../../config/square.config.js';
import { testPaymentsActive } from './test-payments.js';
import { AnalyticsService } from '../analytics/analytics.service.js';
import type { VisitSource } from '../analytics/source.js';

export interface PaymentStarted {
  orderId: number;
  /** `test`: a local copy of the shop with no payment keys (see test-payments.ts). */
  provider: 'paypal' | 'square' | 'test';
  paypalOrderId?: string;
  amountCents?: number;
  currency?: 'CAD';
  idempotencyKey?: string;
}
export interface PaymentResult {
  orderId: number;
  status: string;
}

const alreadyPaid = (order: Pick<OrderRow, 'status'>) =>
  order.status === 'paid' || order.status === 'preorder_reserved';

/** Talks to PayPal and Square on behalf of an order; OrdersService records what happened. */
@Injectable()
export class PaymentsService {
  private readonly logger = new Logger(PaymentsService.name);

  constructor(
    private readonly db: Db,
    private readonly orders: OrdersService,
    private readonly paypal: PayPalClient,
    private readonly square: SquareHttpClient,
    private readonly analytics: AnalyticsService,
  ) {}

  /**
   * Creates the order (holding its stock) and prepares it for the store's active provider. `source` is where the shopper's
   * visit came from (the website sends it unless the browser asks not to be tracked), kept for the owner's source report.
   */
  async start(
    input: QuoteInput,
    details: OrderDetails,
    user: AppUser | null,
    source: VisitSource | null = null,
  ): Promise<PaymentStarted> {
    const created = await this.orders.createFromQuote(input, details, user);
    if ('changed' in created) {
      throw new AppError(
        'Your cart changed. Review the updated quote before checking out.',
        409,
        'CART_CHANGED',
        { quote: created.changed },
      );
    }
    const { order, quote } = created;
    // measurement only: a failure to save the source must never stop a shopper paying
    if (source)
      await this.analytics.recordOrderSource(order.id, source).catch((e: Error) => {
        this.logger.warn(`Could not save order ${order.id}'s visit source: ${e.message}`);
      });
    // a local copy with no payment keys: the order waits for a test payment instead of PayPal or Square
    if (testPaymentsActive(order.provider))
      return {
        orderId: order.id,
        provider: 'test',
        amountCents: quote.totalCents,
        currency: 'CAD',
      };
    if (order.provider === 'paypal') {
      try {
        const paypalOrderId = await this.paypal.createOrder(order.id, quote.totalCents);
        await this.db.exec('update public.orders set provider_metadata = $2 where id = $1', [
          order.id,
          JSON.stringify({ paypal_order_id: paypalOrderId }),
        ]);
        return { orderId: order.id, provider: 'paypal', paypalOrderId };
      } catch (error) {
        await this.db.exec("update public.orders set status = 'cancelled' where id = $1", [
          order.id,
        ]);
        throw error;
      }
    }
    return {
      orderId: order.id,
      provider: 'square',
      amountCents: quote.totalCents,
      currency: 'CAD',
      idempotencyKey: `spin-hobby-${order.id}`,
    };
  }

  async capturePayPal(paypalOrderId: string): Promise<PaymentResult> {
    const order = await this.db.one<OrderRow>(
      "select * from public.orders where provider = 'paypal' and provider_metadata ->> 'paypal_order_id' = $1",
      [paypalOrderId],
    );
    if (!order) throw new AppError('Checkout order not found.', 404);
    if (alreadyPaid(order)) return { orderId: order.id, status: order.status };
    await this.orders.assertCapturable(order);

    const result = await this.paypal.capture(paypalOrderId, order.id);
    if (result.status !== 'COMPLETED')
      throw new AppError('PayPal did not complete this payment.', 402);
    const captureId = result.purchase_units?.[0]?.payments?.captures?.[0]?.id;
    if (!captureId) throw new AppError('PayPal did not return a payment ID.', 502);
    const { status } = await this.orders.markPaid(
      order.id,
      captureId,
      result.links?.find((l: { rel?: string; href?: string }) => l.rel === 'self')?.href ?? null,
      { paypal_order_id: paypalOrderId, capture_id: captureId },
    );
    return { orderId: order.id, status };
  }

  async captureSquare(
    orderId: number,
    billingEmail: string,
    sourceId: string,
    verificationToken?: string,
  ): Promise<PaymentResult> {
    const locationId = squareLocationId();
    if (!locationId) throw new AppError('Square Payments is not configured.', 503);

    const order = await this.db.one<OrderRow>(
      "select * from public.orders where id = $1 and provider = 'square' and billing_email = $2",
      [orderId, billingEmail],
    );
    if (!order) throw new AppError('Checkout order not found.', 404);
    if (alreadyPaid(order)) return { orderId: order.id, status: order.status };
    await this.orders.assertCapturable(order);

    const squareOrderId =
      order.square_order_id ?? (await this.createSquareOrder(order, locationId));
    const payment = await this.square.request(
      '/v2/payments',
      {
        source_id: sourceId,
        idempotency_key: `spin-hobby-payment-${order.id}`,
        amount_money: { amount: order.total_cents, currency: 'CAD' },
        order_id: squareOrderId,
        location_id: locationId,
        buyer_email_address: order.billing_email,
        ...(verificationToken ? { verification_token: verificationToken } : {}),
      },
      `spin-hobby-payment-${order.id}`,
    );
    if (payment.payment?.status !== 'COMPLETED')
      throw new AppError('Square did not complete this payment.', 402);
    const { status } = await this.orders.markPaid(
      order.id,
      payment.payment.id,
      payment.payment.receipt_url ?? null,
      { square_order_id: squareOrderId, payment_id: payment.payment.id },
    );
    return { orderId: order.id, status };
  }

  /**
   * Completes an order with a test payment: as a real payment completes it (stock, status, the confirmation), with no money involved. Refused
   * (as if there were no such route) anywhere test payments are not active.
   */
  async captureTest(orderId: number, billingEmail: string): Promise<PaymentResult> {
    const order = await this.db.one<OrderRow>(
      'select * from public.orders where id = $1 and billing_email = $2',
      [orderId, billingEmail],
    );
    if (!order || !testPaymentsActive(order.provider)) throw new AppError('Route not found.', 404);
    if (alreadyPaid(order)) return { orderId: order.id, status: order.status };
    await this.orders.assertCapturable(order);
    const { status } = await this.orders.markPaid(order.id, `test-${order.id}`, null, {
      test: true,
    });
    return { orderId: order.id, status };
  }

  /** Mirrors our order into Square (so it shows in their dashboard and decrements their stock) and remembers its id. */
  private async createSquareOrder(order: OrderRow, locationId: string): Promise<string> {
    const lines = await this.db.many<OrderItemRow>(
      'select * from public.order_items where order_id = $1 order by id',
      [order.id],
    );
    const created = await this.square.request(
      '/v2/orders',
      {
        order: {
          location_id: locationId,
          reference_id: `spin-hobby-${order.id}`,
          line_items: lines.map((l) => ({
            // hand-entered products, and the local sample catalog (dev:local with Square sandbox keys), aren't in Square's
            // catalog: they go as plain named lines with their price
            ...(isManualId(l.square_item_id) || l.square_item_id.startsWith(SAMPLE_PREFIX)
              ? {}
              : { catalog_object_id: l.square_variation_id }),
            name: l.name,
            quantity: String(l.quantity),
            base_price_money: { amount: l.unit_price_cents, currency: 'CAD' },
          })),
          // the discount code's amount, so Square's order total matches what the shopper pays
          ...(order.discount_cents
            ? {
                discounts: [
                  {
                    uid: 'code',
                    name: `Code ${order.discount_code ?? ''}`.trim(),
                    amount_money: { amount: order.discount_cents, currency: 'CAD' },
                    scope: 'ORDER',
                  },
                ],
              }
            : {}),
          // Square requires a calculation phase on every service charge (MISSING_REQUIRED_PARAMETER without it). Shipping and
          // tax are flat amounts we already worked out, so they go on at the end: TOTAL_PHASE (never taxed again by Square).
          service_charges: [
            ...(order.shipping_cents
              ? [
                  {
                    name: 'Shipping',
                    amount_money: { amount: order.shipping_cents, currency: 'CAD' },
                    calculation_phase: 'TOTAL_PHASE',
                  },
                ]
              : []),
            ...(order.tax_cents
              ? [
                  {
                    name: 'Sales tax',
                    amount_money: { amount: order.tax_cents, currency: 'CAD' },
                    calculation_phase: 'TOTAL_PHASE',
                  },
                ]
              : []),
          ],
        },
        idempotency_key: `spin-hobby-order-${order.id}`,
      },
      `spin-hobby-order-${order.id}`,
    );
    const squareOrderId = created.order?.id as string | undefined;
    if (!squareOrderId) throw new AppError('Square did not return an order ID.', 502);
    await this.db.exec('update public.orders set square_order_id = $2 where id = $1', [
      order.id,
      squareOrderId,
    ]);
    return squareOrderId;
  }
}
