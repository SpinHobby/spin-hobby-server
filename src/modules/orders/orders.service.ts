import { Injectable, Logger, OnModuleDestroy, OnModuleInit } from '@nestjs/common';
import type { AppUser } from '../auth/auth.service.js';
import { QuoteService, type Quote, type QuoteInput } from './quote.service.js';
import { AppError, errorText } from '../../common/errors.js';
import { Db, type Queryable } from '../../database/db.service.js';
import type { InventorySnapshotRow, OrderItemRow, OrderRow } from '../../database/rows.js';
import { EmailService } from '../../integrations/email/email.service.js';
import { StoreService } from '../store/store.service.js';
import { RewardsService } from '../rewards/rewards.service.js';
import {
  orderExpiryIntervalMinutes,
  orderHoldMinutes,
  paymentAlertIntervalMinutes,
} from '../../config/orders.config.js';
import { normalizeCode } from '../discounts/discount-math.js';
import { DiscountsService } from '../discounts/discounts.service.js';
import { FREE_SHIPPING_CODE } from '../discounts/free-shipping-code.js';
import { OrderAlertsService, type StockIssue } from './order-alerts.service.js';
import { pickupContact, type OrderDeliveryColumns } from './delivery.js';
import { localPickupInstructions } from '../../config/pickup.config.js';
import {
  chargingWithHold,
  checkoutsWithHold,
  closeItemHolds,
  linkItemHolds,
} from './item-holds.js';
import { lockStock } from './lock-stock.js';
import { HOLD_TOKEN_HASH, OWN_CHECKING_MESSAGE, holdTokenHash, newHoldToken } from './own-hold.js';
import { SHORT_AT_PAYMENT, SHORT_MANUAL_ITEMS, type ShortManualItem } from './short-stock.js';
import {
  BEGIN_ATTEMPT,
  CHARGE_UNSURE,
  RECORD_UNANSWERED_ALERTS,
  STUCK_AFTER_MINUTES,
  UNANSWERED_REMINDER_HOURS,
} from './unsure-charge.js';

export interface OrderDetails {
  email: string;
  billing: unknown;
  shipping: unknown;
  /** An optional gift note (already cleaned by the DTO) and whether prices stay out of the box. */
  gift?: { message: string | null; hidePrices: boolean };
}
export type CreatedOrder =
  | { changed: Quote }
  | {
      order: { id: number; total_cents: number; provider: 'paypal' | 'square' };
      quote: Quote;
      /** The proof that this checkout is the buyer's own (own-hold.ts): handed to the browser once, only its hash is kept. */
      holdToken: string;
    };

const EXPIRED_MESSAGE = 'This checkout expired. Please check out again.';
const SOLD_OUT_MESSAGE =
  'Sorry, an item in your order has just sold. You have not been charged. Please review your cart and check out again.';
const NOTHING_TO_PAY_MESSAGE =
  "An order of $0.00 can't be placed online yet. Please contact us and we'll set it up for you.";
const CHECKING_MESSAGE =
  "An item in your order may have just sold, and we're still checking whether your earlier payment attempt went through. Please don't pay again yet. The check usually takes 5 to 10 minutes, but it can take longer: if it went through, we'll email your receipt; if it didn't, you haven't been charged and the order will be cancelled.";
/** The same status as PaymentsService's "couldn't confirm your payment in time": the outcome of an earlier attempt is not known yet. */
const stillChecking = () => new AppError(CHECKING_MESSAGE, 504, 'PAYMENT_UNCONFIRMED');
/** A new checkout while the buyer's own earlier one is still being charged (QuoteService.ownCharging): the same status as above. */
const ownStillChecking = () => new AppError(OWN_CHECKING_MESSAGE, 504, 'PAYMENT_UNCONFIRMED');
const usedUpMessage = (code: string) =>
  `The code ${code} has just been used up, so this order can't be paid at the price you saw. You have not been charged. Please check out again.`;
const oncePerCustomerMessage = (code: string) =>
  `The code ${code} works once per customer and is already on another order of yours, so this order can't be paid at the price you saw. You have not been charged. Please check out again without the code.`;

/**
 * What the payment provider holds for an order whose charge was already asked for: the money (`paid`), certainly nothing (`none`), or
 * no certain answer (`unknown`: in progress, an amount for a person to look at, or the provider could not be asked).
 */
export type ChargeAtProvider = 'paid' | 'none' | 'unknown';

/*
 * Two keys in an order's provider_metadata carry the payment's progress:
 *  - capture_started_at: set (in beginCapture) the moment a charge is about to be asked for. From then on money may move, so only a
 *    definite "no" from the provider (releaseFailedCapture), or staff once the order is on the stuck-payment alert (cancelUnpaid,
 *    unsure-charge.ts), cancels the order; neither the hold running out nor a new checkout by the same buyer ever does.
 *  - code_claimed: the order's discount code use was counted before its charge. Given back if the order is cancelled unpaid, so
 *    markPaid counts the use only for an order that didn't claim it.
 */

/**
 * A token's hash ($1) on one of the newest orders (the last $2 order numbers, created in the last $3 days): the primary key bounds the
 * read, so it never scans the whole table while the stock locks are held. See knownHoldToken for why that loses no proof that matters.
 */
export const KNOWN_HOLD_TOKEN = `select id from public.orders
    where id > (select coalesce(max(id), 0) from public.orders) - $2::bigint
      and created_at > now() - make_interval(days => $3::int)
      and provider_metadata ->> '${HOLD_TOKEN_HASH}' = $1
    limit 1`;
/** How far back knownHoldToken looks: the newest orders of the last week. */
const KNOWN_TOKEN_ORDERS = 5000;
const KNOWN_TOKEN_DAYS = 7;

/** Order events that are not how the order came to be cancelled (what notePaidAfterCancel looks past to find the cancel). */
const NOT_A_CANCEL = [
  'paid',
  'check_stock',
  'code_over_limit',
  'charge_unanswered_alert',
  'confirmation_emailed',
  'payment_recovered',
  'payment_held_alert',
];

/** The pending orders among $1 that may be cancelled, locked; with $2 false, only those no charge was asked for yet. */
const LOCK_CANCELLABLE = `select id, discount_code, coalesce((provider_metadata ->> 'code_claimed')::boolean, false) as claimed
     from public.orders
    where id = any($1::bigint[]) and status = 'pending'
      and ($2::boolean or provider_metadata ->> 'capture_started_at' is null)
      and ($3::text is null or provider_metadata ->> 'capture_started_at' = $3)
    order by id
      for update`;

/**
 * Order lifecycle: creating a checkout (which holds its stock), recording payment, and letting
 * abandoned checkouts go. Stock is held by pending orders for ORDER_HOLD_MINUTES (see QuoteService.held),
 * so correctness never depends on the cleanup job; the job only tidies statuses.
 */
@Injectable()
export class OrdersService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(OrdersService.name);
  private timer?: NodeJS.Timeout;
  private alertTimer?: NodeJS.Timeout;

  constructor(
    private readonly db: Db,
    private readonly quotes: QuoteService,
    private readonly store: StoreService,
    private readonly email: EmailService,
    private readonly rewards: RewardsService,
    private readonly alerts: OrderAlertsService,
    private readonly discounts: DiscountsService,
  ) {}

  onModuleInit() {
    const minutes = orderExpiryIntervalMinutes();
    if (minutes > 0) {
      this.timer = setInterval(() => {
        this.expireStale()
          .then((n) => {
            if (n) this.logger.log(`Cancelled ${n} abandoned checkout(s).`);
          })
          .catch((e) => this.logger.error(`Expiring abandoned checkouts failed: ${e.message}`));
      }, minutes * 60_000);
      this.timer.unref();
    }
    // telling the shop of payments that need a person has its own timer: switching the clean-up off must never silence it
    const alertMinutes = paymentAlertIntervalMinutes();
    if (alertMinutes > 0) {
      this.alertTimer = setInterval(() => {
        this.flagUnanswered().catch((e) =>
          this.logger.error(`Telling the shop of unanswered payments failed: ${e.message}`),
        );
      }, alertMinutes * 60_000);
      this.alertTimer.unref();
    }
  }

  onModuleDestroy() {
    clearInterval(this.timer);
    clearInterval(this.alertTimer);
  }

  /** Quote, order, items and the audit event commit together or not at all; the order then holds its stock. */
  async createFromQuote(
    input: QuoteInput,
    details: OrderDetails,
    user: AppUser | null,
    /** The tab's proof of its own earlier checkout (own-hold.ts), if the browser sent a well-formed one. */
    holdToken: string | null = null,
  ): Promise<CreatedOrder> {
    // a pickup order is handed over in Calgary: only who collects it is kept, never a street (the quote prices it in Alberta)
    const pickup = input.delivery === 'pickup';
    if (pickup) {
      const contact = pickupContact(details.shipping, details.billing);
      // a billing address the buyer typed is kept; with none (the pickup form asks for none) the collector stands for it
      const billing = (details.billing ?? {}) as { address1?: unknown };
      details = {
        ...details,
        shipping: contact,
        billing:
          typeof billing.address1 === 'string' && billing.address1.trim() ? billing : contact,
      };
    }
    // the address being paid for decides the courier rates, whatever the quote form had typed so far
    const ship = (details.shipping ?? {}) as {
      postalCode?: unknown;
      city?: unknown;
      country?: unknown;
      province?: unknown;
    };
    // ...and so do the tax and the shipping zone (CheckoutIntentDto checked that its postal code belongs to its province). When the
    // quote was priced for somewhere else, the buyer sees the address's prices before any order is made.
    const country = ship.country === 'CA' || ship.country === 'US' ? ship.country : input.country;
    const province =
      typeof ship.province === 'string' && ship.province.trim()
        ? ship.province.trim().toUpperCase()
        : input.province;
    // (a pickup order is priced in Alberta whatever the cart was sent with, so its collector's contact never moves it)
    const elsewhere = !pickup && (country !== input.country || province !== input.province);
    input = {
      ...input,
      userId: user?.id ?? null,
      email: details.email,
      postalCode: typeof ship.postalCode === 'string' ? ship.postalCode : input.postalCode,
      city: typeof ship.city === 'string' ? ship.city.slice(0, 80) : input.city,
      country,
      province,
    };
    await this.quotes.warmShipping(input);
    return this.db.transaction(async (tx) => {
      // Shoppers competing for the same variations queue up here. Locks are taken in sorted order so two
      // carts can never deadlock, and are released when this transaction commits.
      const variationIds = input.items.map((i) => i.variationId).sort();
      await lockStock(this.db, variationIds, tx);
      // Checkouts using the same code queue up too (after the stock locks, always in this order), so two can't both take its last use.
      const code = input.discountCode?.trim() ? normalizeCode(input.discountCode) : null;
      if (code)
        await this.db.exec('select pg_advisory_xact_lock(hashtext($1))', [`code:${code}`], tx);
      // The same buyer checking out again (signed in, or a guest whose tab proves it with its token): their earlier unpaid
      // checkouts for these items, or carrying the same code (a single-use points code they then changed their cart around), were
      // left behind (the browser closed, a 3-D Secure step or the PayPal window abandoned) and must not block them. One whose charge
      // was already asked for is never touched (QuoteService.ownReleasable, and LOCK_CANCELLABLE checks it again). They are locked
      // now, so no charge for them can start meanwhile, priced as if gone, and cancelled only once this checkout is certain to be
      // made: a checkout refused below (the cart changed) leaves them as they were, still holding the buyer's unit.
      const found = [
        ...(await this.quotes.ownReleasable(
          { userId: user?.id ?? null, holdToken },
          { variationIds, code },
          tx,
        )),
        // ...and one made in another browser with the link to an item kept for them (item-holds.ts)
        ...(await checkoutsWithHold(this.db, input.itemHolds, variationIds, tx)),
      ];
      const mine = found.length
        ? (await this.db.many<{ id: number }>(LOCK_CANCELLABLE, [found, false, null], tx)).map(
            (r) => Number(r.id),
          )
        : [];
      // Their checkout whose charge was asked for and may still go through (a Square 5xx, 409 or 429, a timeout) is never replaced
      // and keeps its hold: a second checkout now would be a second charge for the same cart if the first one lands. The buyer is
      // told it is still being checked, as on a retry of that order (assertCapturable); payment recovery settles it. Asked after the
      // lock above, so a charge that started meanwhile is seen too.
      const owner = { userId: user?.id ?? null, holdToken };
      if (
        (await this.quotes.ownCharging(owner, { variationIds, code }, tx)).length ||
        (await chargingWithHold(this.db, input.itemHolds, variationIds, tx)).length
      )
        throw ownStillChecking();
      // Open checkouts holding the code count toward its limit (the ones that claimed a use are in `uses` already), except the
      // buyer's own that this checkout replaces.
      const openCodeUses = code
        ? Number(
            (
              await this.db.one<{ n: number }>(
                `select count(*)::int as n from public.orders
                  where status = 'pending' and discount_code = $1 and created_at > now() - make_interval(mins => $2::int)
                    and not coalesce((provider_metadata ->> 'code_claimed')::boolean, false)
                    and id <> all($3::bigint[])`,
                [code, orderHoldMinutes(), mine],
                tx,
              )
            )?.n ?? 0,
          )
        : 0;
      // The tab's earlier payment for one of these items was recorded after its answer was lost, and its page has not heard: the website
      // stops sending the token once it has. The quote then says so (paymentSettled) instead of the item being charged a second time.
      const tab = { userId: null, holdToken };
      const settled = await this.quotes.ownSettled(tab, { variationIds, code }, tx);
      const alreadyBought =
        !!settled?.recovered && settled.items.some((i) => variationIds.includes(i.variationId));
      const quote = await this.quotes.quote(input, tx, {
        openCodeUses,
        releasing: mine,
        ...(alreadyBought ? { owner: tab } : {}),
      });
      // A code that stopped working since the shopper saw it (expired, used up) changes the price: show them first.
      const lostCode = !!input.discountCode?.trim() && !quote.discount;
      // the courier option the shopper picked isn't offered any more (rates changed): show them the new choices first
      const lostOption =
        !pickup && !!input.shippingOption && quote.shippingOption?.id !== input.shippingOption;
      if (
        !quote.lines.length ||
        quote.warnings.length ||
        lostCode ||
        lostOption ||
        elsewhere ||
        alreadyBought
      )
        return { changed: quote };
      // no payment can be taken for nothing, so no such order is made (free shipping prices and a code for all the goods, say)
      if (quote.totalCents <= 0) throw new AppError(NOTHING_TO_PAY_MESSAGE);
      await this.cancelPending(tx, mine, 'superseded', {});
      const settings = await this.store.settings(tx);
      // The tab keeps one token for all its checkouts: a token the server handed out before is kept for this order too, so a tab
      // that never received this answer (a dropped connection) still proves this checkout with the token it already holds.
      const proof = (holdToken && (await this.knownHoldToken(holdToken, tx))) || newHoldToken();
      const order = await this.db.one<Pick<OrderRow, 'id' | 'total_cents' | 'provider'>>(
        `insert into public.orders (user_id, provider, subtotal_cents, shipping_cents, tax_cents, total_cents, shipping_method, billing_email, billing_address, shipping_address, discount_code, discount_cents,
           shipping_carrier, shipping_service, shipping_days, delivery_method, gift_message, gift_hide_prices, provider_metadata)
         values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, $18, jsonb_build_object($19::text, $20::text))
         returning id, total_cents, provider`,
        [
          user?.id ?? null,
          settings.payment_provider,
          quote.subtotalCents,
          quote.shippingCents,
          quote.taxCents,
          quote.totalCents,
          // the cheapest option is "standard", anything faster "express" (the enum older reports and emails read)
          !quote.shippingOption || quote.shippingOption.id === quote.shippingOptions[0]?.id
            ? 'standard'
            : 'express',
          details.email,
          JSON.stringify(details.billing),
          JSON.stringify(details.shipping),
          quote.discount?.code ?? null,
          quote.discountCents,
          quote.shippingOption?.carrier ?? null,
          quote.shippingOption?.service ?? null,
          quote.shippingOption?.days ?? null,
          quote.delivery,
          details.gift?.message ?? null,
          details.gift?.hidePrices ?? false,
          HOLD_TOKEN_HASH,
          proof.hash,
        ],
        tx,
      );
      for (const line of quote.lines) {
        await this.db.exec(
          `insert into public.order_items (order_id, square_item_id, square_variation_id, name, image_url, unit_price_cents, quantity, is_preorder)
           values ($1, $2, $3, $4, $5, $6, $7, $8)`,
          [
            order!.id,
            line.itemId,
            line.variationId,
            line.name,
            line.imageUrl,
            line.unitPriceCents,
            line.quantity,
            line.isPreorder,
          ],
          tx,
        );
      }
      await this.db.exec(
        "insert into public.order_events (order_id, actor_id, event_type, data) values ($1, $2, 'created', $3)",
        [order!.id, user?.id ?? null, JSON.stringify({ quote })],
        tx,
      );
      await linkItemHolds(
        this.db,
        order!.id,
        quote.lines.map((l) => l.variationId),
        { tokens: input.itemHolds, orderIds: mine },
        tx,
      );
      return {
        order: order!,
        quote,
        holdToken: proof.token,
      };
    });
  }

  /**
   * Throws before any money moves when an order can't (or shouldn't) be charged any more. The stock is re-checked on every attempt,
   * however young the order: a hold only keeps other online shoppers away, while a unit sold in person meanwhile lowers the stock
   * snapshot (Square's inventory webhook). Available is the snapshot minus everyone else's holds; if this order no longer fits, it is
   * cancelled (freeing the rest of its items) and the buyer is told the item just sold.
   *
   * A retry of a charge that was already asked for (capture_started_at) is different only when its stock no longer fits: the first
   * attempt may have gone through and lowered the snapshot itself (Square's payment carries the catalog lines), or it may never have
   * reached the provider. `askProvider` says which. If the provider holds the money, the retry goes on to the provider, whose
   * idempotency key returns the first answer; if it certainly holds nothing, the order is cancelled as sold out (the buyer truly was
   * not charged); with no certain answer the order keeps its hold, nothing is charged, and the payment check settles it.
   */
  async assertCapturable(
    order: Pick<OrderRow, 'id' | 'status' | 'provider_metadata'>,
    askProvider?: () => Promise<ChargeAtProvider>,
  ): Promise<void> {
    if (order.status === 'cancelled') throw new AppError(EXPIRED_MESSAGE, 409, 'ORDER_EXPIRED');
    if (order.status !== 'pending')
      throw new AppError('This order can no longer be captured.', 409);

    const short = await this.shortItem(order.id);
    if (!short) return;
    const startedAt = order.provider_metadata?.capture_started_at;
    if (typeof startedAt === 'string' && startedAt) {
      const answer = askProvider
        ? await askProvider().catch((e: unknown): ChargeAtProvider => {
            this.logger.warn(`Order #${order.id}: could not ask the provider: ${errorText(e)}`);
            return 'unknown';
          })
        : 'unknown';
      if (answer === 'paid') return;
      if (answer === 'unknown') throw stillChecking();
      // the provider holds nothing for it: let go of exactly the attempt that was asked about (a newer one may have started meanwhile)
      const cancelled = await this.db.transaction((tx) =>
        this.cancelPending(
          tx,
          [order.id],
          'sold_out',
          { variation_id: short, after_attempt: true },
          { evenIfCapturing: true, captureStartedAt: startedAt },
        ),
      );
      if (!cancelled.length) {
        // another request moved the order meanwhile (a double press): answer from where it is now
        const now = await this.db.one<Pick<OrderRow, 'status'>>(
          'select status from public.orders where id = $1',
          [order.id],
        );
        if (now?.status === 'pending') throw stillChecking(); // a newer attempt to charge it started
        if (now?.status !== 'cancelled')
          throw new AppError('This order can no longer be captured.', 409);
      }
      throw new AppError(SOLD_OUT_MESSAGE, 409, 'ORDER_EXPIRED');
    }
    await this.db.transaction((tx) =>
      this.cancelPending(tx, [order.id], 'sold_out', { variation_id: short }),
    );
    throw new AppError(SOLD_OUT_MESSAGE, 409, 'ORDER_EXPIRED');
  }

  /** The first stock-tracked variation the order no longer fits (the snapshot minus everyone else's holds), or null. */
  private async shortItem(orderId: number, tx?: Queryable): Promise<string | null> {
    const items = await this.db.many<Pick<OrderItemRow, 'square_variation_id'> & { qty: number }>(
      'select square_variation_id, sum(quantity)::int as qty from public.order_items where order_id = $1 and not is_preorder group by 1',
      [orderId],
      tx,
    );
    if (!items.length) return null;
    const ids = items.map((i) => i.square_variation_id);
    // one after the other: inside a transaction both use its one connection
    const held = await this.quotes.held(ids, tx, orderId);
    const stock = await this.db.many<
      Pick<InventorySnapshotRow, 'square_variation_id' | 'quantity'>
    >(
      'select square_variation_id, quantity from public.inventory_snapshots where square_variation_id = any($1::text[])',
      [ids],
      tx,
    );
    const quantity = new Map(stock.map((s) => [s.square_variation_id, s.quantity]));
    for (const item of items) {
      const left = quantity.get(item.square_variation_id);
      if (left === null || left === undefined) continue; // not stock-tracked
      if (Number(left) - (held.get(item.square_variation_id) ?? 0) < Number(item.qty))
        return item.square_variation_id;
    }
    return null;
  }

  /**
   * Call right before asking a provider for money. Atomically: checks the order is still pending (a newer checkout may have replaced
   * it a moment ago) and, on its first charge, that its units are still there (the check in assertCapturable was a moment ago, and
   * another buyer's charge may have started since; a retry is assertCapturable's to judge, which asks the provider first), claims a
   * use of its discount code (refusing, and cancelling the order, when the code is used up or this customer
   * has used a once-per-customer one on another order, so nobody is charged a price that no longer holds), and marks the charge as
   * started so no new checkout cancels it while money may move.
   * Returns the attempt's capture_started_at (for noteAnsweredFailure), and whether an earlier one had no definite answer (`again`: the
   * provider may answer this attempt with that one's payment). `first`: no attempt came before it, however an earlier one was answered.
   */
  async beginCapture(
    orderId: number,
  ): Promise<{ startedAt: string; again: boolean; first: boolean }> {
    const outcome = await this.db.transaction(async (tx) => {
      // before the order's row, as in createFromQuote, so the two never wait for each other
      const items = await this.db.many<Pick<OrderItemRow, 'square_variation_id'>>(
        'select distinct square_variation_id from public.order_items where order_id = $1',
        [orderId],
        tx,
      );
      await lockStock(
        this.db,
        items.map((i) => i.square_variation_id),
        tx,
      );
      const order = await this.db.one<
        Pick<
          OrderRow,
          'status' | 'discount_code' | 'provider_metadata' | 'billing_email' | 'user_id'
        >
      >(
        'select status, discount_code, provider_metadata, billing_email, user_id from public.orders where id = $1 for update',
        [orderId],
        tx,
      );
      if (!order) return new AppError('Checkout order not found.', 404);
      if (order.status === 'cancelled') return new AppError(EXPIRED_MESSAGE, 409, 'ORDER_EXPIRED');
      if (order.status !== 'pending')
        return new AppError('This order can no longer be captured.', 409);
      const short = order.provider_metadata?.capture_started_at
        ? null
        : await this.shortItem(orderId, tx);
      if (short) {
        await this.cancelPending(tx, [orderId], 'sold_out', { variation_id: short });
        return new AppError(SOLD_OUT_MESSAGE, 409, 'ORDER_EXPIRED');
      }
      let claimed = order.provider_metadata?.code_claimed === true;
      if (order.discount_code && !claimed) {
        // locked, so two orders of one customer can't both pass the once-per-customer check
        const code = await this.db.one<{
          max_uses: number | null;
          uses: number;
          once_per_customer: boolean;
        }>(
          'select max_uses, uses, once_per_customer from public.discount_codes where code = $1 for update',
          [order.discount_code],
          tx,
        );
        if (code && code.max_uses != null && Number(code.uses) >= Number(code.max_uses)) {
          await this.cancelPending(tx, [orderId], 'code_used_up', { code: order.discount_code });
          return new AppError(usedUpMessage(order.discount_code), 409, 'DISCOUNT_USED_UP');
        }
        const buyer = { email: order.billing_email, userId: order.user_id };
        if (
          code?.once_per_customer &&
          (await this.discounts.usedBy(order.discount_code, buyer, tx, orderId))
        ) {
          await this.cancelPending(tx, [orderId], 'code_used_up', {
            code: order.discount_code,
            once_per_customer: true,
          });
          return new AppError(oncePerCustomerMessage(order.discount_code), 409, 'DISCOUNT_USED_UP');
        }
        if (code) {
          await this.db.exec(
            'update public.discount_codes set uses = uses + 1 where code = $1',
            [order.discount_code],
            tx,
          );
          claimed = true;
        }
      }
      // a new attempt: an earlier one with no definite answer is remembered (capture_unsure_since) until the whole order is settled
      const started = await this.db.one<{ startedAt: string; again: boolean }>(
        `update public.orders
            set provider_metadata = ${BEGIN_ATTEMPT} || jsonb_build_object('code_claimed', $2::boolean)
          where id = $1
        returning provider_metadata ->> 'capture_started_at' as "startedAt",
                  provider_metadata ->> 'capture_unsure_since' is not null as again`,
        [orderId, claimed],
        tx,
      );
      return { ...started!, first: !order.provider_metadata?.capture_started_at };
    });
    if (outcome instanceof AppError) throw outcome;
    return outcome;
  }

  /**
   * The provider refused this attempt for certain (a final 4xx, squareRefusedForCertain; never a 5xx, a 409, a 429, a timeout or a lost
   * connection): no payment was made by it, so a "no payment" from its payment list a moment later can be trusted at once
   * (PaymentsService.askProvider). Only the attempt that started at `startedAt` is marked, never a newer one.
   */
  async noteAnsweredFailure(orderId: number, startedAt: string): Promise<void> {
    await this.db.exec(
      `update public.orders
          set provider_metadata = provider_metadata || jsonb_build_object('capture_answered_for', $2::text)
        where id = $1 and status = 'pending' and provider_metadata ->> 'capture_started_at' = $2`,
      [orderId, startedAt],
    );
  }

  /**
   * The provider said no for certain (a declined card): no money moved, so the order is cancelled, its stock and code use are freed,
   * and the buyer can simply check out again. Never call this when the outcome is unknown (a timeout, a 5xx).
   * With `ifCaptureStartedAt` (the payment check), only the charge that was asked about is let go: if another attempt for the order
   * has started since, the order is left alone. Returns whether the order was cancelled.
   */
  async releaseFailedCapture(
    orderId: number,
    data: Record<string, unknown>,
    options: { ifCaptureStartedAt?: string } = {},
  ): Promise<boolean> {
    const cancelled = await this.db.transaction((tx) =>
      this.cancelPending(tx, [orderId], 'payment_failed', data, {
        evenIfCapturing: true,
        captureStartedAt: options.ifCaptureStartedAt,
      }),
    );
    return cancelled.length > 0;
  }

  /**
   * Something failed before any charge was asked for (Square's order call): the order is cancelled so the buyer can check out again,
   * unless a charge for it has started meanwhile (another request for the same order, a double press), which is left alone.
   */
  async releaseBeforeCapture(orderId: number, data: Record<string, unknown>): Promise<void> {
    await this.db.transaction((tx) => this.cancelPending(tx, [orderId], 'payment_failed', data));
  }

  /**
   * Staff cancel an unpaid checkout (the admin's Cancel order): its stock and code use are freed at once instead of when the hold runs
   * out. One whose charge was asked for only once that charge is on the stuck-payment alert (no answer for STUCK_AFTER_MINUTES since
   * its latest attempt, unsure-charge.ts: a person looked it up in Square or PayPal), never while money may be moving in the charge's
   * own request, and never while the payment check's last answer says the provider still has the payment in progress
   * (`payment_in_progress`: it may still complete). The order then stays in the payment check, so a payment that still lands is
   * recorded late. Returns whether it was cancelled, and when not, whether the provider said the payment is in progress.
   */
  async cancelUnpaid(
    orderId: number,
    adminId: string,
  ): Promise<{ cancelled: boolean; inProgress?: boolean }> {
    let inProgress = false;
    const cancelled = await this.db.transaction(async (tx) => {
      const stuck = await this.db.one<{ at: string; in_progress: boolean }>(
        `select provider_metadata ->> 'capture_started_at' as at,
                coalesce((provider_metadata ->> 'payment_in_progress')::boolean, false) as in_progress
           from public.orders
          where id = $1 and status = 'pending' and provider_metadata ->> 'capture_started_at' is not null
            and (provider_metadata ->> 'capture_started_at')::timestamptz < now() - make_interval(mins => $2::int)
          for update`,
        [orderId, STUCK_AFTER_MINUTES],
        tx,
      );
      if (stuck?.in_progress) {
        inProgress = true;
        return [];
      }
      return stuck
        ? this.cancelPending(
            tx,
            [orderId],
            'cancelled',
            { by: adminId, charge_unanswered: true },
            { evenIfCapturing: true, captureStartedAt: stuck.at },
          )
        : this.cancelPending(tx, [orderId], 'cancelled', { by: adminId });
    });
    return cancelled.length > 0 ? { cancelled: true } : { cancelled: false, inProgress };
  }

  /**
   * The tab's token as { token, hash } when the server handed it out before (one of the newest orders carries its hash, KNOWN_HOLD_TOKEN),
   * else null: a token the browser made up is never adopted, a new one is minted instead. Looking only at the last week's orders loses
   * no proof that matters: a token proves only pending orders (an unpaid checkout lives 30 minutes; an unsure charge is on the shop's
   * alert and emailed to staff after 15 minutes, unsure-charge.ts), the website forgets it once the order is paid, and an older token
   * missed here is simply replaced by a new one, which never releases or charges anything. The buyer's guard (QuoteService.ownCharging,
   * checked before this) reads the token's hash itself with no time limit, and the unsure order's units and code stay held for
   * everyone, so an older unsure charge keeps both.
   */
  private async knownHoldToken(
    token: string,
    tx: Queryable,
  ): Promise<{ token: string; hash: string } | null> {
    const hash = holdTokenHash(token);
    const known = await this.db.one<{ id: number }>(
      KNOWN_HOLD_TOKEN,
      [hash, KNOWN_TOKEN_ORDERS, KNOWN_TOKEN_DAYS],
      tx,
    );
    return known ? { token, hash } : null;
  }

  /**
   * Cancels those of `ids` that are still pending, gives back the code uses they claimed and records why. Unless `evenIfCapturing`,
   * an order whose charge was already asked for is left alone; with `captureStartedAt`, so is one whose charge started at another
   * time. Returns the ids it cancelled.
   */
  private async cancelPending(
    tx: Queryable,
    ids: number[],
    event: string,
    data: Record<string, unknown>,
    options: { evenIfCapturing?: boolean; captureStartedAt?: string } = {},
  ): Promise<number[]> {
    if (!ids.length) return [];
    const rows = await this.db.many<{ id: number; discount_code: string | null; claimed: boolean }>(
      LOCK_CANCELLABLE,
      [ids, !!options.evenIfCapturing, options.captureStartedAt ?? null],
      tx,
    );
    if (!rows.length) return [];
    const cancelled = rows.map((r) => Number(r.id));
    await this.db.exec(
      // cancelled_at: a cancelled order whose charge was asked for stays in the payment check for a week from now (UNSETTLED_CHARGE)
      `update public.orders set status = 'cancelled',
              provider_metadata = (provider_metadata - 'code_claimed') || jsonb_build_object('cancelled_at', now())
        where id = any($1::bigint[])`,
      [cancelled],
      tx,
    );
    for (const row of rows) {
      if (row.claimed && row.discount_code)
        await this.db.exec(
          'update public.discount_codes set uses = greatest(uses - 1, 0) where code = $1',
          [row.discount_code],
          tx,
        );
    }
    await this.db.exec(
      'insert into public.order_events (order_id, event_type, data) select unnest($1::bigint[]), $2, $3::jsonb',
      [cancelled, event, JSON.stringify(data)],
      tx,
    );
    return cancelled;
  }

  /**
   * Records a payment the provider has confirmed. Idempotent: only a pending (or just-expired, since the
   * money really moved) order changes, so a retry or a second capture does nothing the second time. The first time, once the payment
   * is committed, the buyer's receipt and the shop's alert (stock check and "New order" email, OrderAlertsService) go out side by side;
   * neither can fail the payment, and the alert holds the answer back for at most two seconds.
   * `takenAt` is when Square took the money, for a payment recorded after the fact: paid_at then says so, and a stock count Square sent
   * since is known to include the sale (QuoteService.held, OrderAlertsService.checkStock).
   */
  async markPaid(
    orderId: number,
    paymentId: string,
    receiptUrl: string | null,
    data: Record<string, unknown>,
    takenAt: string | null = null,
  ): Promise<{ status: string; first: boolean }> {
    const { late, short, ...result } = await this.recordPayment(
      orderId,
      paymentId,
      receiptUrl,
      data,
      takenAt,
    );
    // a payment that arrived after the order was cancelled: the shop is told it needs a decision instead of a plain "New order"
    if (result.first)
      await Promise.all([
        this.sendConfirmation(orderId, late),
        late ? this.alerts.notifyPaidAfterCancel(orderId) : this.alerts.notifyPaid(orderId, short),
      ]);
    return result;
  }

  private async recordPayment(
    orderId: number,
    paymentId: string,
    receiptUrl: string | null,
    data: Record<string, unknown>,
    takenAt: string | null,
  ): Promise<{ status: string; first: boolean; late: boolean; short: StockIssue[] }> {
    return this.db.transaction(async (tx) => {
      // takes turns with a move of a hand-entered product to Square: this payment is either seen by the move, or comes after it
      // (inSquareNow); before the order's row, as in beginCapture
      const own = await this.db.many<{ id: string }>(
        `select distinct it.square_variation_id as id
           from public.order_items it
           join public.catalog_products p on p.square_item_id = it.square_item_id and p.source = 'manual'
          where it.order_id = $1`,
        [orderId],
        tx,
      );
      await lockStock(
        this.db,
        own.map((v) => v.id),
        tx,
      );
      const current = await this.db.one<
        Pick<OrderRow, 'status' | 'discount_code' | 'provider_metadata' | 'provider_payment_id'>
      >(
        'select status, discount_code, provider_metadata, provider_payment_id from public.orders where id = $1 for update',
        [orderId],
        tx,
      );
      if (!current) throw new AppError('Checkout order not found.', 404);
      if (current.status !== 'pending' && current.status !== 'cancelled')
        return { status: current.status, first: false, late: false, short: [] };
      // an order that was paid once and then cancelled by staff is never paid again by a late or replayed provider message
      if (current.status === 'cancelled' && current.provider_payment_id)
        return { status: current.status, first: false, late: false, short: [] };
      const late = current.status === 'cancelled';
      // hand-entered units may have gone to someone else (sold again since a cancel, or to a late payment): read before the sale is
      // taken off below
      const short = await this.db.many<ShortManualItem>(SHORT_MANUAL_ITEMS, [orderId], tx);
      const inSquare = late ? await this.inSquareNow(orderId, tx) : [];

      const preorder = await this.db.one(
        'select 1 from public.order_items where order_id = $1 and is_preorder limit 1',
        [orderId],
        tx,
      );
      const status = preorder ? 'preorder_reserved' : 'paid';
      await this.db.exec(
        // payment_recorded_at: a payment recorded after the fact is still new to staff (AdminOrdersService.newPaid). Also noted, by the
        // clock, for one that came after a move to Square: now() is from before it waited for the move, and a refund compares the two
        `update public.orders set status = $2::public.order_status, provider_payment_id = $3, receipt_url = $4,
                paid_at = least(coalesce($5::timestamptz, now()), now()),
                provider_metadata = provider_metadata
                  || case when $6::boolean then jsonb_build_object('payment_recorded_at', clock_timestamp())
                          when $5::timestamptz is null then '{}'::jsonb
                          else jsonb_build_object('payment_recorded_at', now()) end
          where id = $1`,
        [orderId, status, paymentId, receiptUrl, takenAt, inSquare.length > 0],
        tx,
      );
      // Hand-entered products have no other source of truth for stock, so take the sale off now.
      // (Square-sourced stock comes back from Square; QuoteService.held bridges the gap until it does.)
      await this.db.exec(
        `update public.inventory_snapshots s
            set quantity = greatest(s.quantity - sold.qty, 0)
           from (
             select it.square_variation_id, sum(it.quantity)::int as qty
               from public.order_items it
               join public.catalog_products p on p.square_item_id = it.square_item_id and p.source = 'manual'
              where it.order_id = $1 and not it.is_preorder
              group by 1
           ) sold
          where s.square_variation_id = sold.square_variation_id and s.quantity is not null`,
        [orderId],
        tx,
      );
      // an item kept for this buyer is theirs now
      await closeItemHolds(this.db, orderId, current.provider_metadata, tx);
      // A code's use is normally claimed before the charge (beginCapture). A payment that arrives without that claim (a late one for an
      // order that expired meanwhile) counts it now, but never past the limit: the money already moved at the price the buyer saw, so
      // the order stands and the owner is told in its history.
      if (current.discount_code && current.provider_metadata?.code_claimed !== true) {
        const counted = await this.db.one(
          'update public.discount_codes set uses = uses + 1 where code = $1 and (max_uses is null or uses < max_uses) returning code',
          [current.discount_code],
          tx,
        );
        const overLimit = counted
          ? null
          : await this.db.one<{ id: string }>(
              'select id from public.discount_codes where code = $1',
              [current.discount_code],
              tx,
            );
        if (overLimit) {
          // the code by its row id, never in full: a points code can belong to a customer (CodeUsesCheckService names codes the same way)
          this.logger.warn(
            `Order #${orderId} was paid with discount code ${overLimit.id} after its last use was taken.`,
          );
          await this.db.exec(
            "insert into public.order_events (order_id, event_type, data) values ($1, 'code_over_limit', $2)",
            [orderId, JSON.stringify({ code: current.discount_code })],
            tx,
          );
        }
      }
      // a signed-in customer's rewards points (when the owner has rewards switched on)
      await this.rewards.earnForOrder(orderId, tx);
      const event = late ? { ...data, late: true } : data;
      await this.db.exec(
        "insert into public.order_events (order_id, event_type, data) values ($1, 'paid', $2)",
        [orderId, JSON.stringify(event)],
        tx,
      );
      if (late) await this.notePaidAfterCancel(orderId, paymentId, data, inSquare, tx);
      if (short.length) await this.noteShortStock(orderId, short, late, tx);
      return {
        status,
        first: true,
        late,
        short: short.map((s) => ({
          variationId: s.variation_id,
          name: s.name,
          quantity: Number(s.quantity),
          inStock: Number(s.in_stock),
        })),
      };
    });
  }

  /**
   * The order's hand-entered lines whose product has moved to Square, which was given every unit to sell: a payment recorded now takes
   * nothing off Square's count, so a person has to. None for a product whose stock is not counted.
   */
  private inSquareNow(orderId: number, tx: Queryable) {
    return this.db.many<{ name: string; quantity: number }>(
      `select min(it.name) as name, sum(it.quantity)::int as quantity
         from public.order_items it
         join public.moved_products m on m.old_item_id = it.square_item_id and m.old_variation_id = it.square_variation_id
        where it.order_id = $1 and m.stock_tracked
        group by it.square_variation_id
        order by min(it.id)`,
      [orderId],
      tx,
    );
  }

  /**
   * A payment arrived for an order that was already cancelled (by staff while its payment was unanswered, by the hold before the
   * unsure-charge rule, or otherwise): its units and code may have gone to someone else meanwhile, or the buyer may have paid again in
   * another order. Recorded in its history as `paid_after_cancel` (the admin marks the order until it is refunded or shipped, and the
   * owner and staff get one "Paid after it was cancelled" email, OrderAlertsService.deliverAlerts, `delivered` once it reached them). `inSquare`: see inSquareNow.
   */
  private async notePaidAfterCancel(
    orderId: number,
    paymentId: string,
    data: Record<string, unknown>,
    inSquare: { name: string; quantity: number }[],
    tx: Queryable,
  ) {
    // (a payment check that found nothing after the cancel only noted so, NOTHING_TAKEN: that is not how it was cancelled)
    const cancel = await this.db.one<{ event_type: string; data: Record<string, unknown> | null }>(
      `select event_type, data from public.order_events
        where order_id = $1 and event_type <> all ($2::text[]) and data ->> 'after_cancel' is null
        order by id desc limit 1`,
      [orderId, NOT_A_CANCEL],
      tx,
    );
    const byStaff = cancel?.event_type === 'cancelled';
    await this.db.exec(
      "insert into public.order_events (order_id, event_type, data) values ($1, 'paid_after_cancel', $2)",
      [
        orderId,
        JSON.stringify({
          payment_id: paymentId,
          via: data.recovered_by ?? null,
          cancelled_by: byStaff ? 'staff' : cancel?.event_type === 'expired' ? 'hold' : 'other',
          cancel_event: cancel?.event_type ?? null,
          charge_unanswered: cancel?.data?.charge_unanswered === true,
          ...(inSquare.length ? { in_square_now: inSquare } : {}),
          delivered: false,
        }),
      ],
      tx,
    );
  }

  /** Records which hand-entered units the payment bought that may not be there (short-stock.ts): staff are told, and a refund puts back no more. */
  private async noteShortStock(
    orderId: number,
    items: ShortManualItem[],
    late: boolean,
    tx: Queryable,
  ) {
    this.logger.warn(
      `Order #${orderId} was paid${late ? ' after it was cancelled' : ''}, and some of its units may no longer be in stock: ${items.map((i) => i.variation_id).join(', ')}.`,
    );
    await this.db.exec(
      "insert into public.order_events (order_id, event_type, data) values ($1, 'check_stock', $2)",
      [
        orderId,
        JSON.stringify({
          items,
          source: late ? SHORT_AT_PAYMENT.late : SHORT_AT_PAYMENT.ordinary,
        }),
      ],
      tx,
    );
  }

  /**
   * Best-effort receipt, sent after the payment is safely recorded; a mail problem must never fail a paid checkout. A payment that
   * arrived after the order was cancelled (`late`) gets a receipt that promises no shipping date: the shop first checks the units.
   */
  private async sendConfirmation(orderId: number, late = false): Promise<void> {
    if (!this.email.configured) return;
    try {
      const order = await this.db.one<OrderRow & OrderDeliveryColumns>(
        `select o.*, ${FREE_SHIPPING_CODE} from public.orders o where o.id = $1`,
        [orderId],
      );
      if (!order?.billing_email) return;
      const [items, settings] = await Promise.all([
        this.db.many<Pick<OrderItemRow, 'name' | 'quantity' | 'unit_price_cents' | 'is_preorder'>>(
          'select name, quantity, unit_price_cents, is_preorder from public.order_items where order_id = $1 order by id',
          [orderId],
        ),
        this.store.settings(),
      ]);
      const sent = await this.email.send(
        order.billing_email,
        `Your Spin Hobby order #${orderId} is confirmed`,
        this.email.confirmationHtml(
          order,
          items,
          {
            days_min: Number(settings.handling_days_min),
            days_max: Number(settings.handling_days_max),
          },
          // a pickup order gets the instructions even if the switch went off since it was placed
          localPickupInstructions(),
          { late },
        ),
        'order',
      );
      if (sent)
        await this.db.exec(
          "insert into public.order_events (order_id, event_type) values ($1, 'confirmation_emailed')",
          [orderId],
        );
    } catch (e) {
      this.logger.warn(`Confirmation email for order #${orderId} failed: ${errorText(e)}`);
    }
  }

  /**
   * Cancels checkouts nobody finished within the hold window and frees their stock, except those whose charge is unsure
   * (CHARGE_UNSURE, unsure-charge.ts): they keep their hold until the provider answers or a person settles them, however long that
   * takes (flagUnanswered tells the shop). The rows are locked as they are picked, so a charge that starts meanwhile is seen (the
   * order then counts as unsure) or refused (beginCapture finds it cancelled).
   */
  async expireStale(): Promise<number> {
    return this.db.transaction(async (tx) => {
      // no charge asked for, or every attempt refused for certain (no money can move)
      const stale = await this.db.many<{ id: number }>(
        `select o.id
           from public.orders o
          where o.status = 'pending' and o.created_at < now() - make_interval(mins => $1::int)
            and not ${CHARGE_UNSURE}
          order by o.id
            for update`,
        [orderHoldMinutes()],
        tx,
      );
      const cancelled = await this.cancelPending(
        tx,
        stale.map((r) => Number(r.id)),
        'expired',
        {},
        { evenIfCapturing: true },
      );
      return cancelled.length;
    });
  }

  /**
   * Tells the owner and staff of unsure charges whose unit the shop keeps holding (unsure-charge.ts): one "Payment unanswered" email
   * per order once it is on the stuck-payment alert, and a reminder UNANSWERED_REMINDER_HOURS after it. Each is recorded on the order
   * as a `charge_unanswered_alert` event first, so it is due once; a warning is logged too. Then every such email (and every "Paid
   * after it was cancelled" one) that has not reached all of the shop's addresses yet goes to those it has not reached
   * (OrderAlertsService.deliverAlerts). Runs on its own timer (PAYMENT_ALERT_INTERVAL_MINUTES). Returns the orders newly due.
   */
  async flagUnanswered(): Promise<number[]> {
    const due = await this.db.transaction(async (tx) => {
      // one process at a time: a second one looks only once the first has committed, and finds its events there
      await this.db.exec("select pg_advisory_xact_lock(hashtext('payment-alerts'))", [], tx);
      return this.db.many<{ order_id: number; stage: 'stuck' | 'reminder' }>(
        RECORD_UNANSWERED_ALERTS,
        [STUCK_AFTER_MINUTES, UNANSWERED_REMINDER_HOURS * 60],
        tx,
      );
    });
    for (const { order_id, stage } of due)
      this.logger.warn(
        `Order #${Number(order_id)}: its charge has had no answer from the payment provider ${stage === 'reminder' ? `for more than ${UNANSWERED_REMINDER_HOURS} hours` : `for ${STUCK_AFTER_MINUTES} minutes`}; its unit stays held. Look it up in Square or PayPal.`,
      );
    await this.alerts.notifyPending();
    return due.map((r) => Number(r.order_id));
  }
}
