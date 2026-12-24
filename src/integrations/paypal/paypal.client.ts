import { Injectable } from '@nestjs/common';
import { AppError } from '../../common/errors.js';
import {
  paypalBaseUrl,
  paypalClientId,
  paypalClientSecret,
  paypalWebhookId,
} from '../../config/paypal.config.js';
import type { ExternalJson } from '../../common/external-json.js';
import { providerFetch } from '../provider-fetch.js';

const base = () => paypalBaseUrl();

/**
 * PayPal answered a capture with an error. Carries PayPal's HTTP status and its first detail's `issue` (INSTRUMENT_DECLINED,
 * TRANSACTION_REFUSED, ...), so the caller can tell a definite refusal from an answer whose outcome is unknown. Shoppers only see the
 * message.
 */
export class PayPalRequestError extends AppError {
  constructor(
    message: string,
    readonly httpStatus: number,
    readonly issue: string | undefined,
  ) {
    super(message, 502);
  }
}
const dollars = (cents: number) => (cents / 100).toFixed(2);

/**
 * PayPal's REST API. Every call has a time limit (PAYMENT_PROVIDER_TIMEOUT_SECONDS): running out throws ProviderTimeoutError, an
 * unknown outcome that callers never treat as a refusal.
 */
@Injectable()
export class PayPalClient {
  private async token() {
    const id = paypalClientId();
    const secret = paypalClientSecret();
    if (!id || !secret) throw new AppError('PayPal checkout is not configured.', 503);
    const res = await providerFetch('PayPal', `${base()}/v1/oauth2/token`, {
      method: 'POST',
      headers: {
        Authorization: `Basic ${Buffer.from(`${id}:${secret}`).toString('base64')}`,
        'Content-Type': 'application/x-www-form-urlencoded',
      },
      body: 'grant_type=client_credentials',
    });
    if (!res.ok) throw new AppError('PayPal authentication failed.', 502);
    return ((await res.json()) as { access_token: string }).access_token;
  }

  private async post(path: string, body: unknown, requestId: string) {
    return providerFetch('PayPal', `${base()}${path}`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${await this.token()}`,
        'Content-Type': 'application/json',
        'PayPal-Request-Id': requestId,
      },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
  }

  async createOrder(orderId: number, totalCents: number): Promise<string> {
    const res = await this.post(
      '/v2/checkout/orders',
      {
        intent: 'CAPTURE',
        purchase_units: [
          {
            reference_id: String(orderId),
            amount: { currency_code: 'CAD', value: dollars(totalCents) },
            description: `Spin Hobby order #${orderId}`,
          },
        ],
      },
      `spin-hobby-${orderId}`,
    );
    if (!res.ok) throw new AppError('PayPal could not create a checkout order.', 502);
    return ((await res.json()) as { id: string }).id;
  }

  async capture(paypalOrderId: string, orderId: number) {
    const res = await this.post(
      `/v2/checkout/orders/${encodeURIComponent(paypalOrderId)}/capture`,
      undefined,
      `spin-hobby-capture-${orderId}`,
    );
    if (!res.ok) {
      const body = (await res.json().catch(() => ({}))) as ExternalJson;
      throw new PayPalRequestError(
        'PayPal could not capture this payment.',
        res.status,
        body?.details?.[0]?.issue,
      );
    }
    return (await res.json()) as ExternalJson;
  }

  /**
   * Looks up a checkout order (status, and its captures under purchase_units[].payments). Used to learn what became of a capture
   * whose answer was lost; it never moves money.
   */
  async getOrder(paypalOrderId: string): Promise<ExternalJson> {
    const res = await providerFetch(
      'PayPal',
      `${base()}/v2/checkout/orders/${encodeURIComponent(paypalOrderId)}`,
      { method: 'GET', headers: { Authorization: `Bearer ${await this.token()}` } },
    );
    if (!res.ok)
      throw new AppError('PayPal could not look up this order.', 502, undefined, {
        providerStatus: res.status,
      });
    return (await res.json()) as ExternalJson;
  }

  /**
   * Refunds part or all of a capture. `requestId` names this one refund (the same id again returns PayPal's first answer, never a
   * second refund). Returns PayPal's refund: its `status` says whether the money went back (COMPLETED) or is still on its way
   * (PENDING). A refusal carries PayPal's HTTP status in `extra.providerStatus`, so the caller can tell a "no" (4xx) from an unknown
   * outcome.
   */
  async refund(captureId: string, amountCents: number, requestId: string): Promise<ExternalJson> {
    const res = await this.post(
      `/v2/payments/captures/${encodeURIComponent(captureId)}/refund`,
      { amount: { currency_code: 'CAD', value: dollars(amountCents) } },
      requestId,
    );
    if (!res.ok)
      throw new AppError('PayPal rejected the refund.', 502, undefined, {
        providerStatus: res.status,
      });
    return (await res.json()) as ExternalJson;
  }

  /** Looks up a refund PayPal accepted earlier (its `status` now). It never moves money. */
  async getRefund(refundId: string): Promise<ExternalJson> {
    const res = await providerFetch(
      'PayPal',
      `${base()}/v2/payments/refunds/${encodeURIComponent(refundId)}`,
      { method: 'GET', headers: { Authorization: `Bearer ${await this.token()}` } },
    );
    if (!res.ok)
      throw new AppError('PayPal could not look up this refund.', 502, undefined, {
        providerStatus: res.status,
      });
    return (await res.json()) as ExternalJson;
  }

  async verifyWebhook(
    headers: Record<string, string | undefined>,
    event: unknown,
  ): Promise<boolean> {
    const webhookId = paypalWebhookId();
    if (!webhookId || !paypalClientId() || !paypalClientSecret()) return false;
    const res = await this.post(
      '/v1/notifications/verify-webhook-signature',
      {
        auth_algo: headers['paypal-auth-algo'],
        cert_url: headers['paypal-cert-url'],
        transmission_id: headers['paypal-transmission-id'],
        transmission_sig: headers['paypal-transmission-sig'],
        transmission_time: headers['paypal-transmission-time'],
        webhook_id: webhookId,
        webhook_event: event,
      },
      `spin-hobby-webhook-${headers['paypal-transmission-id'] ?? Date.now()}`,
    );
    if (!res.ok) return false;
    return (
      ((await res.json()) as { verification_status?: string }).verification_status === 'SUCCESS'
    );
  }
}
