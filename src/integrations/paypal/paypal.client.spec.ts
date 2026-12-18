import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { PayPalClient } from './paypal.client.js';
import { ProviderTimeoutError } from '../provider-fetch.js';

const SAVED = { ...process.env };
const fetchMock = vi.fn();
const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
/** A provider that never answers: the request only ends when its time limit aborts it. */
const hang = (_url: string, init: RequestInit) =>
  new Promise((_, reject) =>
    init.signal!.addEventListener('abort', () => reject(init.signal!.reason as Error)),
  );

beforeEach(() => {
  vi.stubGlobal('fetch', fetchMock);
  fetchMock.mockReset();
  process.env.PAYPAL_CLIENT_ID = 'pp-client';
  process.env.PAYPAL_CLIENT_SECRET = 'pp-secret';
  delete process.env.PAYPAL_ENV;
  process.env.PAYMENT_PROVIDER_TIMEOUT_SECONDS = '0.05';
});
afterEach(() => {
  vi.unstubAllGlobals();
  process.env = { ...SAVED };
});

describe('PayPalClient', () => {
  const client = new PayPalClient();

  it('gives up a capture PayPal does not answer, with a timeout rather than a refusal', async () => {
    fetchMock.mockImplementation((url: string, init: RequestInit) =>
      url.endsWith('/v1/oauth2/token') ? json({ access_token: 'tok' }) : hang(url, init),
    );
    const error = await client.capture('PP-1', 7).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(ProviderTimeoutError);
    expect(error).toMatchObject({ status: 504, message: 'PayPal did not answer in time.' });
    // a refund that times out carries no providerStatus, so it is never taken for PayPal's "no"
    expect((error as ProviderTimeoutError).extra).toBeUndefined();
  });

  it('gives up when the sign-in to PayPal itself does not answer', async () => {
    fetchMock.mockImplementation(hang);
    await expect(client.createOrder(7, 5000)).rejects.toBeInstanceOf(ProviderTimeoutError);
  });

  it('looks a checkout order up with a GET and the access token', async () => {
    fetchMock.mockImplementation((url: string) =>
      url.endsWith('/v1/oauth2/token')
        ? json({ access_token: 'tok' })
        : json({ id: 'PP-1', status: 'COMPLETED' }),
    );
    expect(await client.getOrder('PP-1')).toEqual({ id: 'PP-1', status: 'COMPLETED' });
    const [url, init] = fetchMock.mock.calls[1];
    expect(url).toBe('https://api-m.sandbox.paypal.com/v2/checkout/orders/PP-1');
    expect(init).toMatchObject({ method: 'GET', headers: { Authorization: 'Bearer tok' } });
    expect(init.signal).toBeInstanceOf(AbortSignal);
  });

  it("carries PayPal's status when a lookup is refused", async () => {
    fetchMock.mockImplementation((url: string) =>
      url.endsWith('/v1/oauth2/token') ? json({ access_token: 'tok' }) : json({}, 404),
    );
    await expect(client.getOrder('PP-404')).rejects.toMatchObject({
      status: 502,
      extra: { providerStatus: 404 },
    });
  });
});
