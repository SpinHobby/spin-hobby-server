import { Injectable, Logger } from '@nestjs/common';
import type { AppUser } from '../auth/auth.service.js';
import type { QuoteInput } from '../orders/quote.service.js';
import { AppError, errorText } from '../../common/errors.js';
import { Db } from '../../database/db.service.js';
import type { OrderItemRow, OrderRow } from '../../database/rows.js';
import {
  OrdersService,
  type ChargeAtProvider,
  type OrderDetails,
} from '../orders/orders.service.js';
import { PayPalClient } from '../../integrations/paypal/paypal.client.js';
import { paypalCaptureRefused, paypalResultRefused } from './paypal-refusal.js';
import { PaymentRecoveryService } from './payment-recovery.service.js';
import { SquareOrderCloser } from './square-order-closer.service.js';
import { isManualId } from '../catalog/manual-id.js';
import { SAMPLE_PREFIX } from '../sample/catalog.js';
import {
  SquareHttpClient,
  SquareRequestError,
} from '../../integrations/square/square-http.client.js';
import { squareLocationId } from '../../config/square.config.js';
import { testPaymentsActive } from './test-payments.js';
import { AnalyticsService } from '../analytics/analytics.service.js';
import { ProviderTimeoutError } from '../../integrations/provider-fetch.js';
import { squareListSettledMs } from '../../config/payments.config.js';
import { squareRefusalIsFinal, squareRefusedForCertain } from './square-answers.js';
import { CHARGE_UNSURE, UNSURE_SINCE, everyAttemptRefused } from '../orders/unsure-charge.js';
import { OWN_CHECKING_MESSAGE } from '../orders/own-hold.js';
import { orderHoldMinutes } from '../../config/orders.config.js';
import type { VisitSource } from '../analytics/source.js';

export interface PaymentStarted {
  orderId: number;
  /** `test`: a local copy of the shop with no payment keys (see test-payments.ts). */
  provider: 'paypal' | 'square' | 'test';
  paypalOrderId?: string;
  amountCents?: number;
  currency?: 'CAD';
  idempotencyKey?: string;
  /** The proof that this checkout is the tab's own, sent back with the next quote and checkout (orders/own-hold.ts). */
  holdToken: string;
}
export interface PaymentResult {
  orderId: number;
  status: string;
}

const alreadyPaid = (order: Pick<OrderRow, 'status'>) =>
  order.status === 'paid' || order.status === 'preorder_reserved';

/**
 * Square refused the card itself (declined, wrong CVV, insufficient funds): its category for these is PAYMENT_METHOD_ERROR, and no
 * money moved. Of anything else, only a final refusal of the request (squareRefusalIsFinal) says the same; a timeout, a 5xx or an
 * idempotency conflict leaves the outcome unknown, so the order must stay as it is.
 */
export const squareDeclined = (error: unknown) =>
  error instanceof SquareRequestError && error.category === 'PAYMENT_METHOD_ERROR';

/**
 * The charge ran out of time, so whether money moved is not known yet: the order keeps its hold, and PaymentRecoveryService asks the
 * provider every few minutes, recording the payment (the buyer's receipt goes out) or letting the order go. With no definite answer the
 * wait lasts until staff cancel it (unsure-charge.ts), so the text promises no time.
 */
const unconfirmed = (provider: 'Square' | 'PayPal') =>
  new AppError(
    `We couldn't confirm your payment in time. Please don't pay again yet: we're checking with ${provider}, which usually takes 5 to 10 minutes, but it can take longer. If it went through, we'll email your receipt. If it didn't, you haven't been charged and the item will be released.`,
    504,
    'PAYMENT_UNCONFIRMED',
  );

/**
 * The order's charge has been unsure (CHARGE_UNSURE) for longer than the hold ($2 minutes since its earliest unanswered attempt).
 * Before the unsure-charge rule the hold cancelled such an order, so no new attempt could reach the provider after it; it now stays
 * pending, and a new attempt days later would rely on the provider still remembering the payment key. It is refused instead, and
 * left to the payment check (or a person) to settle.
 */
const UNSURE_PAST_THE_HOLD = `select 1 from public.orders o
  where o.id = $1 and ${CHARGE_UNSURE} and ${UNSURE_SINCE} < now() - make_interval(mins => $2::int)`;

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
    private readonly recovery: PaymentRecoveryService,
    private readonly squareOrders: SquareOrderCloser,
  ) {}

  /**
   * For a retry whose stock no longer fits (OrdersService.assertCapturable): does the provider already hold this order's money?
   * Square's payment list can lag behind a charge it is still working on (an attempt that timed out moments ago), so its "no payment"
   * is only taken as certain once the attempt is squareListSettledMs() old (payments.config.ts), or when Square refused that attempt
   * for certain, it and every earlier attempt of the order (noteAnsweredFailure, squareRefusedForCertain, everyAttemptRefused); before
   * that the order keeps its hold. PayPal's answer is a lookup of the order itself, not a list.
   */
  private askProvider(order: OrderRow) {
    return async (): Promise<ChargeAtProvider> => {
      const answer = await this.recovery.chargeAtProvider(order);
      if (answer !== 'none' || order.provider !== 'square') return answer;
      const meta = order.provider_metadata ?? {};
      const startedAt = meta.capture_started_at;
      if (everyAttemptRefused(meta)) return 'none';
      const age = Date.now() - new Date(String(startedAt)).getTime();
      return age >= squareListSettledMs() ? 'none' : 'unknown';
    };
  }

  /** Refuses a new attempt to charge an order whose charge has been unsure for longer than the hold (UNSURE_PAST_THE_HOLD). */
  private async refuseLongUnsure(order: OrderRow) {
    if (await this.db.one(UNSURE_PAST_THE_HOLD, [order.id, orderHoldMinutes()]))
      throw new AppError(OWN_CHECKING_MESSAGE, 504, 'PAYMENT_UNCONFIRMED');
  }

  /**
   * When Square took the payment a repeated attempt was answered with (null for PayPal, whose payments carry no such date here). That
   * answer is the provider's first one, given back by the payment key, and the money may have been returned there since, so it is recorded
   * only if it still stands (PaymentRecoveryService.paymentNow). Otherwise, or when that can't be asked, the buyer is told it is still
   * being checked: the payment check records it, or a person settles it.
   */
  private async takenAtFirst(order: OrderRow, paymentId: string): Promise<string | null> {
    const now = await this.recovery.paymentNow(order, paymentId).catch((e: unknown) => {
      this.logger.warn(`Order #${order.id}: could not look its payment up: ${errorText(e)}`);
      return null;
    });
    if (now?.kind !== 'paid') throw unconfirmed(order.provider === 'paypal' ? 'PayPal' : 'Square');
    return now.takenAt;
  }

  /**
   * PayPal definitely refused the capture (a declined funding source, a refused transaction, a capture DECLINED or FAILED, an order it
   * never completed): no money moved, so the order is cancelled at once, its item and code use are freed, and the buyer can pay again
   * (a new checkout). Never for an unknown outcome (a timeout, a network error, a 5xx): that order keeps its hold for the payment check.
   */
  private async refusedByPayPal(orderId: number, data: Record<string, unknown>): Promise<never> {
    await this.orders.releaseFailedCapture(orderId, data);
    throw new AppError(
      'PayPal declined this payment. You have not been charged. You can try again with another card or another way to pay.',
      402,
      'PAYMENT_DECLINED',
    );
  }

  /**
   * Creates the order (holding its stock) and prepares it for the store's active provider. `source` is where the shopper's
   * visit came from (the website sends it unless the browser asks not to be tracked), kept for the owner's source report.
   */
  async start(
    input: QuoteInput,
    details: OrderDetails,
    user: AppUser | null,
    source: VisitSource | null = null,
    holdToken: string | null = null,
  ): Promise<PaymentStarted> {
    const created = await this.orders.createFromQuote(input, details, user, holdToken);
    if ('changed' in created) {
      throw new AppError(
        'Your cart changed. Review the updated quote before checking out.',
        409,
        'CART_CHANGED',
        { quote: created.changed },
      );
    }
    const { order, quote } = created;
    const proof = { holdToken: created.holdToken };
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
        ...proof,
      };
    if (order.provider === 'paypal') {
      try {
        const paypalOrderId = await this.paypal.createOrder(order.id, quote.totalCents);
        // added to what the order holds already (the hash of its proof), never in place of it
        await this.db.exec(
          'update public.orders set provider_metadata = provider_metadata || $2::jsonb where id = $1',
          [order.id, JSON.stringify({ paypal_order_id: paypalOrderId })],
        );
        return { orderId: order.id, provider: 'paypal', paypalOrderId, ...proof };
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
      ...proof,
    };
  }

  async capturePayPal(paypalOrderId: string): Promise<PaymentResult> {
    const order = await this.db.one<OrderRow>(
      "select * from public.orders where provider = 'paypal' and provider_metadata ->> 'paypal_order_id' = $1",
      [paypalOrderId],
    );
    if (!order) throw new AppError('Checkout order not found.', 404);
    if (alreadyPaid(order)) return { orderId: order.id, status: order.status };
    await this.refuseLongUnsure(order);
    await this.orders.assertCapturable(order, this.askProvider(order));
    const { again } = await this.orders.beginCapture(order.id);

    // PayPal-Request-Id spin-hobby-capture-{orderId}: a retried capture returns the first one, never a second charge.
    let result;
    try {
      result = await this.paypal.capture(paypalOrderId, order.id);
    } catch (error) {
      if (error instanceof ProviderTimeoutError) throw unconfirmed('PayPal');
      const issue = paypalCaptureRefused(error);
      if (issue) await this.refusedByPayPal(order.id, { paypal_issue: issue });
      throw error;
    }
    const refused = paypalResultRefused(result);
    if (refused) await this.refusedByPayPal(order.id, { paypal_status: refused });
    if (result.status !== 'COMPLETED')
      throw new AppError('PayPal did not complete this payment.', 402);
    const captureId = result.purchase_units?.[0]?.payments?.captures?.[0]?.id;
    if (!captureId) throw new AppError('PayPal did not return a payment ID.', 502);
    const { status } = await this.orders.markPaid(
      order.id,
      captureId,
      result.links?.find((l: { rel?: string; href?: string }) => l.rel === 'self')?.href ?? null,
      { paypal_order_id: paypalOrderId, capture_id: captureId },
      again ? await this.takenAtFirst(order, captureId) : null,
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
    await this.refuseLongUnsure(order);
    await this.orders.assertCapturable(order, this.askProvider(order));

    // Square's order comes first, before the charge is marked as started: if this call fails, no payment was asked for by this
    // request, so the order is freed and the buyer can simply check out again; unless another request for the same order (a double
    // press) has started its charge meanwhile, in which case releaseBeforeCapture leaves it alone.
    let squareOrderId: string;
    try {
      squareOrderId = order.square_order_id ?? (await this.createSquareOrder(order, locationId));
    } catch (error) {
      await this.orders.releaseBeforeCapture(order.id, { reason: 'square_order_failed' });
      throw error;
    }
    const { startedAt, again, first } = await this.orders.beginCapture(order.id);
    // Double charges are impossible because one order has exactly one payment key, spin-hobby-payment-{orderId}, whatever happens:
    //  - a retry of the same order (a double click, a timeout tried again) returns Square's first answer instead of charging again;
    //  - a declined order is cancelled below, so trying again means a new checkout, a new order and so a new key; the old order can
    //    no longer be charged (assertCapturable and beginCapture refuse it);
    //  - an order whose outcome is unknown stays pending and marked as charging, so no new checkout by the same buyer cancels it,
    //    and a payment that lands for it later is recorded once (markPaid only moves a pending or cancelled order).
    const key = `spin-hobby-payment-${order.id}`;
    let payment;
    try {
      payment = await this.square.request(
        '/v2/payments',
        {
          source_id: sourceId,
          idempotency_key: key,
          amount_money: { amount: order.total_cents, currency: 'CAD' },
          order_id: squareOrderId,
          location_id: locationId,
          buyer_email_address: order.billing_email,
          ...(verificationToken ? { verification_token: verificationToken } : {}),
        },
        key,
      );
    } catch (error) {
      if (error instanceof ProviderTimeoutError) throw unconfirmed('Square');
      if (!squareDeclined(error)) {
        // Square refused this attempt for certain (a final 4xx): no payment was made by it. A 5xx, a conflict (409), a rate limit
        // (429) or a lost connection proves nothing, so the order keeps the full wait before an empty payment list is believed.
        if (squareRefusedForCertain(error)) {
          await this.orders.noteAnsweredFailure(order.id, startedAt).catch((e: unknown) => {
            this.logger.warn(`Order #${order.id}: could not note Square's answer: ${errorText(e)}`);
          });
          // This refusal speaks for this attempt only: with an earlier one (not `first`: a final refusal would have let the order go),
          // or a newer one started since (ifCaptureStartedAt), money may still move for the order, so it keeps its hold and the buyer
          // is not told otherwise.
          // Letting go also ends the payment check's look at the order, so it takes the stricter rule (squareRefusalIsFinal).
          if (
            first &&
            squareRefusalIsFinal(error) &&
            (await this.orders.releaseFailedCapture(
              order.id,
              { square_code: (error as SquareRequestError).squareCode ?? null },
              { ifCaptureStartedAt: startedAt },
            ))
          ) {
            this.squareOrders.closeLater(order.id);
            // nothing else would tell the shop of a setup fault that makes Square refuse every charge; its text may repeat the email sent
            const refusal = error as SquareRequestError;
            this.logger.warn(
              `Order #${order.id}: Square refused the charge (HTTP ${refusal.httpStatus}, ${refusal.squareCategories.join(', ')}, ${refusal.squareCodes.join(', ')}): ${refusal.message.replace(/\S+@\S+/g, '(email)')}`,
            );
            throw new AppError(
              'The payment could not be taken. You have not been charged. You can try again or use another card. If it happens again, please contact us.',
              402,
              'PAYMENT_DECLINED',
            );
          }
        }
        throw error;
      }
      const declined = error as SquareRequestError;
      if (
        await this.orders.releaseFailedCapture(order.id, {
          square_code: declined.squareCode ?? null,
        })
      )
        this.squareOrders.closeLater(order.id);
      // Square's own text ("Authorization error: 'GENERIC_DECLINE'") is for the logs, not the shopper
      throw new AppError(
        'Your card was declined. You have not been charged. You can try again or use another card.',
        402,
        'PAYMENT_DECLINED',
      );
    }
    const paymentStatus = payment.payment?.status;
    if (paymentStatus !== 'COMPLETED') {
      // FAILED or CANCELED is final (no money moved); APPROVED or PENDING may still complete, so that order is left as it is
      if (
        (paymentStatus === 'FAILED' || paymentStatus === 'CANCELED') &&
        (await this.orders.releaseFailedCapture(order.id, { square_status: paymentStatus }))
      )
        this.squareOrders.closeLater(order.id);
      throw new AppError('Square did not complete this payment.', 402);
    }
    const { status } = await this.orders.markPaid(
      order.id,
      payment.payment.id,
      payment.payment.receipt_url ?? null,
      { square_order_id: squareOrderId, payment_id: payment.payment.id },
      again ? await this.takenAtFirst(order, payment.payment.id) : null,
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
    // no money ever moves for a test payment, so an earlier attempt holds none
    await this.orders.assertCapturable(order, () => Promise.resolve('none'));
    await this.orders.beginCapture(order.id);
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
