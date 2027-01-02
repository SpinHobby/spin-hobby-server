import { randomUUID } from 'node:crypto';
import { createServer, type IncomingMessage } from 'node:http';
import type { AddressInfo } from 'node:net';

/**
 * A local stand-in for Square's and PayPal's sandboxes, for `npm run payments:sandbox` (test/e2e/payments-sandbox.e2e-spec.ts): enough of
 * both to take, decline and refund payments the way their documentation says. It proves the script, never the providers.
 */
export interface StandInQuirks {
  /** Square refuses a charge below this many cents. */
  squareMinimum?: number;
  /** Square drops the connection on this card token. */
  squareDropsOn?: string;
  /** Another answer when a Square order or payment is looked up (`order` is the order it belongs to); undefined for the usual one. */
  squareLookup?: (kind: string, held: any, order: any) => Answer | undefined;
  /** What Square says the location sells in. */
  currency?: string;
  /** PayPal never sees the buyer approve. */
  neverApproved?: boolean;
}

interface Answer {
  status: number;
  body: unknown;
}
const ok = (body: unknown): Answer => ({ status: 200, body });
const squareError = (status: number, category: string, code: string): Answer => ({
  status,
  body: { errors: [{ category, code, detail: `Stand-in: ${code}` }] },
});
const paypalError = (status: number, issue: string): Answer => ({
  status,
  body: { name: 'UNPROCESSABLE_ENTITY', details: [{ issue }] },
});
const REFUSED_CARDS: Record<string, string> = {
  'cnon:card-nonce-declined': 'GENERIC_DECLINE',
  'cnon:card-nonce-rejected-cvv': 'CVV_FAILURE',
  'cnon:card-nonce-rejected-postalcode': 'ADDRESS_VERIFICATION_FAILURE',
};

const short = () => randomUUID().slice(0, 8);
const cents = (amount: { value: string }) => Math.round(Number(amount.value) * 100);

async function bodyOf(req: IncomingMessage) {
  const chunks: Buffer[] = [];
  for await (const chunk of req) chunks.push(chunk as Buffer);
  try {
    return JSON.parse(Buffer.concat(chunks).toString('utf8'));
  } catch {
    return {};
  }
}

export async function startProviderStandIn(quirks: StandInQuirks = {}) {
  const requests: {
    method: string;
    path: string;
    body: any;
    headers: IncomingMessage['headers'];
  }[] = [];
  /** The first answer to each idempotency key, given again to a repeat. */
  const answered = new Map<string, Answer>();
  const orders = new Map<string, any>();
  const payments = new Map<string, any>();
  const refunds = new Map<string, any>();
  const paypalOrders = new Map<string, any>();

  const once = (key: string, make: () => Answer) => {
    const first = answered.get(key);
    if (first) return first;
    const answer = make();
    answered.set(key, answer);
    return answer;
  };

  function createSquareOrder({ order }: any): Answer {
    const sum = (list: any[] | undefined, of: (x: any) => number) =>
      (list ?? []).reduce((total: number, x) => total + of(x), 0);
    const discount = sum(order.discounts, (d) => d.amount_money.amount);
    const total =
      sum(order.line_items, (l) => l.base_price_money.amount * Number(l.quantity)) -
      discount +
      sum(order.service_charges, (s) => s.amount_money.amount);
    const held = {
      ...order,
      id: `SQ-${short()}`,
      state: 'OPEN',
      version: 1,
      total_money: { amount: total, currency: 'CAD' },
      total_discount_money: { amount: discount, currency: 'CAD' },
    };
    orders.set(held.id, held);
    return ok({ order: held });
  }

  function pay(body: any): Answer {
    const order = orders.get(body.order_id);
    const amount = body.amount_money.amount;
    if (!order || amount !== order.total_money.amount)
      return squareError(400, 'INVALID_REQUEST_ERROR', 'BAD_REQUEST');
    const refused = REFUSED_CARDS[body.source_id];
    if (refused) return squareError(400, 'PAYMENT_METHOD_ERROR', refused);
    if (amount < (quirks.squareMinimum ?? 1))
      return squareError(400, 'INVALID_REQUEST_ERROR', 'AMOUNT_TOO_LOW');
    const payment = {
      id: `PAY-${short()}`,
      status: 'COMPLETED',
      order_id: order.id,
      amount_money: body.amount_money,
      created_at: new Date().toISOString(),
      receipt_url: 'https://squareupsandbox.com/receipt/stand-in',
    };
    payments.set(payment.id, payment);
    Object.assign(order, { state: 'COMPLETED', tenders: [{ id: payment.id }] });
    return ok({ payment });
  }

  /** As Square does: accepted first (PENDING), finished by the time it is looked up. */
  function refundCard(body: any): Answer {
    const payment = payments.get(body.payment_id);
    const before = payment?.refunded_money?.amount ?? 0;
    const amount = body.amount_money.amount;
    if (!payment || before + amount > payment.amount_money.amount)
      return squareError(400, 'REFUND_ERROR', 'REFUND_AMOUNT_INVALID');
    payment.refunded_money = { amount: before + amount, currency: 'CAD' };
    const refund = { id: `REF-${short()}`, status: 'PENDING', amount_money: body.amount_money };
    refunds.set(refund.id, { ...refund, status: 'COMPLETED' });
    return ok({ refund });
  }

  function square(method: string, path: string, body: any): Answer {
    const [, , kind, id] = path.split('/');
    const missing = squareError(404, 'INVALID_REQUEST_ERROR', 'NOT_FOUND');
    if (kind === 'locations')
      return ok({ location: { id, status: 'ACTIVE', currency: quirks.currency ?? 'CAD' } });
    if (method === 'POST') {
      const make = { orders: createSquareOrder, payments: pay, refunds: refundCard }[kind];
      return make && !id ? once(`${kind}:${body.idempotency_key}`, () => make(body)) : missing;
    }
    const held = { orders, payments, refunds }[kind]?.get(id);
    if (!held) return missing;
    if (method === 'PUT') {
      if (body.order?.version !== held.version || held.state !== 'OPEN')
        return squareError(400, 'INVALID_REQUEST_ERROR', 'VERSION_MISMATCH');
      Object.assign(held, { state: body.order.state, version: held.version + 1 });
    }
    const other = quirks.squareLookup?.(kind, held, orders.get(held.order_id ?? held.id));
    return other ?? ok({ [kind.slice(0, -1)]: held });
  }

  function createPayPalOrder(body: any): Answer {
    const order = {
      id: `PP-${short()}`,
      status: 'CREATED',
      purchase_units: body.purchase_units,
      looks: 0,
    };
    paypalOrders.set(order.id, order);
    return ok(order);
  }

  function capture(order: any): Answer {
    if (order.status !== 'APPROVED') return paypalError(422, 'ORDER_NOT_APPROVED');
    order.status = 'COMPLETED';
    const made = {
      id: `CAP-${short()}`,
      status: 'COMPLETED',
      amount: order.purchase_units[0].amount,
    };
    order.purchase_units[0].payments = { captures: [made] };
    return ok(order);
  }

  function refundCapture(captureId: string, body: any): Answer {
    const order = [...paypalOrders.values()].find(
      (o) => o.purchase_units[0].payments?.captures[0].id === captureId,
    );
    if (!order) return paypalError(404, 'INVALID_RESOURCE_ID');
    const held = order.purchase_units[0].payments.captures[0];
    held.refunded = (held.refunded ?? 0) + cents(body.amount);
    held.status = held.refunded >= cents(held.amount) ? 'REFUNDED' : 'PARTIALLY_REFUNDED';
    return ok({ id: `PPR-${short()}`, status: 'COMPLETED' });
  }

  function paypal(method: string, path: string, body: any, headers: IncomingMessage['headers']) {
    if (path === '/v1/oauth2/token') return ok({ access_token: 'stand-in-token' });
    const key = String(headers['paypal-request-id']);
    if (path === '/v2/checkout/orders') return once(key, () => createPayPalOrder(body));
    const refund = /^\/v2\/payments\/captures\/([^/]+)\/refund$/.exec(path);
    if (refund) return once(key, () => refundCapture(refund[1], body));
    const [, id, action] = /^\/v2\/checkout\/orders\/([^/]+)(\/capture)?$/.exec(path) ?? [];
    const order = paypalOrders.get(id);
    if (!order) return paypalError(404, 'INVALID_RESOURCE_ID');
    if (action) {
      const mock = headers['paypal-mock-response'];
      if (mock) return paypalError(422, JSON.parse(String(mock)).mock_application_codes);
      return capture(order);
    }
    // the "buyer" approves between the second and the third look
    order.looks += 1;
    if (order.looks > 2 && order.status === 'CREATED' && !quirks.neverApproved)
      order.status = 'APPROVED';
    return ok(order);
  }

  const server = createServer((req, res) => {
    void (async () => {
      const [, provider, rest] = /^\/(square|paypal)(\/[^?]*)/.exec(req.url ?? '') ?? [];
      const body = await bodyOf(req);
      const method = req.method ?? 'GET';
      requests.push({ method, path: `/${provider}${rest}`, body, headers: req.headers });
      if (quirks.squareDropsOn && body.source_id === quirks.squareDropsOn) {
        req.socket.destroy();
        return;
      }
      const answer =
        provider === 'square'
          ? square(method, rest, body)
          : paypal(method, rest, body, req.headers);
      res.writeHead(answer.status, { 'content-type': 'application/json' });
      res.end(JSON.stringify(answer.body));
    })();
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  return {
    url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    requests,
    payments,
    close: () =>
      new Promise<void>((resolve) => {
        server.close(() => resolve());
        server.closeAllConnections();
      }),
  };
}
