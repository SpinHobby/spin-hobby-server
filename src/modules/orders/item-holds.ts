import { itemHoldsOn, orderHoldMinutes } from '../../config/orders.config.js';
import type { Db, Queryable } from '../../database/db.service.js';
import { holdToken, holdTokenHash } from './own-hold.js';
import { CHARGE_UNSURE } from './unsure-charge.js';

/*
 * A found item kept for the shopper who asked for it (ITEM_HOLDS=on). Staff choose the person and the days in Admin > Requests, and
 * the email's link carries a token, made and stored as in own-hold.ts (only its hash is kept). Until the time passes, the unit counts
 * as spoken for (QuoteService.held) for everyone whose quote or checkout does not carry the token. A hold never creates stock: a unit
 * sold at a booth meanwhile is gone for its shopper too.
 *
 * A checkout made with the token is linked to the hold (order_id). While that order holds the unit itself (waiting to be paid, or its
 * charge unsure, however long), the hold is not counted beside it; when the order lets go unpaid, the hold counts again until its time.
 * The payment closes it (closeItemHolds). Several holds on one item are served oldest first, so when units are short the first kept is
 * the one that can still be bought.
 *
 * While the setting is off nothing here is asked of the database, and holds made before count for nothing.
 */

/** The most days staff can keep an item. */
export const MAX_HOLD_DAYS = 7;
/** The most tokens one request may carry (a shopper with several kept items). */
const MAX_TOKENS = 10;

/** The provider_metadata key of an order made with a hold's token: the ids of the holds its payment closes. */
export const ITEM_HOLD_IDS = 'item_hold_ids';

/** The DTO rule: the well-formed tokens of a list, once each; anything else counts as none, never as an error. */
export function itemHoldTokens(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  const good = value.slice(0, MAX_TOKENS).filter((v): v is string => holdToken(v) !== null);
  return [...new Set(good)];
}

const hashes = (tokens: string[] | null | undefined) => (tokens ?? []).map(holdTokenHash);

/** The hold (as `h`) still keeps its unit. */
export const HOLD_OPEN = '(h.ended_at is null and h.expires_at > now())';

/** The order (as `o`) holds its units itself, by the rule QuoteService.held counts unpaid orders with (`minutes`: SQL of the window). */
export const checkoutHolds = (minutes: string) =>
  `coalesce((o.status = 'pending' and o.created_at > now() - make_interval(mins => ${minutes}::int)) or ${CHARGE_UNSURE}, false)`;

/** Whose holds do not count against the asker: by token, by the hold's id, or by an order of theirs that was made with it. */
export interface HoldClaim {
  tokens?: string[] | null;
  holdIds?: string[];
  orderIds?: number[];
}

/**
 * Units of each variation kept by open holds that the asker cannot have, for QuoteService.held. The stock that is not in a checkout
 * (`inCheckouts`: units per variation) serves the holds oldest first; the asker can have their own holds that are served, and what no
 * hold needs. So an earlier hold goes before a later one, but only for its own unit. An asker with no hold has every hold against them.
 */
export async function unitsKept(
  db: Db,
  variationIds: string[],
  inCheckouts: Map<string, number>,
  mine: HoldClaim = {},
  tx?: Queryable,
): Promise<Map<string, number>> {
  if (!itemHoldsOn() || !variationIds.length) return new Map();
  // every hold is for one unit (a check on the table); one whose unit is in a checkout counted in `inCheckouts` is left out here
  const rows = await db.many<{ variation_id: string; stock: number | null; own: boolean[] }>(
    `with open_holds as (
       select h.id, h.square_variation_id, h.created_at,
              coalesce(h.order_id = any($4::bigint[]), false) as order_left_out,
              (h.token_hash = any($2::text[]) or h.id = any($3::uuid[])) as claimed,
              ${checkoutHolds('$5')} as in_order
         from public.item_holds h
         left join public.orders o on o.id = h.order_id
        where h.square_variation_id = any($1::text[]) and ${HOLD_OPEN})
     select h.square_variation_id as variation_id, max(i.quantity) as stock,
            json_agg(h.claimed or h.order_left_out order by h.created_at, h.id) as own
       from open_holds h
       left join public.inventory_snapshots i on i.square_variation_id = h.square_variation_id
      where h.order_left_out or not h.in_order
      group by 1`,
    [
      variationIds,
      hashes(mine.tokens),
      mine.holdIds ?? [],
      mine.orderIds ?? [],
      orderHoldMinutes(),
    ],
    tx,
  );
  return new Map(
    rows.map((r) => {
      const left =
        r.stock === null ? null : Number(r.stock) - (inCheckouts.get(r.variation_id) ?? 0);
      return [r.variation_id, keptFromAsker(r.own, left)];
    }),
  );
}

/** How many of `left` units (null: not counted) the asker must leave for others. `own`: the holds, oldest first, true for theirs. */
export function keptFromAsker(own: boolean[], left: number | null): number {
  const others = own.filter((o) => !o).length;
  if (left === null) return others;
  const served = own.slice(0, Math.max(0, left)).filter(Boolean).length;
  return served ? Math.min(others, left - served) : others;
}

/**
 * The unpaid checkouts made with these tokens that no charge was asked for yet: the link works on any device, so one left behind in
 * another browser does not block its shopper (let go as in own-hold.ts, where the caller locks and checks them again).
 */
export async function checkoutsWithHold(
  db: Db,
  tokens: string[] | null | undefined,
  variationIds: string[],
  tx?: Queryable,
): Promise<number[]> {
  if (!itemHoldsOn() || !tokens?.length) return [];
  const rows = await db.many<{ id: number }>(
    `select o.id from public.item_holds h join public.orders o on o.id = h.order_id
      where h.token_hash = any($1::text[]) and h.square_variation_id = any($2::text[]) and ${HOLD_OPEN}
        and o.status = 'pending' and o.paid_at is null
        and o.provider_metadata ->> 'capture_started_at' is null
      order by o.id`,
    [hashes(tokens), variationIds],
    tx,
  );
  return rows.map((r) => Number(r.id));
}

/**
 * The checkouts made with these tokens whose charge is unsure, also after the hold's own time: their shopper, in whichever browser, is
 * told the payment is still being checked and is not charged a second time (as QuoteService.ownCharging does by account or tab).
 */
export async function chargingWithHold(
  db: Db,
  tokens: string[] | null | undefined,
  variationIds: string[],
  tx?: Queryable,
): Promise<number[]> {
  if (!itemHoldsOn() || !tokens?.length) return [];
  const rows = await db.many<{ id: number }>(
    `select o.id from public.item_holds h join public.orders o on o.id = h.order_id
      where h.token_hash = any($1::text[]) and h.square_variation_id = any($2::text[]) and ${CHARGE_UNSURE}
      order by o.id`,
    [hashes(tokens), variationIds],
    tx,
  );
  return rows.map((r) => Number(r.id));
}

/**
 * Links the asker's open holds on these variations to the order just made, and notes them on it. A hold whose earlier order still
 * holds the unit (its charge is unsure) stays with that one. Run after the asker's replaced checkouts were cancelled.
 */
export async function linkItemHolds(
  db: Db,
  orderId: number,
  variationIds: string[],
  mine: HoldClaim,
  tx: Queryable,
): Promise<void> {
  if (!itemHoldsOn() || (!mine.tokens?.length && !mine.orderIds?.length)) return;
  const linked = await db.many<{ id: string }>(
    `update public.item_holds h set order_id = $1
      where h.square_variation_id = any($2::text[]) and ${HOLD_OPEN}
        and (h.token_hash = any($3::text[]) or h.order_id = any($4::bigint[]))
        and not exists (select 1 from public.orders o where o.id = h.order_id and ${checkoutHolds('$5')})
      returning h.id`,
    [orderId, variationIds, hashes(mine.tokens), mine.orderIds ?? [], orderHoldMinutes()],
    tx,
  );
  if (linked.length)
    await db.exec(
      'update public.orders set provider_metadata = provider_metadata || jsonb_build_object($2::text, $3::jsonb) where id = $1',
      [orderId, ITEM_HOLD_IDS, JSON.stringify(linked.map((r) => r.id))],
      tx,
    );
}

/** Closes the holds an order was made with, as its payment is recorded (also one whose time passed while the payment was unsure). */
export async function closeItemHolds(
  db: Db,
  orderId: number,
  meta: Record<string, unknown> | null | undefined,
  tx: Queryable,
): Promise<void> {
  const ids = meta?.[ITEM_HOLD_IDS];
  if (!Array.isArray(ids) || !ids.length) return;
  await db.exec(
    `update public.item_holds set ended_at = now(), ended_reason = 'bought', order_id = $2
      where id = any($1::uuid[]) and ended_reason is distinct from 'bought'`,
    [ids, orderId],
    tx,
  );
}

/** What the storefront is told of a product's stock. */
interface Shown {
  variationId: string | null;
  status: string;
  stockCount: number | null;
}

/**
 * Products as every shopper sees them while units are kept: the count without the kept units, and sold out with `kept: true` when
 * none is left. Shoppers' pages are the same for everyone; the chosen shopper's own page asks QuoteService.keptFor.
 */
export async function withoutKept<T extends Shown>(
  db: Db,
  products: T[],
): Promise<(T & { kept?: true })[]> {
  if (!itemHoldsOn()) return products;
  const counted = products.filter(
    (p) => p.variationId && p.stockCount !== null && ['in', 'low'].includes(p.status),
  );
  if (!counted.length) return products;
  const rows = await db.many<{ id: string; kept: number }>(
    `select h.square_variation_id as id, sum(h.quantity)::int as kept from public.item_holds h
      where h.square_variation_id = any($1::text[]) and ${HOLD_OPEN} group by 1`,
    [[...new Set(counted.map((p) => p.variationId))]],
  );
  if (!rows.length) return products;
  const kept = new Map(rows.map((r) => [r.id, Number(r.kept)]));
  return products.map((p) => {
    const n = counted.includes(p) ? (kept.get(p.variationId!) ?? 0) : 0;
    if (!n) return p;
    const left = Math.max(0, p.stockCount! - n);
    return left
      ? { ...p, stockCount: left }
      : { ...p, stockCount: 0, status: 'out', kept: true as const };
  });
}
