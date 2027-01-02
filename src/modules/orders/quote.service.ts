import { Injectable } from '@nestjs/common';
import { AppError } from '../../common/errors.js';
import { holdPaypalUnits, itemHoldsOn, orderHoldMinutes } from '../../config/orders.config.js';
import { Db, type Queryable } from '../../database/db.service.js';
import { StoreService } from '../store/store.service.js';
import { applyDiscount, discountLabel, normalizeCode } from '../discounts/discount-math.js';
import { DiscountsService } from '../discounts/discounts.service.js';
import { RewardsService } from '../rewards/rewards.service.js';
import { requirementProblem } from '../rewards/rewards-math.js';
import { priceCartLine, totalsWithShipping, type QuoteRow } from './quote-math.js';
import { normalizePostal, pickOption, type ShippingOption } from '../shipping/shipping-math.js';
import { ShippingRatesService } from '../shipping/shipping-rates.service.js';
import { SalesService } from '../sales/sales.service.js';
import { localPickupOffered } from '../../config/pickup.config.js';
import {
  HOLD_TOKEN_HASH,
  OWN_CHECKING_MESSAGE,
  SETTLED_SHOWN_MINUTES,
  holdTokenHash,
  type HoldOwner,
} from './own-hold.js';
import {
  HOLD_OPEN,
  chargingWithHold,
  checkoutsWithHold,
  unitsKept,
  type HoldClaim,
} from './item-holds.js';
import { HELD_FOR_CANCELLED } from './held-payment.js';
import { OUTSIDE_SQUARE } from './outside-square.js';
import { RESERVED_PREORDER } from './reserved-preorder.js';
import { PAYMENT_RECORDED_AT } from './payment-recorded.js';
import { CHARGE_UNSURE, EVERY_ATTEMPT_REFUSED } from './unsure-charge.js';
import {
  PICKUP_OFF_MESSAGE,
  PICKUP_PLACE,
  PICKUP_PREORDER_MESSAGE,
  type DeliveryMethod,
} from './delivery.js';

export interface QuoteInput {
  items: { variationId: string; quantity: number }[];
  shippingMethod: 'standard' | 'express';
  country: 'CA' | 'US';
  province: string;
  /** A discount code as the shopper typed it (optional). */
  discountCode?: string | null;
  /** Where it goes, for live courier rates ("T2P 1J9", "98101"); without it the flat prices are offered. */
  postalCode?: string | null;
  city?: string | null;
  /** The courier option picked from a quote's `shippingOptions` (its id); otherwise `shippingMethod` picks the cheapest or fastest. */
  shippingOption?: string | null;
  /** The signed-in buyer (set by the server, never by the browser): some products are only for customers with enough points. */
  userId?: string | null;
  /** The buyer's email (lower-case), when known: a code may be for one use per customer. */
  email?: string | null;
  /** Where the request came from (set by the server): an address that sends many codes that do not exist has no more looked up. */
  address?: string | null;
  /** `pickup`: collected in Calgary (free, Alberta tax, no courier); `ship` when left out. See delivery.ts. */
  delivery?: DeliveryMethod;
  /** The tokens of items kept for this shopper (item-holds.ts): those units are not counted against them. */
  itemHolds?: string[] | null;
}
export interface QuoteLine {
  variationId: string;
  itemId: string;
  name: string;
  imageUrl: string | null;
  unitPriceCents: number;
  quantity: number;
  isPreorder: boolean;
  lineCents: number;
}
export interface QuoteWarning {
  variationId: string;
  code:
    | 'OUT_OF_STOCK'
    | 'QTY_REDUCED'
    | 'PREORDER_CLOSED'
    | 'LIMIT_EXCEEDED'
    | 'NO_PRICE'
    | 'REQUIREMENT';
  message: string;
}
export interface Quote {
  lines: QuoteLine[];
  subtotalCents: number;
  /** What the discount code took off the goods (0 without one). */
  discountCents: number;
  shippingCents: number;
  taxCents: number;
  totalCents: number;
  currency: 'CAD';
  warnings: QuoteWarning[];
  /**
   * The code that applied, e.g. { code: 'SPRING10', label: '10% off' }; null when none was given or it can't be used. A free-shipping
   * code also says `freeShipping: true` (left out otherwise): `discountCents` is then 0 and the cheapest shipping option is free.
   */
  discount: { code: string; label: string; freeShipping?: true } | null;
  /** Why the code that was typed doesn't apply ("That code has expired."), else null. Doesn't stop checkout. */
  discountMessage: string | null;
  /** The courier options for this cart and address, cheapest first, with the free-shipping rule applied. */
  shippingOptions: ShippingOption[];
  /** The option this quote is priced with. */
  shippingOption: ShippingOption | null;
  /** True when the options are couriers' live rates, false for the shop's flat prices. */
  shippingLive: boolean;
  /** Rewards points this cart earns a signed-in customer (null while rewards are off). */
  rewardPoints: number | null;
  /** How this quote is delivered: `pickup` has no shipping options and no shipping charge. */
  delivery: DeliveryMethod;
  /** The owner's pickup instructions, on a pickup quote only (else null). */
  pickupInstructions: string | null;
  /**
   * POST /cart/quote for a proven buyer whose own earlier checkout for these items or this code has a charge that may still go
   * through (ownCharging): what to tell them ("Please don't pay again yet"), and POST /checkout/intent refuses a new checkout
   * meanwhile. That order's units and its claimed use of the code are the buyer's own, so they are not reported sold or used up.
   * Null otherwise.
   */
  paymentChecking: string | null;
  /**
   * POST /cart/quote (and the quote POST /checkout/intent refuses with, for a payment recorded after the fact) for a proven buyer whose
   * own checkout for these items or this code had a charge that was asked for and has just been settled (ownSettled): which order,
   * whether it was paid, and what it bought, so the open checkout can say so instead of "sold out" or "used up". Null otherwise, and
   * always null while a charge of theirs is still being checked (paymentChecking).
   */
  paymentSettled: SettledPayment | null;
}

/** How a proven buyer's own unsure payment ended (QuoteService.ownSettled). */
export interface SettledPayment {
  orderId: number;
  /** True: the money arrived and the order is theirs. False: the provider took nothing, the order was cancelled. */
  paid: boolean;
  /** The order's status now ('paid', 'preorder_reserved', 'cancelled'...). */
  status: string;
  /** What the order holds, so the website can take exactly that out of the cart once it is paid. */
  items: { variationId: string; quantity: number }[];
  /**
   * Only on a paid one whose money arrived after the order had been cancelled (a `paid_after_cancel` event, orders/paid-after-cancel.ts):
   * its units may be gone, so the shop checks them before it ships or refunds it, and the buyer's receipt promises no packing. The
   * open checkout says the same instead of "we're packing it up now". Left out otherwise, so an ordinary answer is as it was.
   */
  afterCancel?: true;
}

/** How the payment of one order the buyer named stands (QuoteService.ownPayment). */
export interface OwnPayment extends Omit<SettledPayment, 'paid'> {
  /** `unpaid`: nothing was taken for it, and nothing can be any more. `checking`: a charge of it may still go through. */
  state: 'paid' | 'refunded' | 'unpaid' | 'checking';
}

/**
 * A pickup cart priced as a sale in Calgary: Alberta's tax and no courier, whatever province, postal code or courier option came
 * with it. Throws while pickup isn't offered (switch off or no instructions). A shipped cart is returned unchanged.
 */
export function forDelivery(input: QuoteInput): QuoteInput & { pickupInstructions: string | null } {
  if (input.delivery !== 'pickup') return { ...input, delivery: 'ship', pickupInstructions: null };
  const pickupInstructions = localPickupOffered();
  if (!pickupInstructions) throw new AppError(PICKUP_OFF_MESSAGE, 400, 'PICKUP_UNAVAILABLE');
  return {
    ...input,
    country: PICKUP_PLACE.country,
    province: PICKUP_PLACE.province,
    postalCode: null,
    city: null,
    shippingOption: null,
    shippingMethod: 'standard',
    pickupInstructions,
  };
}

/**
 * The buyer's own pending checkouts that may be let go (see own-hold.ts): theirs by account ($1) or by the tab's token ($2, its
 * hash), no charge asked for yet, and holding one of these variations ($3) or this code ($4). Never a paid order, never one whose
 * charge was asked for (that is payment recovery's to settle).
 */
const OWN_RELEASABLE = `select o.id from public.orders o
    where o.status = 'pending' and o.paid_at is null
      and o.provider_metadata ->> 'capture_started_at' is null
      and (o.user_id = $1::uuid or o.provider_metadata ->> '${HOLD_TOKEN_HASH}' = $2::text)
      and (o.discount_code = $4::text
           or exists (select 1 from public.order_items oi
                       where oi.order_id = o.id and oi.square_variation_id = any($3::text[])))
    order by o.id`;

/**
 * Which of the buyer's own orders (as `o`) a quote of these variations ($3) and this code ($4) is about, for both the "still being
 * checked" answer (OWN_CHARGING) and the "it went through / it didn't" one (OWN_SETTLED), so the two can never disagree: the order holds
 * one of these variations, or used this code when the code is limited in uses or to one per customer (its use is what the order took or
 * gave back). A reusable public code is no reason to tie a different cart to the order: the buyer may check that cart out meanwhile, and
 * is never told that it was paid. (While an order's charge is unsure, beginCapture has claimed the use of any code it has, so no
 * `code_claimed` test is needed here; a cancelled order no longer carries one.)
 */
const OWN_ORDER_ABOUT = `(exists (select 1 from public.order_items oi
                  where oi.order_id = o.id and oi.square_variation_id = any($3::text[]))
       or (o.discount_code = $4::text
           and exists (select 1 from public.discount_codes d
                        where d.code = o.discount_code and (d.max_uses is not null or d.once_per_customer))))`;

/**
 * The buyer's own checkouts (by account $1 or the tab's token hash $2) whose charge is unsure (CHARGE_UNSURE, unsure-charge.ts: asked
 * for, with no definite answer yet, however long ago the checkout began) that this quote is about (OWN_ORDER_ABOUT). Their money may
 * still arrive (a Square 5xx, 409 or 429, a timeout): the payment check settles them, or staff cancel them, and the buyer must not be
 * charged a second time meanwhile (OrdersService.createFromQuote refuses a new checkout for them).
 */
const OWN_CHARGING = `select o.id from public.orders o
    where ${CHARGE_UNSURE}
      and (o.user_id = $1::uuid or o.provider_metadata ->> '${HOLD_TOKEN_HASH}' = $2::text)
      and ${OWN_ORDER_ABOUT}
    order by o.id`;

/** The order's (`o`) payment was recorded by the payment check or a provider webhook (PaymentRecoveryService.settle), not by its own answer. */
const RECOVERED = `exists (select 1 from public.order_events e
    where e.order_id = o.id and e.event_type = 'paid' and e.data ->> 'recovered_by' is not null)`;

/** Its money arrived for this order (`o`) only after it had been cancelled. */
const AFTER_CANCEL = `exists (select 1 from public.order_events e where e.order_id = o.id and e.event_type = 'paid_after_cancel')`;

/** What the order (`o`) holds, as JSON. */
const HOLDS = `(select coalesce(json_agg(json_build_object('variationId', oi.square_variation_id, 'quantity', oi.quantity) order by oi.id), '[]')
  from public.order_items oi where oi.order_id = o.id)`;

/**
 * How the buyer's latest own checkout (by account $1 or the tab's token hash $2) that this quote is about (OWN_ORDER_ABOUT, the same
 * test as OWN_CHARGING's) whose charge was asked for ended, when it was settled in the last $5 minutes (SETTLED_SHOWN_MINUTES). Only that latest one is looked at,
 * settled or not: an older order must never answer for a payment that is still unknown. A payment recorded after the fact was settled when
 * the shop recorded it (PAYMENT_RECORDED_AT), however long before that the provider took it.
 *  - paid: the money arrived (also late, on a checkout that was already cancelled: markPaid records it as paid), and the answer to
 *    the charge itself never told the browser. Proven by the tab's token (the website forgets it once a payment is answered), or, for
 *    a match by account alone, by the payment having been recorded by the payment check or a provider webhook (`recovered_by` in the
 *    'paid' event, PaymentRecoveryService.settle), so an ordinary earlier purchase of the same item is never reported as news.
 *  - not paid: cancelled with a 'payment_failed' event, the provider having taken nothing for it (and not found to hold money since).
 * Anything else is no row: still pending, or cancelled while its charge was still unsure (by staff, OrdersService.cancelUnpaid, or
 * by the hold before the unsure-charge rule, 'expired': nobody knows yet whether it was paid), or an ordinary purchase.
 */
const OWN_SETTLED = `with latest as (
  select o.* from public.orders o
   where o.provider_metadata ->> 'capture_started_at' is not null
     and (o.user_id = $1::uuid or o.provider_metadata ->> '${HOLD_TOKEN_HASH}' = $2::text)
     and ${OWN_ORDER_ABOUT}
   order by o.id desc
   limit 1)
select o.id, o.status, o.paid_at is not null as paid, o.discount_code,
       ${AFTER_CANCEL} as after_cancel,
       ${RECOVERED} as recovered,
       ${HOLDS} as items
  from latest o
 where (${PAYMENT_RECORDED_AT} > now() - make_interval(mins => $5::int)
        and o.status not in ('pending', 'cancelled', 'refunded')
        and (o.provider_metadata ->> '${HOLD_TOKEN_HASH}' = $2::text
             or ${RECOVERED}))
    or (o.status = 'cancelled' and o.paid_at is null and not ${HELD_FOR_CANCELLED}
        and exists (select 1 from public.order_events e
                     where e.order_id = o.id and e.event_type = 'payment_failed'
                       and e.created_at > now() - make_interval(mins => $5::int)))`;

/**
 * How the payment of order $3 stands, however long ago it was made, when it is the asker's own (by account $1 or the tab's token hash
 * $2). Unlike OWN_SETTLED, which has to guess which payment a cart is about, the order is named, so neither its age nor a later order
 * for the same item matters.
 *  - unpaid only when that is certain: cancelled before any charge was asked for (a cancelled order is never charged:
 *    OrdersService.beginCapture), or with every charge refused, or after the provider said it holds nothing ('payment_failed', and
 *    'sold_out' after an attempt), and not found to hold money since (however long ago: HELD_FOR_CANCELLED stops after a month, and
 *    the note is taken away once the provider says the money was returned).
 *  - no row for what nobody knows yet: pending with no charge asked for (the browser's request may still be on its way), or cancelled
 *    while its charge was unsure.
 */
const OWN_PAYMENT = `select * from (
  select o.id, o.status, ${AFTER_CANCEL} as after_cancel, ${HOLDS} as items,
         case when o.paid_at is not null then case o.status when 'refunded' then 'refunded' else 'paid' end
              when ${CHARGE_UNSURE} then 'checking'
              when o.status = 'cancelled' and o.provider_metadata ->> 'payment_held_since' is null
                   and (o.provider_metadata ->> 'capture_started_at' is null or ${EVERY_ATTEMPT_REFUSED}
                        or exists (select 1 from public.order_events e
                                    where e.order_id = o.id and e.event_type in ('payment_failed', 'sold_out'))) then 'unpaid'
         end as state
    from public.orders o
   where o.id = $3::bigint
     and (o.user_id = $1::uuid or o.provider_metadata ->> '${HOLD_TOKEN_HASH}' = $2::text)) p
 where state is not null`;

/**
 * The asker's own order was just paid for these units (ownSettled): a line that can't be had because that order took it says so,
 * instead of "sold out" as if someone else bought it. Only when that order bought at least as many as the cart asks for: a cart that
 * asks for more keeps its own warning, which says the quantity was cut. The warning's code is kept, so the cart is still updated the
 * same way.
 */
function theirOwn(
  warnings: QuoteWarning[],
  settled: SettledPayment,
  byId: Map<string, { product_name: string | null }>,
  asked: QuoteInput['items'],
) {
  const total = (list: { variationId: string; quantity: number }[], id: string) =>
    list.filter((i) => i.variationId === id).reduce((n, i) => n + Number(i.quantity), 0);
  for (const w of warnings) {
    if (w.code !== 'OUT_OF_STOCK' && w.code !== 'QTY_REDUCED') continue;
    const bought = total(settled.items, w.variationId);
    if (!bought || total(asked, w.variationId) > bought) continue;
    const name = byId.get(w.variationId)?.product_name ?? 'This item';
    w.message = `You bought ${name}: it's in your order #${settled.orderId}.`;
  }
}

/** Server-side price/stock/tax check. Never trusts prices from the browser. The rules live in quote-math.ts. */
@Injectable()
export class QuoteService {
  constructor(
    private readonly db: Db,
    private readonly store: StoreService,
    private readonly discounts: DiscountsService,
    private readonly shipping: ShippingRatesService,
    private readonly rewards: RewardsService,
    private readonly sales: SalesService,
  ) {}

  /**
   * Units of each variation that are spoken for but not yet reflected in its stock count:
   *  - open checkouts (pending orders inside the hold window, and those whose charge is unsure however old: CHARGE_UNSURE),
   *  - sales of Square-sourced items that Square hasn't reported back yet (paid after the stock
   *    snapshot was last synced). Hand-entered items sold from stock are decremented when paid, so they never appear here,
   *  - paid pre-orders of hand-entered items that have not shipped: their units come off the count when the order ships
   *    (AdminOrdersService.ship), so once the item is sold from stock they are kept for those buyers, and
   *  - with HOLD_PAYPAL_UNITS on, units of Square-sourced items that were not paid through Square (OUTSIDE_SQUARE): its count never
   *    takes those off, so they stay spoken for after a later sync, until the order is shipped;
   *    in-stock units bought beside a pre-order too, and
   *  - with ITEM_HOLDS on, units kept for a shopper who asked for the item (item-holds.ts), except `claim`'s own; with too few
   *    units for every hold, the oldest are served first.
   * `excludeOrderId` lets an order be re-checked against everyone else's holds.
   */
  async held(
    variationIds: string[],
    tx?: Queryable,
    excludeOrderId?: number,
    /** The buyer's own releasable checkouts (ownReleasable), left out the way the next checkout will cancel them. */
    alsoExclude: number[] = [],
    /** The kept items the asker proves are theirs. Those linked to the orders left out above are always theirs too. */
    claim: Pick<HoldClaim, 'tokens' | 'holdIds'> = {},
  ): Promise<Map<string, number>> {
    if (!variationIds.length) return new Map();
    const rows = await this.db.many<{ variation_id: string; held: number }>(
      `select oi.square_variation_id as variation_id, sum(oi.quantity)::int as held
         from public.order_items oi
         join public.orders o on o.id = oi.order_id
         left join public.inventory_snapshots i on i.square_variation_id = oi.square_variation_id
         left join public.catalog_products p on p.square_item_id = oi.square_item_id
        where oi.square_variation_id = any($1::text[])
          and ($2::bigint is null or o.id <> $2::bigint)
          and o.id <> all($4::bigint[])
          and (
            (o.status = 'pending' and o.created_at > now() - make_interval(mins => $3::int))
            or ${CHARGE_UNSURE}
            or (o.paid_at is not null and o.status not in ('pending', 'cancelled', 'refunded')
                and coalesce(p.source, 'square') = 'square' and i.synced_at is not null and o.paid_at > i.synced_at)
            or (p.source = 'manual' and ${RESERVED_PREORDER})
            or ($5::boolean and coalesce(p.source, 'square') = 'square' and ${OUTSIDE_SQUARE})
          )
        group by 1`,
      [variationIds, excludeOrderId ?? null, orderHoldMinutes(), alsoExclude, holdPaypalUnits()],
      tx,
    );
    const held = new Map(rows.map((r) => [r.variation_id, Number(r.held)]));
    const orderIds = [...alsoExclude, ...(excludeOrderId ? [excludeOrderId] : [])];
    const mine = { ...claim, orderIds };
    for (const [id, kept] of await unitsKept(this.db, variationIds, held, mine, tx))
      held.set(id, (held.get(id) ?? 0) + kept);
    return held;
  }

  /**
   * The ids of the buyer's own pending checkouts for these variations or this code that no charge was asked for yet (OWN_RELEASABLE).
   * A buyer who proves nothing (a guest without a valid token) has none.
   */
  async ownReleasable(
    owner: HoldOwner,
    only: { variationIds: string[]; code: string | null },
    tx?: Queryable,
  ): Promise<number[]> {
    if (!owner.userId && !owner.holdToken) return [];
    const rows = await this.db.many<{ id: number }>(
      OWN_RELEASABLE,
      [
        owner.userId,
        owner.holdToken ? holdTokenHash(owner.holdToken) : null,
        only.variationIds,
        only.code,
      ],
      tx,
    );
    return rows.map((r) => Number(r.id));
  }

  /**
   * The ids of the buyer's own pending checkouts for these variations or this (limited) code whose charge is unsure and may still go
   * through (OWN_CHARGING). A buyer who proves nothing has none.
   */
  async ownCharging(
    owner: HoldOwner,
    only: { variationIds: string[]; code: string | null },
    tx?: Queryable,
  ): Promise<number[]> {
    if (!owner.userId && !owner.holdToken) return [];
    const rows = await this.db.many<{ id: number }>(
      OWN_CHARGING,
      [
        owner.userId,
        owner.holdToken ? holdTokenHash(owner.holdToken) : null,
        only.variationIds,
        only.code,
      ],
      tx,
    );
    return rows.map((r) => Number(r.id));
  }

  /**
   * How the buyer's own latest unsure payment for these variations or this code ended, when it ended in the last day (OWN_SETTLED),
   * with the code its order used and whether its payment was recorded after the fact (by the payment check or a webhook, not by the
   * charge's own answer). A buyer who proves nothing has none.
   */
  async ownSettled(
    owner: HoldOwner,
    only: { variationIds: string[]; code: string | null },
    tx?: Queryable,
  ): Promise<(SettledPayment & { discountCode: string | null; recovered: boolean }) | null> {
    if (!owner.userId && !owner.holdToken) return null;
    const row = await this.db.one<{
      id: number;
      status: string;
      paid: boolean;
      discount_code: string | null;
      after_cancel: boolean;
      recovered: boolean;
      items: { variationId: string; quantity: number }[];
    }>(
      OWN_SETTLED,
      [
        owner.userId,
        owner.holdToken ? holdTokenHash(owner.holdToken) : null,
        only.variationIds,
        only.code,
        SETTLED_SHOWN_MINUTES,
      ],
      tx,
    );
    if (!row) return null;
    return {
      orderId: Number(row.id),
      paid: row.paid,
      status: row.status,
      items: row.items.map((i) => ({ variationId: i.variationId, quantity: Number(i.quantity) })),
      ...(row.paid && row.after_cancel ? { afterCancel: true as const } : {}),
      discountCode: row.discount_code,
      recovered: row.recovered,
    };
  }

  /**
   * How the payment of this order stands, for a buyer who proves it is theirs (OWN_PAYMENT). Null for anyone else, for an order that
   * doesn't exist, and while the shop itself can't tell: the three answers are the same, so a guessed number learns nothing.
   */
  async ownPayment(owner: HoldOwner, orderId: number): Promise<OwnPayment | null> {
    if (!owner.userId && !owner.holdToken) return null;
    const row = await this.db.one<{
      id: number;
      status: string;
      after_cancel: boolean;
      items: { variationId: string; quantity: number }[];
      state: OwnPayment['state'];
    }>(OWN_PAYMENT, [
      owner.userId,
      owner.holdToken ? holdTokenHash(owner.holdToken) : null,
      orderId,
    ]);
    if (!row) return null;
    return {
      orderId: Number(row.id),
      state: row.state,
      status: row.status,
      items: row.items.map((i) => ({ variationId: i.variationId, quantity: Number(i.quantity) })),
      ...(row.state === 'paid' && row.after_cancel ? { afterCancel: true as const } : {}),
    };
  }

  /**
   * The items kept for whoever holds these tokens: until when, and whether one can still be bought (a unit sold at a booth meanwhile is
   * gone for them too). A token that is wrong, used or past its time gives nothing.
   */
  async keptFor(tokens: string[]) {
    if (!itemHoldsOn() || !tokens.length) return [];
    const rows = await this.db.many<{
      product_id: string;
      variation_id: string;
      expires_at: string;
      quantity: number | null;
    }>(
      `select v.square_item_id as product_id, h.square_variation_id as variation_id, h.expires_at, i.quantity
         from public.item_holds h
         join public.catalog_variations v on v.square_variation_id = h.square_variation_id
         left join public.inventory_snapshots i on i.square_variation_id = h.square_variation_id
        where h.token_hash = any($1::text[]) and ${HOLD_OPEN}
        order by h.created_at, h.id`,
      [tokens.map(holdTokenHash)],
    );
    const ids = rows.map((r) => r.variation_id);
    const own = await checkoutsWithHold(this.db, tokens, ids);
    const held = await this.held(ids, undefined, undefined, own, { tokens });
    return rows.map((r) => ({
      productId: r.product_id,
      variationId: r.variation_id,
      until: r.expires_at,
      available: r.quantity === null || Number(r.quantity) > (held.get(r.variation_id) ?? 0),
    }));
  }

  /**
   * Fetches the courier rates for this cart now, outside any transaction, so that pricing the order inside one (with the stock locked)
   * reuses them instead of waiting on the courier. Best effort: a failure here just means the flat prices.
   */
  async warmShipping(input: QuoteInput) {
    await this.quote(input).catch(() => undefined);
  }

  /**
   * Takes out lines whose product asks something this buyer doesn't have (points from past orders, or enough other products in the
   * same order), with a warning saying why. Products that ask nothing are never touched.
   */
  private async checkRequirements(
    lines: QuoteLine[],
    warnings: QuoteWarning[],
    userId: string | null,
    tx?: Queryable,
  ) {
    const reqs = await this.rewards.requirementsFor(
      lines.map((l) => l.itemId),
      tx,
    );
    if (!reqs.size) return;
    const earned = userId ? await this.rewards.purchasePoints(userId, tx) : null;
    // one person, many unconfirmed accounts: a limited item asks for a confirmed email too
    const confirmed = userId ? await this.rewards.emailConfirmed(userId, tx) : false;
    // "other items" are the products that ask nothing themselves, so two gated products can't vouch for each other
    const plainCents = lines
      .filter((l) => !reqs.has(l.itemId))
      .reduce((t, l) => t + l.lineCents, 0);
    for (let i = lines.length - 1; i >= 0; i--) {
      const req = reqs.get(lines[i].itemId);
      const problem = req && requirementProblem(lines[i].name, req, earned, plainCents, confirmed);
      if (!problem) continue;
      warnings.push({ variationId: lines[i].variationId, code: 'REQUIREMENT', message: problem });
      lines.splice(i, 1);
    }
  }

  async quote(
    input: QuoteInput,
    tx?: Queryable,
    options: {
      excludeOrderId?: number;
      /** Open checkouts already holding a use of the typed code (see OrdersService.createFromQuote); they count toward its limit. */
      openCodeUses?: number;
      /**
       * POST /cart/quote: who is asking. Their own releasable checkouts (ownReleasable) don't hold stock against them, as
       * POST /checkout/intent will cancel them; nothing is changed by asking. With `releasing`, only how their unsure payment ended
       * (ownSettled) is read for them.
       */
      owner?: HoldOwner;
      /** POST /checkout/intent: the buyer's own checkouts it locked and will cancel (OrdersService.createFromQuote), left out. */
      releasing?: number[];
    } = {},
  ): Promise<Quote> {
    const { pickupInstructions, ...normalized } = forDelivery(input);
    input = normalized;
    const pickup = input.delivery === 'pickup';
    const ids = input.items.map((i) => i.variationId);
    const listed = await this.db.many<QuoteRow>(
      `select v.square_variation_id, v.square_item_id, v.name as variation_name, v.price_cents, v.is_sellable,
              p.name as product_name, p.is_active, p.is_visible,
              m.availability, m.order_by_date, m.max_per_customer,
              i.quantity as stock,
              (select pi.image_url from public.product_images pi
                where pi.square_item_id = v.square_item_id
                  and not exists (select 1 from public.website_hidden_photos w
                                   where w.square_item_id = pi.square_item_id and w.image_id = coalesce(pi.square_image_id, pi.image_url))
                order by pi.sort_order limit 1) as image_url
         from public.catalog_variations v
         join public.catalog_products p on p.square_item_id = v.square_item_id
         left join public.product_metadata m on m.square_item_id = v.square_item_id
         left join public.inventory_snapshots i on i.square_variation_id = v.square_variation_id
        where v.square_variation_id = any($1::text[])`,
      [ids],
      tx,
    );

    // a live sale event lowers a line's price by the same rule the catalog shows (Admin > Sales); the order keeps that price
    const rows = await this.sales.priceCartRows(listed, tx);
    const typedCode = input.discountCode?.trim() ? normalizeCode(input.discountCode) : null;
    const own = options.releasing
      ? options.releasing
      : options.owner
        ? [
            ...(await this.ownReleasable(
              options.owner,
              { variationIds: ids, code: typedCode },
              tx,
            )),
            ...(await checkoutsWithHold(this.db, input.itemHolds, ids, tx)),
          ]
        : [];
    // The asker's own checkout whose charge may still go through (a Square 5xx, 409 or 429): its unit and its claimed use of the code
    // are theirs, so they are not told it sold or was used up, but that it is still being checked (`paymentChecking`). Nothing is
    // freed by this: the order keeps its hold for everyone else, past the hold window too, and a new checkout is refused, until the
    // provider gives a definite answer or staff cancel the order (unsure-charge.ts).
    const charging =
      options.owner && !options.releasing
        ? [
            ...new Set([
              ...(await this.ownCharging(
                options.owner,
                { variationIds: ids, code: typedCode },
                tx,
              )),
              ...(await chargingWithHold(this.db, input.itemHolds, ids, tx)),
            ]),
          ]
        : [];
    // How the asker's own unsure payment for these ended, when nothing of theirs is still being checked (ownSettled): a paid order's
    // units and code use are taken by it, so they are named as theirs below, never as sold or used up by someone else.
    const settled =
      options.owner && !charging.length
        ? await this.ownSettled(options.owner, { variationIds: ids, code: typedCode }, tx)
        : null;
    const held = await this.held(ids, tx, options.excludeOrderId, [...own, ...charging], {
      tokens: input.itemHolds,
    });
    const [settings, tax] = await Promise.all([
      this.store.settings(tx),
      this.db.one<{ rate: number }>(
        'select rate from public.tax_rates where country = $1 and province = $2 and enabled',
        [input.country, input.province],
        tx,
      ),
    ]);

    const byId = new Map(rows.map((r) => [r.square_variation_id, r]));
    const lines: QuoteLine[] = [];
    const warnings: QuoteWarning[] = [];
    for (const { variationId, quantity } of input.items) {
      const row = byId.get(variationId);
      // gone from the catalog since it was put in the cart: the rest is priced, and the browser, which knows its name, can take it out
      if (!row) {
        warnings.push({
          variationId,
          code: 'OUT_OF_STOCK',
          message: 'An item in your cart is no longer available.',
        });
        continue;
      }
      const priced = priceCartLine(row, quantity, held.get(variationId) ?? 0);
      warnings.push(...priced.warnings);
      if (priced.line) lines.push(priced.line);
    }
    await this.checkRequirements(lines, warnings, input.userId ?? null, tx);
    if (settled?.paid) theirOwn(warnings, settled, byId, input.items);
    if (pickup && lines.some((l) => l.isPreorder))
      throw new AppError(PICKUP_PREORDER_MESSAGE, 400, 'PICKUP_UNAVAILABLE');
    const subtotal = lines.reduce((sum, l) => sum + l.lineCents, 0);
    const typed = input.discountCode?.trim();
    const rule = typed ? await this.discounts.findTyped(typed, input.address, tx) : null;
    // a use the asker's own charging checkout claimed is in `uses` already (OrdersService.beginCapture): not counted against them
    const ownClaims =
      rule && charging.length
        ? Number(
            (
              await this.db.one<{ n: number }>(
                `select count(*)::int as n from public.orders
                  where id = any($1::bigint[]) and discount_code = $2
                    and coalesce((provider_metadata ->> 'code_claimed')::boolean, false)`,
                [charging, rule.code],
                tx,
              )
            )?.n ?? 0,
          )
        : 0;
    const extraUses = (options.openCodeUses ?? 0) - ownClaims;
    const counted =
      rule && extraUses ? { ...rule, uses: Math.max(0, Number(rule.uses) + extraUses) } : rule;
    const usedByBuyer =
      !!rule?.once_per_customer &&
      (await this.discounts.usedBy(
        rule.code,
        { email: input.email ?? null, userId: input.userId ?? null },
        tx,
      ));
    const applied = typed ? applyDiscount(counted, subtotal, { usedByBuyer, pickup }) : null;
    const discount: Quote['discount'] =
      rule && applied && !applied.message
        ? {
            code: rule.code,
            label: discountLabel(rule),
            ...(rule.kind === 'shipping' ? { freeShipping: true as const } : {}),
          }
        : null;
    const discountCents = discount ? applied!.cents : 0;
    // the code's last use went to the asker's own order that was just paid
    const discountMessage =
      applied?.message && settled?.paid && rule && settled.discountCode === rule.code
        ? `That code was used on your order #${settled.orderId}.`
        : (applied?.message ?? null);
    // courier options for what can be bought (not lines that dropped out), priced with the free-shipping rule on the discounted goods
    // or the free-shipping code;
    // none at all for pickup (no courier, no threshold)
    const shipping = pickup
      ? { options: [] as ShippingOption[], live: false }
      : await this.shipping.options(
          {
            country: input.country,
            province: input.province,
            postalCode: normalizePostal(input.country, input.postalCode),
            city: input.city ?? null,
            items: lines.map((l) => ({ variationId: l.variationId, quantity: l.quantity })),
          },
          settings,
          Math.max(0, subtotal - Math.min(discountCents, subtotal)),
          tx,
          !!discount?.freeShipping,
        );
    const chosen = pickup
      ? null
      : pickOption(shipping.options, input.shippingOption, input.shippingMethod);
    return {
      lines,
      ...totalsWithShipping(lines, chosen?.cents ?? 0, Number(tax?.rate ?? 0), discountCents),
      currency: 'CAD',
      warnings,
      discount,
      discountMessage,
      shippingOptions: shipping.options,
      shippingOption: chosen,
      shippingLive: shipping.live,
      rewardPoints: await this.rewards.quotePoints(
        lines.map((l) => ({ itemId: l.itemId, lineCents: l.lineCents })),
        discountCents,
        tx,
      ),
      delivery: pickup ? 'pickup' : 'ship',
      pickupInstructions,
      paymentChecking: charging.length ? OWN_CHECKING_MESSAGE : null,
      paymentSettled: settled
        ? {
            orderId: settled.orderId,
            paid: settled.paid,
            status: settled.status,
            items: settled.items,
            ...(settled.afterCancel ? { afterCancel: true as const } : {}),
          }
        : null,
    };
  }
}
