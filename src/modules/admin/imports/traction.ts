/**
 * What happened to Gleamshelf-made products after they were added: how many sold online, for how much, and how soon. The owner's
 * traction numbers on Admin > Dashboard > "Gleamshelf" (ImportsStatsService). Online orders only: in-person Square sales (the till,
 * conventions) are not in order_items, so they cannot be counted here.
 */

/** One Gleamshelf-made product, as the stats query reads it (no names: only times and sums). */
export interface MadeProduct {
  /** Added within the dashboard's window. */
  inWindow: boolean;
  /** Days from being added to its first paid online sale; null when it has not sold online. */
  daysToFirstSale: number | null;
  /** Units and revenue (cents) of its paid, non-refunded online sales since it was added, all time. */
  units: number;
  revenueCents: number;
  /** Revenue (cents) of those sales paid within the window, whenever the product was added. */
  windowRevenueCents: number;
}

export interface CohortSales {
  /** Gleamshelf-made products added to the shop. */
  productsAdded: number;
  /** Of those, how many have sold online at least once. */
  productsSold: number;
  units: number;
  revenueCents: number;
  /** Median days from added to first online sale, of those that sold; null when none has. */
  medianDaysToFirstSale: number | null;
}

export const ONLINE_ONLY_NOTE =
  'Online orders only: in-person Square sales are not recorded with the website’s orders, so they are not counted.';

const median = (values: number[]) => {
  if (!values.length) return null;
  const s = [...values].sort((a, b) => a - b);
  const mid = Math.floor(s.length / 2);
  return s.length % 2 ? s[mid] : (s[mid - 1] + s[mid]) / 2;
};

function cohort(products: MadeProduct[]): CohortSales {
  const sold = products.filter((p) => p.daysToFirstSale !== null);
  const days = median(sold.map((p) => p.daysToFirstSale!));
  return {
    productsAdded: products.length,
    productsSold: sold.length,
    units: products.reduce((t, p) => t + p.units, 0),
    revenueCents: products.reduce((t, p) => t + p.revenueCents, 0),
    medianDaysToFirstSale: days === null ? null : Math.round(days * 10) / 10,
  };
}

/**
 * `window` and `allTime` follow the products added in that time to today (sales made after the window count: they are what those
 * listings earned). `revenueInWindow` is by the day of the sale instead: of every online sale paid in the window, the share that was
 * of a Gleamshelf-made product. Revenue is the item lines (price × quantity), before an order's discount code, shipping and tax, on both
 * sides of the share.
 */
export function salesSummary(products: MadeProduct[], onlineRevenueCents: number) {
  const gleamshelfCents = products.reduce((t, p) => t + p.windowRevenueCents, 0);
  return {
    onlineOnly: true as const,
    note: ONLINE_ONLY_NOTE,
    window: cohort(products.filter((p) => p.inWindow)),
    allTime: cohort(products),
    revenueInWindow: {
      gleamshelfCents,
      onlineCents: onlineRevenueCents,
      // null when nothing sold online in the window (a share of nothing is not 0%)
      share: onlineRevenueCents
        ? Math.round((gleamshelfCents / onlineRevenueCents) * 1000) / 1000
        : null,
    },
  };
}

export type SalesSummary = ReturnType<typeof salesSummary>;
