import { describe, expect, it } from 'vitest';
import { GROUPS } from '../catalog/catalog.service.js';
import {
  covers,
  isLive,
  saleOffer,
  salePriceCents,
  shownPercent,
  type SaleFacts,
  type SaleRule,
} from './sale-price.js';

const START = '2026-12-26T06:00:00.000Z'; // Dec 26, 00:00 in Calgary (UTC-6 all year since 2026-03-08)
const END = '2027-01-03T06:00:00.000Z';
const at = (iso: string) => Date.parse(iso);
const DURING = at('2026-12-27T12:00:00.000Z');

const sale = (over: Partial<SaleRule> = {}): SaleRule => ({
  id: 'a',
  name: 'Boxing Week',
  percentOff: 20,
  scope: 'all',
  excludePreorders: true,
  excludeOwnSale: true,
  startsAt: START,
  endsAt: END,
  ...over,
});
const product = (over: Partial<SaleFacts> = {}): SaleFacts => ({
  id: 'P1',
  priceCents: 5000,
  compareAtCents: null,
  preorder: false,
  series: 'Vocaloid',
  categoryLineage: ['cat-figures', 'cat-prize'],
  sectionText: 'Figures › Prize Figures Prize Figures',
  ...over,
});

describe('salePriceCents', () => {
  it('takes the percent off in whole cents, rounding the cents taken off down', () => {
    expect(salePriceCents(5000, 20)).toBe(4000);
    expect(salePriceCents(999, 20)).toBe(800); // 199.8 cents off -> 199
    expect(salePriceCents(1, 50)).toBe(1); // never free
    expect(salePriceCents(3, 99)).toBe(1);
    expect(salePriceCents(22900, 15)).toBe(19465);
  });

  it('ignores a percent that is not a whole 1 to 99, and a price that is not above zero', () => {
    expect(salePriceCents(5000, 0)).toBe(5000);
    expect(salePriceCents(5000, 100)).toBe(5000);
    expect(salePriceCents(5000, 150)).toBe(5000);
    expect(salePriceCents(5000, -10)).toBe(5000);
    expect(salePriceCents(5000, 12.5)).toBe(5000);
    expect(salePriceCents(0, 20)).toBe(0);
  });
});

describe('isLive', () => {
  it('starts exactly at the start and ends just before the end', () => {
    expect(isLive(sale(), at(START) - 1)).toBe(false);
    expect(isLive(sale(), at(START))).toBe(true);
    expect(isLive(sale(), at(END) - 1)).toBe(true);
    expect(isLive(sale(), at(END))).toBe(false);
    expect(isLive(sale(), new Date(DURING))).toBe(true);
  });
});

describe('covers', () => {
  it('covers a menu section by the same category pattern the storefront menu uses', () => {
    const figures = sale({ scope: 'section', sectionPattern: GROUPS.figures.pattern });
    expect(covers(figures, product())).toBe(true);
    expect(covers(figures, product({ sectionText: ' Plushies' }))).toBe(false);
    // Postgres word boundaries (\m, \M) work the same here: "Music CD" is media, "Acdc" is not
    const media = sale({ scope: 'section', sectionPattern: GROUPS.media.pattern });
    expect(covers(media, product({ sectionText: 'Music CD' }))).toBe(true);
    expect(covers(media, product({ sectionText: 'Acdc' }))).toBe(false);
  });

  it('covers a category with its subcategories, a series by name, and hand-picked products', () => {
    expect(covers(sale({ scope: 'category', categoryId: 'cat-figures' }), product())).toBe(true);
    expect(covers(sale({ scope: 'category', categoryId: 'cat-plush' }), product())).toBe(false);
    expect(covers(sale({ scope: 'series', series: '  vocaloid ' }), product())).toBe(true);
    expect(covers(sale({ scope: 'series', series: 'Re:Zero' }), product())).toBe(false);
    expect(covers(sale({ scope: 'series', series: '' }), product({ series: '' }))).toBe(false);
    expect(covers(sale({ scope: 'products', productIds: ['P1'] }), product())).toBe(true);
    expect(covers(sale({ scope: 'products', productIds: ['P2'] }), product())).toBe(false);
  });
});

describe('saleOffer', () => {
  it('is null before the start and from the end on, and the sale price in between', () => {
    expect(saleOffer(product(), [sale()], at(START) - 1)).toBeNull();
    expect(saleOffer(product(), [sale()], at(START))).toEqual({
      saleId: 'a',
      saleName: 'Boxing Week',
      percentOff: 20,
      priceCents: 4000,
      compareAtCents: 5000,
      endsAt: END,
    });
    expect(saleOffer(product(), [sale()], at(END))).toBeNull();
    expect(saleOffer(product(), [], DURING)).toBeNull();
  });

  it('gives the buyer the best price where sales overlap', () => {
    const ten = sale({ id: 'ten', percentOff: 10 });
    const thirty = sale({ id: 'thirty', percentOff: 30, scope: 'series', series: 'Vocaloid' });
    const later = sale({ id: 'later', percentOff: 50, startsAt: '2027-01-01T00:00:00Z' });
    expect(saleOffer(product(), [ten, thirty, later], DURING)).toMatchObject({
      saleId: 'thirty',
      priceCents: 3500,
    });
    expect(saleOffer(product({ series: 'Other' }), [ten, thirty], DURING)?.saleId).toBe('ten');
    // once the deeper one is live it wins
    expect(saleOffer(product(), [ten, thirty, later], at('2027-01-02T00:00:00Z'))?.priceCents).toBe(
      2500,
    );
    // equal percents: the one ending first, then the lower id, whatever the order given
    const a = sale({ id: 'b', endsAt: '2027-01-02T00:00:00Z' });
    const b = sale({ id: 'c' });
    expect(saleOffer(product(), [b, a], DURING)?.saleId).toBe('b');
    expect(saleOffer(product(), [sale({ id: 'z' }), sale({ id: 'y' })], DURING)?.saleId).toBe('y');
  });

  it('leaves pre-orders and products with their own lower price out when the sale says so', () => {
    const pre = product({ preorder: true });
    const own = product({ priceCents: 6400, compareAtCents: 7900 });
    expect(saleOffer(pre, [sale()], DURING)).toBeNull();
    expect(saleOffer(own, [sale()], DURING)).toBeNull();
    expect(saleOffer(pre, [sale({ excludePreorders: false })], DURING)?.priceCents).toBe(4000);
    // a further percent off its own price, still showing its own (higher) struck-out price
    expect(saleOffer(own, [sale({ excludeOwnSale: false })], DURING)).toMatchObject({
      priceCents: 5120,
      compareAtCents: 7900,
    });
    // a struck-out price at or under the price is no sale of its own
    expect(saleOffer(product({ compareAtCents: 5000 }), [sale()], DURING)?.priceCents).toBe(4000);
  });

  it('never lowers a product with no price, and does nothing for a 0 or 100 percent sale', () => {
    expect(saleOffer(product({ priceCents: 0 }), [sale()], DURING)).toBeNull();
    expect(saleOffer(product(), [sale({ percentOff: 0 })], DURING)).toBeNull();
    expect(saleOffer(product(), [sale({ percentOff: 100 })], DURING)).toBeNull();
    // a bad sale never hides a good one
    expect(
      saleOffer(product(), [sale({ id: 'bad', percentOff: 100 }), sale({ id: 'ok' })], DURING)
        ?.saleId,
    ).toBe('ok');
  });

  it('shows the percent the storefront works out from the two prices', () => {
    expect(shownPercent(saleOffer(product({ priceCents: 999 }), [sale()], DURING)!)).toBe(20);
    expect(shownPercent({ priceCents: 5000, compareAtCents: 5000 })).toBe(0);
  });
});
