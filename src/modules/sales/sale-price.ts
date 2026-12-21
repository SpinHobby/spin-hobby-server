/*
 * Sale events: the one rule for what a product costs while a scheduled sale covers it. Kept free of the database so it can be
 * tested on its own; the catalog (every product the storefront receives), the cart quote and so the order all call saleOffer().
 *
 * - A sale is live from `startsAt` (inclusive) to `endsAt` (exclusive). Nothing else starts or ends it: no job has to run.
 * - The sale price is the base price less `percentOff`, with the cents taken off rounded DOWN (20% off $9.99 takes $1.99 off,
 *   leaving $8.00). With a whole percent from 1 to 99 the price is never zero or below; any other percent is ignored, so a bad
 *   row can never give a product away.
 * - Where sales overlap, the buyer gets the best price: the highest percent (then the one ending first, then the lower id,
 *   so the choice never flickers).
 * - The base price is the price the product sells at today (Square's price). A sale never changes it, in Square or here.
 * - The storefront shows a sale the way it shows a hand-set sale price: `priceCents` is what is charged, `compareAtCents` the
 *   higher price struck out. A product that already has its own lower price keeps its own struck-out price when a sale
 *   (one that does not leave such products out) takes a further percent off.
 */

/** What a sale covers. */
export type SaleScope = 'all' | 'section' | 'category' | 'series' | 'products';

/** A sale as the pricing needs it. */
export interface SaleRule {
  id: string;
  name: string;
  /** A whole number from 1 to 99 (the admin accepts 1 to 90); anything else makes the sale do nothing. */
  percentOff: number;
  scope: SaleScope;
  /** scope 'section': the storefront menu section's category pattern (a Postgres-style regular expression, matched case-blind). */
  sectionPattern?: string | null;
  /** scope 'category': the shop category; its subcategories are covered too. */
  categoryId?: string | null;
  /** scope 'series': the series name (case and outer spaces ignored). */
  series?: string | null;
  /** scope 'products': the products picked by hand (item ids). */
  productIds?: string[] | null;
  /** Pre-orders keep their price. */
  excludePreorders: boolean;
  /** Products that already have their own lower price (a struck-out price set by hand) keep it. */
  excludeOwnSale: boolean;
  startsAt: string | Date;
  endsAt: string | Date;
}

/** What the pricing needs to know about one product. */
export interface SaleFacts {
  id: string;
  /** The price it sells at without the sale, in cents. */
  priceCents: number;
  /** Its own struck-out price, if it has one. */
  compareAtCents: number | null;
  preorder: boolean;
  series: string | null;
  /** Its shop category and every category above it. */
  categoryLineage: string[];
  /** The text the menu sections match: the category path and the category name. */
  sectionText: string;
}

/** A product's price while a sale covers it. */
export interface SaleOffer {
  saleId: string;
  saleName: string;
  percentOff: number;
  /** What is charged. */
  priceCents: number;
  /** The higher price shown struck out. */
  compareAtCents: number;
  endsAt: string;
}

const time = (t: string | Date) => (t instanceof Date ? t.getTime() : Date.parse(t));

/** Whether a sale's percent is one the pricing honours (a whole 1 to 99). */
export const validPercent = (p: number) => Number.isInteger(p) && p >= 1 && p <= 99;

/** The price less a whole percent, the cents taken off rounded down. A percent outside 1 to 99 leaves the price as it is. */
export function salePriceCents(baseCents: number, percentOff: number): number {
  const base = Math.round(Number(baseCents));
  if (!(base > 0) || !validPercent(percentOff)) return base;
  return base - Math.floor((base * percentOff) / 100);
}

/** Whether the sale is running at `at`: from its start, up to (not including) its end. */
export function isLive(sale: Pick<SaleRule, 'startsAt' | 'endsAt'>, at: Date | number): boolean {
  const now = typeof at === 'number' ? at : at.getTime();
  return time(sale.startsAt) <= now && now < time(sale.endsAt);
}

/** A storefront section pattern as a JavaScript expression: Postgres's word boundaries (\m, \M) become \b. */
const sectionExpressions = new Map<string, RegExp>();
function sectionRegExp(pattern: string): RegExp {
  let re = sectionExpressions.get(pattern);
  if (!re) {
    re = new RegExp(pattern.replace(/\\[mM]/g, '\\b'), 'i');
    sectionExpressions.set(pattern, re);
  }
  return re;
}

const norm = (s: string | null | undefined) => (s ?? '').trim().toLowerCase();

/** Whether the sale's choice of products takes this one in (before its exclusions). */
export function covers(sale: SaleRule, p: SaleFacts): boolean {
  switch (sale.scope) {
    case 'all':
      return true;
    case 'section':
      return !!sale.sectionPattern && sectionRegExp(sale.sectionPattern).test(p.sectionText);
    case 'category':
      return !!sale.categoryId && p.categoryLineage.includes(sale.categoryId);
    case 'series':
      return !!norm(sale.series) && norm(sale.series) === norm(p.series);
    case 'products':
      return (sale.productIds ?? []).includes(p.id);
    default:
      return false;
  }
}

/** Whether the product already has its own lower price (a struck-out price above what it sells at). */
const hasOwnSale = (p: SaleFacts) =>
  p.compareAtCents != null && Number(p.compareAtCents) > Number(p.priceCents);

/** Whether this sale lowers this product's price at `at`. */
export function applies(sale: SaleRule, p: SaleFacts, at: Date | number): boolean {
  if (!validPercent(sale.percentOff) || !isLive(sale, at)) return false;
  if (!(Number(p.priceCents) > 0)) return false; // no online price: never sold for a percent of nothing
  if (sale.excludePreorders && p.preorder) return false;
  if (sale.excludeOwnSale && hasOwnSale(p)) return false;
  return covers(sale, p);
}

/** The best live sale for the buyer: highest percent, then ending first, then lowest id. */
function better(a: SaleRule, b: SaleRule) {
  if (a.percentOff !== b.percentOff) return a.percentOff > b.percentOff;
  if (time(a.endsAt) !== time(b.endsAt)) return time(a.endsAt) < time(b.endsAt);
  return a.id < b.id;
}

/**
 * THE sale price rule: the product's price at `at` under the given sales, or null when none of them lowers it (then the
 * product sells at `priceCents`, as it does with no sales at all).
 */
export function saleOffer(
  p: SaleFacts,
  sales: readonly SaleRule[],
  at: Date | number,
): SaleOffer | null {
  let best: SaleRule | null = null;
  for (const sale of sales) if (applies(sale, p, at) && (!best || better(sale, best))) best = sale;
  if (!best) return null;
  const base = Math.round(Number(p.priceCents));
  return {
    saleId: best.id,
    saleName: best.name,
    percentOff: best.percentOff,
    priceCents: salePriceCents(base, best.percentOff),
    compareAtCents: Math.max(base, Math.round(Number(p.compareAtCents ?? 0))),
    endsAt: new Date(time(best.endsAt)).toISOString(),
  };
}

/** The percent a struck-out price shows, worked out as the storefront and the homepage's "Up to X% off" do. */
export const shownPercent = (o: Pick<SaleOffer, 'priceCents' | 'compareAtCents'>) =>
  o.compareAtCents > o.priceCents ? Math.round((1 - o.priceCents / o.compareAtCents) * 100) : 0;
