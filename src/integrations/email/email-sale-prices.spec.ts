import { randomUUID } from 'node:crypto';
import { afterEach, describe, expect, it } from 'vitest';
import type { StorefrontProductRow } from '../../database/rows.js';
import { broadcastHtml } from '../../modules/broadcasts/broadcast.email.js';
import {
  setLiveSales,
  shownPrice,
  type LiveSales,
  type SaleRow,
} from '../../modules/sales/live-sales.js';
import { isLive, saleOffer, type SaleRule } from '../../modules/sales/sale-price.js';
import { EmailService } from './email.service.js';

/*
 * Every email that shows a product's price (restock alert, cart reminder, win-back, pre-order news, the answer to "find one for me")
 * quotes the price the shop shows right now: during a live sale, the sale price the product page shows (shownPrice), not the
 * regular one. Order emails print what the order was charged and are not about this.
 */

const hour = 3_600_000;
const boxingWeek: SaleRule = {
  id: 's1',
  name: 'Boxing Week',
  percentOff: 20,
  scope: 'all',
  excludePreorders: true,
  excludeOwnSale: true,
  startsAt: new Date(Date.now() - hour),
  endsAt: new Date(Date.now() + hour),
};

/** The sales module's answers for these rules, as SalesService registers them when the SALE_EVENTS switch is on. */
function liveSales(rules: SaleRule[]): LiveSales {
  const offer = (row: SaleRow) =>
    saleOffer(
      {
        id: row.id,
        priceCents: row.price_cents,
        compareAtCents: row.compare_at_cents,
        preorder: row.status === 'pre' || row.status === 'closed',
        series: row.series,
        categoryLineage: [],
        sectionText: row.category ?? '',
      },
      rules,
      Date.now(),
    );
  return {
    live: () => rules.some((r) => isLive(r, Date.now())),
    offer,
    ids: () => [],
    maxPercent: () => 0,
    fingerprint: () => '',
  };
}

const row = (over: Partial<StorefrontProductRow>) =>
  ({
    id: 'FIG',
    name: 'Miku Figure',
    images: [],
    price_cents: 10000,
    compare_at_cents: null,
    status: 'in',
    series: 'Vocaloid',
    category: 'Prize Figures',
    category_id: null,
    currency: 'CAD',
    ...over,
  }) as unknown as StorefrontProductRow;

const figure = row({});
const preorder = row({ id: 'PRE', name: 'Rin Figure', price_cents: 22900, status: 'pre' });
const email = new EmailService();
const token = randomUUID();
const everyPriceEmail = (p: StorefrontProductRow) => ({
  restock: email.restockHtml(p.name, p),
  reminder: email.cartReminderHtml([{ product: p, quantity: 1 }], token),
  win_back: email.winBackHtml([p], token),
  preorder_news: email.preorderNewsHtml([p], [{ kind: 'all', name: 'all', token }]),
  arrival_news: email.arrivalNewsHtml([p], 0, [{ name: 'Taito', token }], token),
  request: email.requestAnswerHtml(p.name, true, null, p),
  news: broadcastHtml('New this week', [p], token),
});

afterEach(() => setLiveSales(null));

describe('product prices in emails during a sale', () => {
  it('a back-in-stock email for an item in a live sale quotes the sale price, the same number the product page shows', () => {
    setLiveSales(liveSales([boxingWeek]));
    expect(shownPrice(figure).priceCents).toBe(8000); // what the catalog and the product page show
    const html = email.restockHtml(figure.name, figure);
    expect(html).toContain('$80.00 CAD');
    expect(html).not.toContain('$100.00');
  });

  it('every other email that prints a product price quotes the sale price too', () => {
    setLiveSales(liveSales([boxingWeek]));
    for (const [kind, html] of Object.entries(everyPriceEmail(figure))) {
      expect(html, kind).toContain('$80.00 CAD');
      expect(html, kind).not.toContain('$100.00');
    }
  });

  it('a product the sale leaves out (a pre-order here) keeps its own price, as on the product page', () => {
    setLiveSales(liveSales([boxingWeek]));
    expect(shownPrice(preorder).priceCents).toBe(22900);
    for (const html of Object.values(everyPriceEmail(preorder)))
      expect(html).toContain('$229.00 CAD');
  });

  it('with no sale live (or the switch off) every email quotes the regular price, as before', () => {
    setLiveSales(
      liveSales([
        {
          ...boxingWeek,
          startsAt: new Date(Date.now() + hour),
          endsAt: new Date(Date.now() + 2 * hour),
        },
      ]),
    );
    for (const html of Object.values(everyPriceEmail(figure)))
      expect(html).toContain('$100.00 CAD');
    setLiveSales(null);
    for (const html of Object.values(everyPriceEmail(figure)))
      expect(html).toContain('$100.00 CAD');
  });
});
