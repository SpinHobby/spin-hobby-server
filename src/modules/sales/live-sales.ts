import type { StorefrontProductRow } from '../../database/rows.js';
import type { SaleOffer } from './sale-price.js';

/*
 * Where the catalog asks about sale events without depending on the sales module (which reads the catalog's menu sections).
 * SalesService registers itself here when the server's SALE_EVENTS switch is on; while nothing is registered (switch off, or
 * a test that never starts the sales module) every answer below is "no sale", so products keep their own prices.
 */

/** The storefront row fields a sale price is worked out from. */
export type SaleRow = Pick<
  StorefrontProductRow,
  'id' | 'price_cents' | 'compare_at_cents' | 'status' | 'series' | 'category' | 'category_id'
>;

export interface LiveSales {
  /** Whether a sale is running right now (with the switch on). While none is, every price is the product's own. */
  live(): boolean;
  /** This product's price under the sales live right now, or null. */
  offer(row: SaleRow): SaleOffer | null;
  /** The products a live sale lowers right now (for the storefront's Sale section). */
  ids(): string[];
  /** The largest percent off a live sale shows on a product that can be bought now (0 when none). */
  maxPercent(): number;
  /**
   * '' with no sale live; else "<live sales>.<their prices>": changes when what the live sales cover or take off changes (for
   * the website's rebuild check), its first part only when a sale starts, ends or is edited.
   */
  fingerprint(): string;
}

let current: LiveSales | null = null;

/** Called by SalesService: `null` takes it out again. */
export function setLiveSales(live: LiveSales | null) {
  current = live;
}

/**
 * The price and struck-out price the storefront shows for this row: its own, or the live sale's. A sale's price also says when
 * it ends (`saleEndsAt`), so the Google Shopping feed and the product pages built from it stop showing it on time.
 */
export function shownPrice(row: SaleRow): {
  priceCents: number;
  compareAtCents: number | null;
  saleEndsAt?: string;
} {
  const offer = current?.offer(row);
  return offer
    ? {
        priceCents: offer.priceCents,
        compareAtCents: offer.compareAtCents,
        saleEndsAt: offer.endsAt,
      }
    : { priceCents: row.price_cents, compareAtCents: row.compare_at_cents };
}

/** Whether a sale is running right now (false while sales are off): only then can a sale price differ from the row's own. */
export const aSaleIsLive = (): boolean => current?.live() ?? false;

/** The products a live sale lowers right now (empty while sales are off or none is live). */
export const liveSaleIds = (): string[] => current?.ids() ?? [];

/** The largest percent a live sale takes off something buyable now (0 while sales are off or none is live). */
export const liveSaleMaxPercent = (): number => current?.maxPercent() ?? 0;

/** A summary of the live sales' effect ('' while sales are off). */
export const liveSaleFingerprint = (): string => current?.fingerprint() ?? '';
