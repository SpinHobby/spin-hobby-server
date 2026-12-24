import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { OrdersService } from '../../src/modules/orders/orders.service.js';
import { PaymentRecoveryService } from '../../src/modules/payments/payment-recovery.service.js';
import { mockFetch, seedProduct, signUp } from '../support/harness.js';
import { address, startShop } from '../support/shop.js';

/*
 * Where the rules about an unsure charge meet: two unsure orders of one tab, a staff cancel followed by a second purchase and then the
 * first one's late payment, a retry refused long after the hold, and what each reader may see at every step. The rules one at a time
 * are in unsure-charge, unsure-settled, unanswered-staff and late-payment-truth. Square and Resend are faked; each product is used by
 * one test only.
 */
process.env.PAYMENT_RECOVERY_INTERVAL_MINUTES = '0'; // the payment check is run by hand here
const shop = await startShop();
afterAll(() => shop.close());
const { http, pglite, owner, staff } = shop;
const recovery = shop.app.get(PaymentRecoveryService);
const orders = shop.app.get(OrdersService);

const EMAIL = 'seam@example.com';
const unique = () => Math.random().toString(36).slice(2);
let n = 0;
const oneOff = async () => {
  const id = `SEAM${++n}`;
  await seedProduct(pglite, {
    id,
    name: `Seam ${id}`,
    category: 'Figures',
    priceCents: 5000,
    stock: 1,
  });
  return `${id}_V`;
};
/** How a buyer proves an order is theirs: the tab's token, or their account. */
type Who = { auth?: string; holdToken?: string };
const cart = (variationIds: string[]) => ({
  items: variationIds.map((variationId) => ({ variationId, quantity: 1 })),
  shippingMethod: 'standard',
  country: 'CA',
  province: 'AB',
});
const quote = async (variationIds: string[], { auth, holdToken }: Who = {}) => {
  const req = http.post('/cart/quote');
  if (auth) req.set('Authorization', auth);
  return (
    await req.send({ ...cart(variationIds), ...(holdToken ? { holdToken } : {}) }).expect(200)
  ).body;
};
const intent = async (variationId: string, { auth, holdToken }: Who) => {
  const req = http.post('/checkout/intent');
  if (auth) req.set('Authorization', auth);
  const res = await req
    .send({
      quote: cart([variationId]),
      email: EMAIL,
      billing: address,
      shipping: address,
      ...(holdToken ? { holdToken } : {}),
    })
    .expect(200);
  return res.body as { orderId: number; holdToken: string };
};
const pay = (orderId: number) =>
  http.post('/square/payments').send({ orderId, email: EMAIL, sourceId: 'cnon:card' });

const unavailable = () =>
  Response.json(
    { errors: [{ category: 'API_ERROR', code: 'SERVICE_UNAVAILABLE', detail: 'Down.' }] },
    { status: 503 },
  );
const completed = () => ({ payment: { id: `SQ-PAY-${unique()}`, status: 'COMPLETED' } });
/** Runs `during` with Square and Resend faked: `charge` answers a payment, `listed` is what the payment check finds. */
const withSquare = async <T>(
  { charge = unavailable, listed = [] }: { charge?: () => unknown; listed?: unknown[] },
  during: () => PromiseLike<T>,
): Promise<T> => {
  const mock = mockFetch({
    '/v2/orders': () => ({ order: { id: `SQ-ORDER-${unique()}`, version: 1 } }),
    '/v2/payments': (init) => (init?.method === 'GET' ? { payments: listed } : charge()),
    'api.resend.com': () => ({ id: `e-${unique()}` }),
  });
  try {
    return await during();
  } finally {
    mock.restore();
  }
};
/** A checkout whose charge got a Square 503: pending, its charge asked for, its answer lost. */
const unsureCharge = async (variationId: string, who: Who) => {
  const made = await intent(variationId, who);
  await withSquare({}, () => pay(made.orderId).expect(502));
  return made;
};
const row = async (id: number) =>
  (
    await pglite.query<any>(
      'select status, total_cents, square_order_id, provider_metadata from public.orders where id = $1',
      [id],
    )
  ).rows[0];
/** The clock moves on: the order was made, and its charge asked for, `minutes` ago. */
const chargedAgo = (id: number, minutes: number) =>
  pglite.query(
    `update public.orders set created_at = now() - make_interval(mins => $2::int),
       provider_metadata = jsonb_set(provider_metadata, '{capture_started_at}', to_jsonb(now() - make_interval(mins => $2::int)))
      where id = $1`,
    [id, minutes],
  );
/** The payment check runs, and Square lists the order's payment as completed (`paid`) or lists nothing. */
const paymentCheck = async (id: number, paid: boolean) => {
  const { total_cents, square_order_id } = await row(id);
  const payment = {
    id: `SQ-PAY-${unique()}`,
    status: 'COMPLETED',
    order_id: square_order_id,
    amount_money: { amount: Number(total_cents), currency: 'CAD' },
  };
  const found = await withSquare({ listed: paid ? [payment] : [] }, () => recovery.run());
  expect(found).toMatchObject(paid ? { recovered: 1 } : { released: 1 });
  expect((await row(id)).status).toBe(paid ? 'paid' : 'cancelled');
};
/** A guest proven by the tab's token (null until its first checkout hands one out), and a buyer proven by their account alone. */
const buyers = async () => [
  { name: 'guest', auth: undefined },
  { name: 'account', auth: (await signUp(pglite, `seam-${unique()}@example.com`)).auth },
];

beforeEach(() =>
  http
    .put('/admin/settings')
    .set('Authorization', owner.auth)
    .send({ payment_provider: 'square' })
    .expect(200),
);

describe('two unsure orders of one tab, A and B, settling one after the other', () => {
  const outcomes = [
    [true, true],
    [true, false],
    [false, true],
    [false, false],
  ];
  it.each(
    (['A', 'B'] as const).flatMap((first) =>
      outcomes.map(([aPaid, bPaid]) => ({ first, aPaid, bPaid })),
    ),
  )(
    '$first first (A paid: $aPaid, B paid: $bPaid): each is told of its own outcome, and the other is still being checked',
    async ({ first, aPaid, bPaid }) => {
      for (const { name, auth } of await buyers()) {
        const [itemA, itemB] = [await oneOff(), await oneOff()];
        const a = await unsureCharge(itemA, { auth });
        const b = await unsureCharge(itemB, { auth, holdToken: a.holdToken });
        expect(b.holdToken, name).toBe(a.holdToken); // one tab, one proof for both
        const proof: Who = auth ? { auth } : { holdToken: a.holdToken };
        const A = { item: itemA, id: a.orderId, paid: aPaid };
        const B = { item: itemB, id: b.orderId, paid: bPaid };
        const [settledFirst, settledLast] = first === 'A' ? [A, B] : [B, A];
        const checking = async (items: string[]) => {
          const q = await quote(items, proof);
          expect(q.paymentChecking, name).toContain("Please don't pay again yet");
          expect(q.paymentSettled, name).toBeNull();
        };
        const settled = async (items: string[], order: typeof A) => {
          const q = await quote(items, proof);
          expect(q.paymentChecking, name).toBeNull();
          expect(q.paymentSettled, name).toMatchObject({ orderId: order.id, paid: order.paid });
        };
        await checking([itemA, itemB]);

        await chargedAgo(settledFirst.id, 6);
        await paymentCheck(settledFirst.id, settledFirst.paid);
        await settled([settledFirst.item], settledFirst);
        await checking([settledLast.item]);
        await checking([itemA, itemB]); // one of the cart's payments may still arrive: no second charge

        await chargedAgo(settledLast.id, 6);
        await paymentCheck(settledLast.id, settledLast.paid);
        await settled([itemA], A);
        await settled([itemB], B);
        await settled([itemA, itemB], B); // about both: the later order answers, whichever settled last
      }
    },
  );
});

describe('staff cancel an unanswered payment, the buyer pays again, and then the first payment arrives', () => {
  it('never reports the late order as the outcome of the newer one, and keeps guarding another payment still being checked', async () => {
    for (const { name, auth } of await buyers()) {
      const [item, otherItem] = [await oneOff(), await oneOff()];
      const late = await unsureCharge(item, { auth });
      const other = await unsureCharge(otherItem, { auth, holdToken: late.holdToken });
      const proof: Who = auth ? { auth } : { holdToken: late.holdToken };
      await chargedAgo(late.orderId, 31);
      expect(await orders.cancelUnpaid(late.orderId, owner.id)).toEqual({ cancelled: true });
      // cancelled by a person while nobody knew: neither paid nor "you haven't been charged"
      const ended = await quote([item], proof);
      expect(ended.paymentChecking, name).toBeNull();
      expect(ended.paymentSettled, name).toBeNull();
      expect((await quote([otherItem], proof)).paymentChecking, name).not.toBeNull();

      const again = await intent(item, { auth, holdToken: late.holdToken });
      await withSquare({ charge: completed }, () => pay(again.orderId).expect(200));
      await paymentCheck(late.orderId, true);

      const { paymentSettled } = await quote([item], proof);
      // the tab's token still proves the newer order; an account match alone never reports a purchase its own answer already told of
      if (auth) expect(paymentSettled).toBeNull();
      else {
        expect(paymentSettled).toMatchObject({ orderId: again.orderId, paid: true });
        expect(paymentSettled).not.toHaveProperty('afterCancel');
      }
      expect((await quote([item, otherItem], proof)).paymentChecking, name).not.toBeNull();
      expect((await row(other.orderId)).status).toBe('pending');
      await chargedAgo(other.orderId, 6);
      await paymentCheck(other.orderId, false);
    }
  });
});

describe('a retry refused long after the hold', () => {
  it('says what the quote says, changes nothing about the order, and the first charge still settles it', async () => {
    const item = await oneOff();
    const { orderId, holdToken } = await unsureCharge(item, {});
    await chargedAgo(orderId, 31);
    const before = await row(orderId);
    const refused = await withSquare({ charge: completed }, () => pay(orderId).expect(504));
    const checking = await quote([item], { holdToken });
    expect(checking.paymentChecking).toContain("Please don't pay again yet");
    expect(refused.body).toMatchObject({
      success: false,
      code: 'PAYMENT_UNCONFIRMED',
      error: checking.paymentChecking,
    });
    expect(checking.paymentSettled).toBeNull();
    expect(await row(orderId)).toEqual(before);

    await paymentCheck(orderId, true);
    expect((await quote([item], { holdToken })).paymentSettled).toMatchObject({
      orderId,
      paid: true,
    });
  });
});

describe('who sees what while a payment is unanswered, cancelled by staff, and paid after the cancel', () => {
  it("shows the buyer none of the shop's own facts, nobody the proof's hash, and a stranger only whether the item can be had", async () => {
    const email = `seam-buyer-${unique()}@example.com`;
    const buyer = await signUp(pglite, email);
    const rival = await signUp(pglite, `seam-rival-${unique()}@example.com`);
    const item = await oneOff();
    const { orderId, holdToken } = await unsureCharge(item, { auth: buyer.auth });
    await pglite.query('update public.orders set billing_email = $2 where id = $1', [
      orderId,
      email,
    ]);
    const { hold_token_hash: hash } = (await row(orderId)).provider_metadata;
    expect(hash).toMatch(/^[0-9a-f]{64}$/);

    const get = (path: string, auth?: string) => {
      const req = http.get(path);
      return auth ? req.set('Authorization', auth) : req;
    };
    const ref = `order=${orderId}&email=${encodeURIComponent(email)}`;
    /** Every reader's answers now; returns what each stranger's quote says. */
    const look = async () => {
      const toBuyer = [
        await get(`/orders/lookup?${ref}`),
        await get(`/orders/confirmation?${ref}`),
        await get('/orders', buyer.auth),
        await get(`/orders/${orderId}`, buyer.auth),
      ].map((r) => r.text);
      for (const who of [{ auth: buyer.auth }, { holdToken }])
        toBuyer.push(JSON.stringify(await quote([item], who)));
      const toStaff = [
        await get('/admin/orders?view=all', staff.auth).expect(200),
        await get(`/admin/orders/${orderId}`, staff.auth).expect(200),
        await get(`/orders/${orderId}`, staff.auth).expect(200),
      ].map((r) => r.text);
      for (const text of toBuyer)
        expect(text).not.toMatch(
          /payment_unanswered|cancelled_unanswered|charge_unanswered|paid_after_cancel|also_paid|in_progress/,
        );
      for (const text of [...toBuyer, ...toStaff]) {
        expect(text).not.toContain('hold_token_hash');
        expect(text).not.toContain(hash);
      }
      const strangers = [];
      for (const who of [{}, { holdToken: 'D'.repeat(43) }, { auth: rival.auth }]) {
        const q = await quote([item], who);
        expect(q.paymentChecking).toBeNull();
        expect(q.paymentSettled).toBeNull();
        strangers.push(q.warnings.map((w: any) => w.message));
      }
      return strangers;
    };
    const soldOut = [`Seam ${item.replace('_V', '')} is sold out.`];

    expect(await look()).toEqual([soldOut, soldOut, soldOut]);
    await chargedAgo(orderId, 31);
    expect(await look()).toEqual([soldOut, soldOut, soldOut]);
    await orders.cancelUnpaid(orderId, owner.id);
    expect(await look()).toEqual([[], [], []]);
    await paymentCheck(orderId, true);
    expect(await look()).toEqual([soldOut, soldOut, soldOut]);
    // the answers above were about a real order in the last state: its buyer and staff each read it
    expect((await get(`/orders/${orderId}`, buyer.auth).expect(200)).body.order.id).toBe(orderId);
    expect(
      (await get(`/admin/orders/${orderId}`, staff.auth)).body.order.paid_after_cancel,
    ).toBeTruthy();
  });
});
