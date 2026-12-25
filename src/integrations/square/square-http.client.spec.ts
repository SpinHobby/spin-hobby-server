import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { SquareHttpClient, SquareRequestError } from './square-http.client.js';
import { ProviderTimeoutError } from '../provider-fetch.js';

const SAVED = { ...process.env };
const fetchMock = vi.fn();

beforeEach(() => {
  vi.stubGlobal('fetch', fetchMock);
  fetchMock.mockReset();
  process.env.SQUARE_ACCESS_TOKEN = 'sq-token';
  delete process.env.SQUARE_API_VERSION;
  delete process.env.SQUARE_ENV;
  delete process.env.SQUARE_ENVIRONMENT;
});
afterEach(() => {
  vi.unstubAllGlobals();
  process.env = { ...SAVED };
});

/** A provider that never answers: the request only ends when its time limit aborts it. */
const hang = (_url: string, init: RequestInit) =>
  new Promise((_, reject) =>
    init.signal!.addEventListener('abort', () => reject(init.signal!.reason as Error)),
  );

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

describe('SquareHttpClient', () => {
  const client = new SquareHttpClient();

  it('says Square is not configured (503) when there is no access token', async () => {
    delete process.env.SQUARE_ACCESS_TOKEN;
    await expect(client.request('/v2/payments', {})).rejects.toMatchObject({
      message: 'Square is not configured.',
      status: 503,
    });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('POSTs JSON to the sandbox host with the bearer token', async () => {
    fetchMock.mockResolvedValue(json({ payment: { id: 'P1' } }));
    const body = await client.request('/v2/payments', { amount: 5 });
    expect(body).toEqual({ payment: { id: 'P1' } });
    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toBe('https://connect.squareupsandbox.com/v2/payments');
    expect(init.method).toBe('POST');
    expect(init.headers).toEqual({
      Authorization: 'Bearer sq-token',
      'Content-Type': 'application/json',
    });
    expect(JSON.parse(init.body)).toEqual({ amount: 5 });
  });

  it('uses the production host, the pinned API version and the idempotency key when given', async () => {
    process.env.SQUARE_ENVIRONMENT = 'production';
    process.env.SQUARE_API_VERSION = '2025-01-01';
    fetchMock.mockResolvedValue(json({}));
    await client.request('/v2/orders', {}, 'key-1');
    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toBe('https://connect.squareup.com/v2/orders');
    expect(init.headers).toMatchObject({
      'Square-Version': '2025-01-01',
      'Idempotency-Key': 'key-1',
    });
  });

  it("turns a Square error into a 502 that carries Square's own message", async () => {
    fetchMock.mockResolvedValue(json({ errors: [{ detail: 'Card declined.' }] }, 402));
    await expect(client.request('/v2/payments', {})).rejects.toMatchObject({
      message: 'Card declined.',
      status: 502,
    });
  });

  it("keeps Square's status, error category and code so a declined card can be told apart", async () => {
    fetchMock.mockResolvedValue(
      json(
        {
          errors: [
            { category: 'PAYMENT_METHOD_ERROR', code: 'GENERIC_DECLINE', detail: 'Declined.' },
          ],
        },
        402,
      ),
    );
    await expect(client.request('/v2/payments', {})).rejects.toMatchObject({
      message: 'Declined.',
      status: 502,
      httpStatus: 402,
      category: 'PAYMENT_METHOD_ERROR',
      squareCode: 'GENERIC_DECLINE',
    });
  });

  it('keeps the category of every error, and shows an error that has none', async () => {
    fetchMock.mockResolvedValue(
      json(
        {
          errors: [
            { category: 'INVALID_REQUEST_ERROR', code: 'INVALID_VALUE' },
            { category: 'API_ERROR', code: 'INTERNAL_SERVER_ERROR' },
            { code: 'NEW_CODE' },
          ],
        },
        400,
      ),
    );
    await expect(client.request('/v2/payments', {})).rejects.toMatchObject({
      squareCodes: ['INVALID_VALUE', 'INTERNAL_SERVER_ERROR', 'NEW_CODE'],
      squareCategories: ['INVALID_REQUEST_ERROR', 'API_ERROR', undefined],
    });
  });

  it('has no categories for an answer with no error list', async () => {
    fetchMock.mockResolvedValue(new Response('<html>bad request</html>', { status: 400 }));
    await expect(client.request('/v2/payments', {})).rejects.toMatchObject({
      squareCategories: [],
    });
  });

  it('uses a generic message when Square gives no reason (even for a non-JSON reply)', async () => {
    fetchMock.mockResolvedValue(new Response('<html>bad gateway</html>', { status: 500 }));
    await expect(client.request('/v2/payments', {})).rejects.toMatchObject({
      message: 'Square rejected the request.',
      status: 502,
    });
  });

  it('gives up after PAYMENT_PROVIDER_TIMEOUT_SECONDS with a timeout (an unknown outcome), never a Square refusal', async () => {
    process.env.PAYMENT_PROVIDER_TIMEOUT_SECONDS = '0.05';
    fetchMock.mockImplementation(hang);
    const error = await client.request('/v2/payments', {}, 'key-1').catch((e: unknown) => e);
    expect(error).toBeInstanceOf(ProviderTimeoutError);
    expect(error).not.toBeInstanceOf(SquareRequestError);
    expect(error).toMatchObject({
      message: 'Square did not answer in time.',
      status: 504,
      code: 'PROVIDER_TIMEOUT',
    });
  });

  it('sends every call with a time limit, 20 seconds unless set', async () => {
    const timeout = vi.spyOn(AbortSignal, 'timeout');
    fetchMock.mockResolvedValue(json({}));
    await client.request('/v2/payments', {});
    expect(timeout).toHaveBeenCalledWith(20_000);
    expect(fetchMock.mock.calls[0][1].signal).toBeInstanceOf(AbortSignal);
    timeout.mockRestore();
  });

  it('passes a network failure through as it is (also an unknown outcome)', async () => {
    fetchMock.mockRejectedValue(new TypeError('fetch failed'));
    await expect(client.request('/v2/payments', {})).rejects.toThrow('fetch failed');
  });

  it('GETs a lookup with the token and no body', async () => {
    fetchMock.mockResolvedValue(json({ payments: [{ id: 'P1' }] }));
    expect(await client.get('/v2/payments?location_id=LOC1')).toEqual({ payments: [{ id: 'P1' }] });
    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toBe('https://connect.squareupsandbox.com/v2/payments?location_id=LOC1');
    expect(init.method).toBe('GET');
    expect(init.body).toBeUndefined();
    expect(init.headers).toEqual({ Authorization: 'Bearer sq-token' });
  });

  it('PUTs an update as JSON with its idempotency key', async () => {
    fetchMock.mockResolvedValue(json({ order: { id: 'O1', state: 'CANCELED' } }));
    const body = { order: { version: 2, state: 'CANCELED' }, idempotency_key: 'k1' };
    expect(await client.put('/v2/orders/O1', body, 'k1')).toEqual({
      order: { id: 'O1', state: 'CANCELED' },
    });
    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toBe('https://connect.squareupsandbox.com/v2/orders/O1');
    expect(init.method).toBe('PUT');
    expect(JSON.parse(init.body)).toEqual(body);
    expect(init.headers).toMatchObject({
      'Content-Type': 'application/json',
      'Idempotency-Key': 'k1',
    });
  });
});
