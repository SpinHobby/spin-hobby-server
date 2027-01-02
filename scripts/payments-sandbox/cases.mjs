// The cases of `npm run payments:sandbox`, in the order they run. Each one drives the shop's own HTTP routes, then compares the order, its
// history, the stock and what the provider holds with what is expected.
//
// Square's test card tokens (read on 2027-01-01): https://developer.squareup.com/docs/devtools/sandbox/payments
// Square's smallest card payment in Canada is $0.01: https://developer.squareup.com/docs/payment-minimums
// PayPal's simulated refusals: https://developer.paypal.com/negative-testing/request-headers
import { randomUUID } from 'node:crypto';
import { itemId, PRODUCTS, variationId } from './shop.mjs';

export const SQUARE_CARDS = {
  good: 'cnon:card-nonce-ok',
  declined: 'cnon:card-nonce-declined',
  wrongCvv: 'cnon:card-nonce-rejected-cvv',
  wrongPostalCode: 'cnon:card-nonce-rejected-postalcode',
};
const CODE = 'SANDBOX10';
const PART_REFUND_CENTS = 500;
/** Made up; example.com never receives mail, and email is off in this run anyway. */
const BUYER = 'sandbox.buyer@example.com';
const ADDRESS = {
  firstName: 'Sandbox',
  lastName: 'Buyer',
  address1: '10 Jasper Ave',
  city: 'Edmonton',
  province: 'AB',
  postalCode: 'T5J 0N3',
  country: 'CA',
  phone: '780-555-0100',
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const money = (cents) => `$${(cents / 100).toFixed(2)}`;
const seconds = (ms) => `${Math.round(ms / 1000)} seconds`;

/** The case can't be tried (an earlier one it needs did not work, nobody approved the payment...): not a difference. */
export class NotRun extends Error {}
/** The case can't go on: what it needs next did not happen. The differences found so far are reported. */
export class Stop extends Error {}

/** One case being run: what was compared, and the words to go with it. */
export class Trial {
  checks = [];
  notes = [];
  orders = [];

  constructor(env) {
    Object.assign(this, env); // shop, provider (the reader), memo, options, say
  }

  expect(what, expected, found) {
    const ok = JSON.stringify(found ?? null) === JSON.stringify(expected);
    this.checks.push({ what, expected, found: found ?? null, ok });
    return ok;
  }

  /** As expect, for something the rest of the case needs. */
  need(what, expected, found) {
    if (!this.expect(what, expected, found)) throw new Stop(what);
  }

  note(text) {
    this.notes.push(text);
  }
}

/** Prices a cart and starts its checkout, as the website does. */
async function checkOut(t, product, { code = null, pickup = false } = {}) {
  const quote = {
    items: [{ variationId: variationId(product), quantity: 1 }],
    shippingMethod: 'standard',
    country: 'CA',
    province: 'AB',
    ...(code ? { discountCode: code } : {}),
    ...(pickup ? { delivery: 'pickup' } : {}),
  };
  const stock = await t.shop.stock(product);
  const priced = await t.shop.http('POST', '/cart/quote', { ...quote, email: BUYER });
  t.need('the cart is priced', 200, priced.status);
  t.need('the cart has no warning', [], priced.body.warnings);
  const started = await t.shop.http('POST', '/checkout/intent', {
    quote,
    email: BUYER,
    billing: ADDRESS,
    shipping: ADDRESS,
  });
  t.need('the checkout starts', 200, started.status);
  const id = started.body.orderId;
  t.orders.push(id);
  return {
    id,
    product,
    stock,
    totalCents: priced.body.totalCents,
    quote: priced.body,
    paypalOrderId: started.body.paypalOrderId,
  };
}

const payByCard = (t, checkout, sourceId) =>
  t.shop.http('POST', '/square/payments', { orderId: checkout.id, email: BUYER, sourceId });

const types = async (t, id) => (await t.shop.events(id)).map((e) => e.event_type);

/** Compares the order, its history and the stock after a payment that went through. */
async function checkPaid(t, checkout) {
  const order = await t.shop.order(checkout.id);
  t.expect('the order is paid', 'paid', order.status);
  t.expect('the order keeps the payment id', true, !!order.provider_payment_id);
  t.expect("the order's history", ['created', 'paid'], await types(t, checkout.id));
  t.expect('the stock went down by one', checkout.stock - 1, await t.shop.stock(checkout.product));
  return order;
}

/** The same, at Square: one payment, for the amount the buyer saw. */
async function checkSquarePaid(t, checkout) {
  const order = await checkPaid(t, checkout);
  if (!order.square_order_id || !order.provider_payment_id)
    throw new Stop('the shop has no Square payment to look up');
  const { order: held } = await t.provider.square(
    `/v2/orders/${encodeURIComponent(order.square_order_id)}`,
  );
  t.expect("Square's order total", checkout.totalCents, held?.total_money?.amount);
  t.expect(
    "Square's order names the shop's order",
    `spin-hobby-${checkout.id}`,
    held?.reference_id,
  );
  t.expect("payments on Square's order", 1, held?.tenders?.length ?? 0);
  const { payment } = await t.provider.square(
    `/v2/payments/${encodeURIComponent(order.provider_payment_id)}`,
  );
  t.expect('the payment at Square', 'COMPLETED', payment?.status);
  t.expect('the amount charged', checkout.totalCents, payment?.amount_money?.amount);
  return held;
}

/** Pays a checkout with a card that must be refused, and compares everything that must be let go. */
async function refusedCard(t, sourceId, squareCode) {
  const checkout = await checkOut(t, 'figure');
  const answer = await payByCard(t, checkout, sourceId);
  t.expect(
    'the buyer is told the card was declined',
    [402, 'PAYMENT_DECLINED'],
    [answer.status, answer.body.code],
  );
  const order = await t.shop.order(checkout.id);
  t.expect('the order is cancelled', 'cancelled', order.status);
  const events = await t.shop.events(checkout.id);
  t.expect(
    "the order's history",
    ['created', 'payment_failed'],
    events.map((e) => e.event_type).slice(0, 2),
  );
  t.expect("Square's reason, as the order keeps it", squareCode, events[1]?.data?.square_code);
  t.expect('the stock did not move', checkout.stock, await t.shop.stock('figure'));
  return { checkout, order };
}

const squareOrderState = async (t, order) =>
  (await t.provider.square(`/v2/orders/${encodeURIComponent(order.square_order_id)}`)).order?.state;

/** Sends a refund or a cancel, and repeats the same request while the provider has accepted it but not finished it. */
async function refund(t, id, body, action = 'refund') {
  const request = { ...body, requestKey: randomUUID() };
  const from = Date.now();
  let waited = false;
  for (;;) {
    const answer = await t.shop.admin('POST', `/admin/orders/${id}/${action}`, request);
    if (answer.body.code !== 'REFUND_PENDING') {
      if (waited)
        t.note(`The refund was finished ${seconds(Date.now() - from)} after it was asked for.`);
      return answer;
    }
    if (!waited) t.note('The provider accepted the refund first and finished it later.');
    waited = true;
    if (Date.now() - from >= t.options.refundWaitMs) {
      t.note(`The refund was still not finished after ${seconds(Date.now() - from)}.`);
      return answer;
    }
    await sleep(t.options.pollMs);
  }
}

/** An order's history without the line that only says a refund was accepted before it was finished. */
const settledTypes = async (t, id) => (await types(t, id)).filter((e) => e !== 'refund_pending');

async function refundPart(t, paid) {
  const stock = await t.shop.stock(paid.product);
  const answer = await refund(t, paid.id, { amountCents: PART_REFUND_CENTS, restock: false });
  t.need('the refund is accepted', [200, null], [answer.status, answer.body.code ?? null]);
  t.expect('the amount refunded', PART_REFUND_CENTS, answer.body.refundedCents);
  t.expect('what is left', paid.totalCents - PART_REFUND_CENTS, answer.body.remainingCents);
  t.expect('the order stays paid', 'paid', (await t.shop.order(paid.id)).status);
  t.expect("the order's history", ['created', 'paid', 'refunded'], await settledTypes(t, paid.id));
  t.expect('the stock did not move', stock, await t.shop.stock(paid.product));
}

/** Everything that is left, with the item back on sale. */
async function refundRest(t, paid, { action = 'refund', before = [], refundedCents = 0 } = {}) {
  const stock = await t.shop.stock(paid.product);
  const answer = await refund(t, paid.id, { restock: true }, action);
  t.need('the refund is accepted', [200, null], [answer.status, answer.body.code ?? null]);
  t.expect('the amount refunded', paid.totalCents - refundedCents, answer.body.amountCents);
  t.expect(
    'everything is refunded',
    [paid.totalCents, 0],
    [answer.body.refundedCents, answer.body.remainingCents],
  );
  const order = await t.shop.order(paid.id);
  t.expect('the order is refunded', 'refunded', order.status);
  t.expect('the order is marked as back on sale', true, order.restocked);
  t.expect(
    "the order's history",
    [
      'created',
      'paid',
      ...before,
      'refunded',
      ...(action === 'cancel' ? ['cancelled'] : []),
      'restocked',
    ],
    await settledTypes(t, paid.id),
  );
  t.expect('the item is back in stock', stock + 1, await t.shop.stock(paid.product));
}

async function checkSquareRefunded(t, paid, cents) {
  const order = await t.shop.order(paid.id);
  const { payment } = await t.provider.square(
    `/v2/payments/${encodeURIComponent(order.provider_payment_id)}`,
  );
  t.expect('the amount refunded at Square', cents, payment?.refunded_money?.amount ?? 0);
}

const earlier = (t, name, what) => {
  const found = t.memo[name];
  if (!found) throw new NotRun(`needs ${what}, which did not work`);
  return found;
};

/** A paid order of exactly `cents`, picked up (no shipping). */
const smallCharge = (product, cents) => async (t) => {
  const checkout = await checkOut(t, product, { pickup: true });
  t.need('the total', cents, checkout.totalCents);
  const answer = await payByCard(t, checkout, SQUARE_CARDS.good);
  const taken = t.expect(`Square takes a charge of ${money(cents)}`, 200, answer.status);
  t.note(
    taken
      ? `Square does not refuse a charge of ${money(cents)}.`
      : `Square refused a charge of ${money(cents)}: its codes are under "Provider calls".`,
  );
  if (!taken) throw new Stop('the charge was refused');
  await checkSquarePaid(t, checkout);
};

export const SQUARE_CASES = [
  {
    id: 'square-good-card',
    title: 'A good card',
    async run(t) {
      const checkout = await checkOut(t, 'figure');
      const answer = await payByCard(t, checkout, SQUARE_CARDS.good);
      t.need('the payment is taken', [200, 'paid'], [answer.status, answer.body.status]);
      await checkSquarePaid(t, checkout);
      t.memo.card = checkout;
    },
  },
  {
    id: 'square-declined-then-good',
    title: 'A declined card, then a good one',
    async run(t) {
      const { order } = await refusedCard(t, SQUARE_CARDS.declined, 'GENERIC_DECLINE');
      t.expect(
        "Square's order stays open (SQUARE_CANCEL_DECLINED is off)",
        'OPEN',
        order.square_order_id ? await squareOrderState(t, order) : null,
      );
      const again = await checkOut(t, 'figure');
      const answer = await payByCard(t, again, SQUARE_CARDS.good);
      t.need('the second card is taken', [200, 'paid'], [answer.status, answer.body.status]);
      await checkSquarePaid(t, again);
    },
  },
  {
    id: 'square-wrong-cvv',
    title: 'A card with the wrong CVV',
    run: (t) => refusedCard(t, SQUARE_CARDS.wrongCvv, 'CVV_FAILURE'),
  },
  {
    id: 'square-wrong-postal-code',
    title: 'A card with the wrong postal code',
    run: (t) => refusedCard(t, SQUARE_CARDS.wrongPostalCode, 'ADDRESS_VERIFICATION_FAILURE'),
  },
  {
    id: 'square-charged-twice',
    title: 'The same order charged twice: one payment only',
    async run(t) {
      const checkout = await checkOut(t, 'figure');
      const both = await Promise.all([
        payByCard(t, checkout, SQUARE_CARDS.good),
        payByCard(t, checkout, SQUARE_CARDS.good),
      ]);
      t.note(
        `Two charges at the same moment were answered ${both.map((a) => [a.status, a.body.code].filter(Boolean).join(' ')).join(' and ')}.`,
      );
      t.expect(
        'at least one of the two is answered as paid',
        true,
        both.some((a) => a.status === 200),
      );
      const third = await payByCard(t, checkout, SQUARE_CARDS.good);
      t.expect(
        'a third one, later, is answered as paid',
        [200, 'paid'],
        [third.status, third.body.status],
      );
      await checkSquarePaid(t, checkout);
    },
  },
  {
    id: 'square-sale-price',
    title: 'A sale price at checkout',
    async run(t) {
      const sale = await t.shop.admin('POST', '/admin/sales', {
        name: 'Sandbox check',
        percentOff: 20,
        scope: 'products',
        productIds: [itemId('onSale')],
        startsAt: new Date(Date.now() - 60_000).toISOString(),
        endsAt: new Date(Date.now() + 6 * 3_600_000).toISOString(),
      });
      t.need('the sale is created', 200, sale.status);
      const checkout = await checkOut(t, 'onSale');
      t.expect(
        'the price in the cart',
        PRODUCTS.onSale.priceCents * 0.8,
        checkout.quote.lines[0]?.unitPriceCents,
      );
      const answer = await payByCard(t, checkout, SQUARE_CARDS.good);
      t.need('the payment is taken', [200, 'paid'], [answer.status, answer.body.status]);
      const held = await checkSquarePaid(t, checkout);
      t.expect(
        "the item's price on Square's order",
        PRODUCTS.onSale.priceCents * 0.8,
        held?.line_items?.[0]?.base_price_money?.amount,
      );
      t.memo.sale = checkout;
    },
  },
  {
    id: 'square-discount-code',
    title: 'A discount code',
    async run(t) {
      const code = await t.shop.admin('POST', '/admin/discounts', {
        code: CODE,
        kind: 'percent',
        value: 10,
      });
      t.need('the code is created', 200, code.status);
      const checkout = await checkOut(t, 'figure', { code: CODE });
      t.expect('the discount', PRODUCTS.figure.priceCents / 10, checkout.quote.discountCents);
      const answer = await payByCard(t, checkout, SQUARE_CARDS.good);
      t.need('the payment is taken', [200, 'paid'], [answer.status, answer.body.status]);
      const held = await checkSquarePaid(t, checkout);
      t.expect(
        "the discount on Square's order",
        PRODUCTS.figure.priceCents / 10,
        held?.total_discount_money?.amount,
      );
    },
  },
  {
    id: 'square-part-refund',
    title: 'A part refund',
    async run(t) {
      const paid = earlier(t, 'card', 'the good card payment');
      await refundPart(t, paid);
      await checkSquareRefunded(t, paid, PART_REFUND_CENTS);
    },
  },
  {
    id: 'square-full-refund',
    title: 'A full refund, with the item back on sale',
    async run(t) {
      const checkout = await checkOut(t, 'oneOff');
      const answer = await payByCard(t, checkout, SQUARE_CARDS.good);
      t.need('the payment is taken', [200, 'paid'], [answer.status, answer.body.status]);
      t.expect('the one-off is sold out', 0, await t.shop.stock('oneOff'));
      await refundRest(t, checkout);
      await checkSquareRefunded(t, checkout, checkout.totalCents);
    },
  },
  {
    id: 'square-cancel-paid',
    title: 'Cancel order on a paid order',
    async run(t) {
      const paid = earlier(t, 'sale', 'the sale-priced payment');
      await refundRest(t, paid, { action: 'cancel' });
      await checkSquareRefunded(t, paid, paid.totalCents);
    },
  },
  { id: 'square-one-cent', title: 'An order of 1 cent', run: smallCharge('cent', 1) },
  { id: 'square-one-dollar', title: 'An order of 1 dollar', run: smallCharge('dollar', 100) },
  {
    id: 'square-cancel-declined',
    title: "A declined card with SQUARE_CANCEL_DECLINED=true: Square's order is closed",
    cancelDeclined: true,
    async run(t) {
      const { checkout, order } = await refusedCard(t, SQUARE_CARDS.declined, 'GENERIC_DECLINE');
      const deadline = Date.now() + t.options.closeWaitMs;
      let events = await types(t, checkout.id);
      while (!events.includes('square_order_cancelled') && Date.now() < deadline) {
        await sleep(250);
        events = await types(t, checkout.id);
      }
      t.expect(
        'the shop notes that it closed the Square order',
        ['created', 'payment_failed', 'square_order_cancelled'],
        events,
      );
      t.expect(
        "the state of Square's order",
        'CANCELED',
        order.square_order_id ? await squareOrderState(t, order) : null,
      );
    },
  },
];

const lookUpPayPal = (t, checkout) =>
  t.provider.paypal(`/v2/checkout/orders/${encodeURIComponent(checkout.paypalOrderId)}`);
const captureAt = (order) => order?.purchase_units?.[0]?.payments?.captures?.[0];

async function startPayPal(t) {
  const checkout = await checkOut(t, 'figure');
  t.need('PayPal gives an order id', true, !!checkout.paypalOrderId);
  return checkout;
}

/** A capture PayPal refuses: the buyer is told, and everything is let go. */
async function refusedCapture(t, checkout, issue) {
  const answer = await t.shop.http('POST', '/paypal/capture', {
    paypalOrderId: checkout.paypalOrderId,
  });
  t.expect('the capture is refused', [402, 'PAYMENT_DECLINED'], [answer.status, answer.body.code]);
  t.expect('the order is cancelled', 'cancelled', (await t.shop.order(checkout.id)).status);
  const events = await t.shop.events(checkout.id);
  t.expect(
    "the order's history",
    ['created', 'payment_failed'],
    events.map((e) => e.event_type),
  );
  t.expect("PayPal's reason, as the order keeps it", issue, events[1]?.data?.paypal_issue);
  t.expect('the stock did not move', checkout.stock, await t.shop.stock('figure'));
}

async function waitForApproval(t, checkout) {
  const minutes = Math.round(t.options.paypalWaitMs / 60_000);
  t.say(
    [
      '',
      '  Your turn: open this address, sign in as a sandbox BUYER and approve the payment (no real money moves).',
      `    https://www.sandbox.paypal.com/checkoutnow?token=${checkout.paypalOrderId}`,
      `  If PayPal then shows an error or an empty page, the approval still counts. Waiting up to ${minutes} minutes...`,
      '',
    ].join('\n'),
  );
  const deadline = Date.now() + t.options.paypalWaitMs;
  for (;;) {
    if ((await lookUpPayPal(t, checkout)).status === 'APPROVED') return;
    if (Date.now() >= deadline) break;
    await sleep(t.options.pollMs);
  }
  await t.shop.admin('POST', `/admin/orders/${checkout.id}/cancel`, {});
  throw new NotRun(`nobody approved the payment at PayPal within ${minutes} minutes`);
}

export const PAYPAL_CASES = [
  {
    id: 'paypal-create',
    title: 'Create an order at PayPal and read it back',
    async run(t) {
      const checkout = await startPayPal(t);
      const held = await lookUpPayPal(t, checkout);
      const unit = held.purchase_units?.[0];
      t.expect('the order at PayPal', 'CREATED', held.status);
      t.expect(
        'its amount',
        ['CAD', (checkout.totalCents / 100).toFixed(2)],
        [unit?.amount?.currency_code, unit?.amount?.value],
      );
      t.expect("it names the shop's order", String(checkout.id), unit?.reference_id);
      t.expect('the order waits', 'pending', (await t.shop.order(checkout.id)).status);
      t.memo.unapproved = checkout;
    },
  },
  {
    id: 'paypal-capture-too-early',
    title: 'A capture before the buyer approved it',
    run: (t) => refusedCapture(t, earlier(t, 'unapproved', "PayPal's order"), 'ORDER_NOT_APPROVED'),
  },
  {
    id: 'paypal-declined',
    title: 'A payment PayPal declines (simulated by PayPal)',
    async run(t) {
      const checkout = await startPayPal(t);
      t.shop.mockNextPayPalCapture('INSTRUMENT_DECLINED');
      await refusedCapture(t, checkout, 'INSTRUMENT_DECLINED');
      t.note(
        "PayPal's own simulation (PayPal-Mock-Response) was asked for. If the reason found is ORDER_NOT_APPROVED, this sandbox account ignored it: switch on Negative Testing for the sandbox business account.",
      );
    },
  },
  {
    id: 'paypal-approved',
    title: 'A payment the buyer approves, captured',
    async run(t) {
      const checkout = await startPayPal(t);
      await waitForApproval(t, checkout);
      const answer = await t.shop.http('POST', '/paypal/capture', {
        paypalOrderId: checkout.paypalOrderId,
      });
      t.need('the payment is taken', [200, 'paid'], [answer.status, answer.body.status]);
      const order = await checkPaid(t, checkout);
      const capture = captureAt(await lookUpPayPal(t, checkout));
      t.expect('the capture at PayPal', 'COMPLETED', capture?.status);
      t.expect('the shop kept its id', true, capture?.id === order.provider_payment_id);
      t.expect('the amount', (checkout.totalCents / 100).toFixed(2), capture?.amount?.value);
      t.memo.paypal = checkout;
    },
  },
  {
    id: 'paypal-part-refund',
    title: 'A part refund',
    async run(t) {
      const paid = earlier(t, 'paypal', 'the approved PayPal payment');
      await refundPart(t, paid);
      const capture = captureAt(await lookUpPayPal(t, paid));
      t.expect('the capture at PayPal', 'PARTIALLY_REFUNDED', capture?.status);
      t.memo.paypalPart = paid;
    },
  },
  {
    id: 'paypal-rest-refund',
    title: 'The rest refunded, with the item back on sale',
    async run(t) {
      const paid = earlier(t, 'paypalPart', 'the part refund');
      await refundRest(t, paid, { before: ['refunded'], refundedCents: PART_REFUND_CENTS });
      const capture = captureAt(await lookUpPayPal(t, paid));
      t.expect('the capture at PayPal', 'REFUNDED', capture?.status);
    },
  },
];

/** What no script can do: it needs the card form in a browser. */
export const BY_HAND = [
  {
    id: 'square-3ds',
    title: '3-D Secure in the browser card form',
    steps: [
      'Put the same Square sandbox keys in .env (docs/INTERNS.md) and run `npm run dev:local`. It says "Checkout: Square sandbox payments".',
      'In the spin-hobby folder run `npm run dev` and open http://localhost:3000. Put an item in the cart and go to the checkout.',
      'Pay with 5248 4800 0021 0026, CVV 111, any later month and a postal code that fits the address. A window asks for a code: type 123456. The order must be confirmed, and paid in Admin > Orders.',
      'Start again and close that window instead. Nothing may be charged, and the item must be for sale again when you check out again.',
      'Start again with 4811 1100 0000 0008, CVV 111 (the check fails with no window). Write down what the checkout says. No order may be marked paid without a payment in the Square sandbox dashboard.',
      'The cards are from https://developer.squareup.com/docs/devtools/sandbox/payments (Web Payments SDK).',
    ],
  },
];
