import { AppError } from '../common/errors.js';
import { paymentProviderTimeoutMs } from '../config/payments.config.js';

/**
 * A payment provider did not answer within PAYMENT_PROVIDER_TIMEOUT_SECONDS. The outcome of the call is unknown: a charge or refund may
 * still have gone through, so a caller must never treat this as a "no" (it is not a SquareRequestError, and carries no providerStatus).
 */
export class ProviderTimeoutError extends AppError {
  constructor(readonly provider: 'Square' | 'PayPal') {
    super(`${provider} did not answer in time.`, 504, 'PROVIDER_TIMEOUT');
  }
}

/** Statuses whose response may not carry a body (the Response constructor refuses one). */
const NO_BODY = new Set([101, 204, 205, 304]);

/**
 * `fetch` for Square and PayPal with a time limit covering the whole answer, body included: the body is read here, under the same
 * limit, so a caller never waits on a half-sent answer either. Running out of time throws ProviderTimeoutError; any other network
 * failure is thrown as it is (also an unknown outcome).
 */
export async function providerFetch(
  provider: 'Square' | 'PayPal',
  url: string,
  init: RequestInit,
): Promise<Response> {
  const signal = AbortSignal.timeout(paymentProviderTimeoutMs());
  try {
    const res = await fetch(url, { ...init, signal });
    const body = NO_BODY.has(res.status) ? null : await res.arrayBuffer();
    return new Response(body, { status: res.status, headers: res.headers });
  } catch (error) {
    if (signal.aborted) throw new ProviderTimeoutError(provider);
    throw error;
  }
}
