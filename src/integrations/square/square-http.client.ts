import { Injectable } from '@nestjs/common';
import { AppError } from '../../common/errors.js';
import { squareAccessToken, squareApiVersion, squareBaseUrl } from '../../config/square.config.js';
import type { ExternalJson } from '../../common/external-json.js';
import { providerFetch } from '../provider-fetch.js';

/**
 * Square answered with an error. Carries Square's HTTP status and its first error's category and code, so a caller can tell a
 * refused card (`PAYMENT_METHOD_ERROR`: no money moved) from a request whose outcome is unknown. Shoppers only see the message.
 */
export class SquareRequestError extends AppError {
  constructor(
    message: string,
    readonly httpStatus: number,
    readonly category: string | undefined,
    readonly squareCode: string | undefined,
  ) {
    super(message, 502);
  }
}

/**
 * Square's REST API over plain `fetch`, for everything checkout needs: payments, orders, refunds and the
 * catalog sync. (The cashier tool's catalog edits use the official SDK in `SquareCatalogClient` instead.)
 * Every call has a time limit (PAYMENT_PROVIDER_TIMEOUT_SECONDS; running out throws ProviderTimeoutError, an unknown outcome), and a
 * Square error becomes an `AppError` carrying Square's own message.
 */
@Injectable()
export class SquareHttpClient {
  /** A POST with a JSON body. */
  async request(path: string, payload: unknown, idempotencyKey?: string): Promise<ExternalJson> {
    return this.send('POST', path, payload, idempotencyKey);
  }

  /** A PUT with a JSON body (an update, such as UpdateOrder). */
  async put(path: string, payload: unknown, idempotencyKey?: string): Promise<ExternalJson> {
    return this.send('PUT', path, payload, idempotencyKey);
  }

  /** A GET (a lookup or a list); `path` carries any query string. */
  async get(path: string): Promise<ExternalJson> {
    return this.send('GET', path);
  }

  private async send(
    method: 'GET' | 'POST' | 'PUT',
    path: string,
    payload?: unknown,
    idempotencyKey?: string,
  ): Promise<ExternalJson> {
    const token = squareAccessToken();
    if (!token) throw new AppError('Square is not configured.', 503);
    const res = await providerFetch('Square', `${squareBaseUrl()}${path}`, {
      method,
      headers: {
        Authorization: `Bearer ${token}`,
        ...(method !== 'GET' ? { 'Content-Type': 'application/json' } : {}),
        ...(squareApiVersion() ? { 'Square-Version': squareApiVersion()! } : {}),
        ...(idempotencyKey ? { 'Idempotency-Key': idempotencyKey } : {}),
      },
      ...(method !== 'GET' ? { body: JSON.stringify(payload) } : {}),
    });
    const body = (await res.json().catch(() => ({}))) as ExternalJson;
    if (!res.ok)
      throw new SquareRequestError(
        body.errors?.[0]?.detail ?? 'Square rejected the request.',
        res.status,
        body.errors?.[0]?.category,
        body.errors?.[0]?.code,
      );
    return body;
  }
}
