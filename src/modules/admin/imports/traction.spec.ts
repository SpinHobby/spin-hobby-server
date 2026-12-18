import { describe, expect, it } from 'vitest';
import { ONLINE_ONLY_NOTE, salesSummary, type MadeProduct } from './traction.js';

const made = (over: Partial<MadeProduct> = {}): MadeProduct => ({
  inWindow: true,
  daysToFirstSale: null,
  units: 0,
  revenueCents: 0,
  windowRevenueCents: 0,
  ...over,
});

describe('salesSummary', () => {
  it('is all zeros, with no median and no share, when nothing was made or sold', () => {
    const zero = {
      productsAdded: 0,
      productsSold: 0,
      units: 0,
      revenueCents: 0,
      medianDaysToFirstSale: null,
    };
    expect(salesSummary([], 0)).toEqual({
      onlineOnly: true,
      note: ONLINE_ONLY_NOTE,
      window: zero,
      allTime: zero,
      revenueInWindow: { gleamshelfCents: 0, onlineCents: 0, share: null },
    });
  });

  it('counts an unsold product as added, not sold, and keeps it out of the median', () => {
    const s = salesSummary(
      [
        made(),
        made({ daysToFirstSale: 3, units: 2, revenueCents: 9000, windowRevenueCents: 9000 }),
      ],
      12000,
    );
    expect(s.window).toEqual({
      productsAdded: 2,
      productsSold: 1,
      units: 2,
      revenueCents: 9000,
      medianDaysToFirstSale: 3,
    });
    expect(s.revenueInWindow).toEqual({ gleamshelfCents: 9000, onlineCents: 12000, share: 0.75 });
  });

  it('splits the window from all time and takes the middle of an even count', () => {
    const s = salesSummary(
      [
        made({ inWindow: false, daysToFirstSale: 10, units: 1, revenueCents: 1000 }),
        made({ daysToFirstSale: 1.04, units: 1, revenueCents: 500, windowRevenueCents: 500 }),
        made({ daysToFirstSale: 2, units: 1, revenueCents: 700, windowRevenueCents: 700 }),
      ],
      3600,
    );
    expect(s.window.productsAdded).toBe(2);
    expect(s.window.medianDaysToFirstSale).toBe(1.5);
    expect(s.allTime).toEqual({
      productsAdded: 3,
      productsSold: 3,
      units: 3,
      revenueCents: 2200,
      medianDaysToFirstSale: 2,
    });
    expect(s.revenueInWindow.share).toBe(0.333);
  });
});
