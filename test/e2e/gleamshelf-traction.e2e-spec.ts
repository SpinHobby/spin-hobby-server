import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { address, past, startShop } from '../support/shop.js';

/**
 * The owner's Gleamshelf traction numbers (GET /admin/imports/stats, `sales`): what products added from Gleamshelf drafts sold online.
 * Seeded straight into the tables so every number can be worked out by hand below.
 */
const shop = await startShop();
afterAll(() => shop.close());
const { http, pglite, owner, staff } = shop;

let n = 0;
/** A draft that was added (or restocked into an existing product) `daysAgo` days ago. */
async function imported(
  squareItemId: string | null,
  daysAgo: number,
  how: 'added' | 'restocked' | 'draft',
) {
  n += 1;
  const { rows } = await pglite.query<{ id: string }>(
    `insert into public.product_imports (source_key, status, title, square_item_id, decided_by, decided_at)
     values ($1, $2, $3, $4, $5, $6) returning id`,
    [
      `traction-key-${String(n).padStart(4, '0')}`,
      how === 'draft' ? 'draft' : 'added',
      `Figure ${n}`,
      squareItemId,
      how === 'draft' ? null : owner.id,
      how === 'draft' ? null : past(daysAgo),
    ],
  );
  if (how !== 'draft')
    await pglite.query(
      `insert into public.admin_logs (admin_id, action, target, data, created_at) values ($1, $2, $3, '{}', $4)`,
      [owner.id, `imports.${how}`, rows[0].id, past(daysAgo)],
    );
}

/** One online order, paid `daysAgo` days ago (null: never paid), of the given lines. */
async function order(
  status: string,
  daysAgo: number | null,
  lines: { item: string; cents: number; quantity?: number }[],
) {
  const subtotal = lines.reduce((t, l) => t + l.cents * (l.quantity ?? 1), 0);
  const { rows } = await pglite.query<{ id: number }>(
    `insert into public.orders (status, provider, subtotal_cents, shipping_cents, total_cents, shipping_method, billing_email,
       billing_address, shipping_address, paid_at)
     values ($1, 'square', $2, 0, $2, 'standard', 'buyer@example.com', $3, $3, $4) returning id`,
    [status, subtotal, JSON.stringify(address), daysAgo === null ? null : past(daysAgo)],
  );
  for (const l of lines)
    await pglite.query(
      `insert into public.order_items (order_id, square_item_id, square_variation_id, name, unit_price_cents, quantity)
       values ($1, $2, $3, $2, $4, $5)`,
      [rows[0].id, l.item, `${l.item}_V`, l.cents, l.quantity ?? 1],
    );
}

interface Cohort {
  productsAdded: number;
  productsSold: number;
  units: number;
  revenueCents: number;
  medianDaysToFirstSale: number | null;
}
interface Sales {
  onlineOnly: true;
  note: string;
  window: Cohort;
  allTime: Cohort;
  revenueInWindow: { gleamshelfCents: number; onlineCents: number; share: number | null };
}
const stats = async (days = 30, who = owner) =>
  (await http.get(`/admin/imports/stats?days=${days}`).set({ Authorization: who.auth }).expect(200))
    .body as { received: number; added: number; sales?: Sales };

const zero: Cohort = {
  productsAdded: 0,
  productsSold: 0,
  units: 0,
  revenueCents: 0,
  medianDaysToFirstSale: null,
};

describe('Gleamshelf traction: what Gleamshelf-made products sold online', () => {
  it('is all zeros before anything is made or sold, and says in-person sales are left out', async () => {
    const { sales } = await stats();
    expect(sales).toEqual({
      onlineOnly: true,
      note: expect.stringContaining('in-person Square sales') as string,
      window: zero,
      allTime: zero,
      revenueInWindow: { gleamshelfCents: 0, onlineCents: 0, share: null },
    });
  });

  describe('with seeded drafts and orders', () => {
    beforeAll(async () => {
      // made by Gleamshelf inside the 30-day window
      await imported('GS_A', 10, 'added'); // sold twice: 2 days after it was added, then again
      await imported('GS_B', 5, 'added'); // never sold (a pending, unpaid order does not count)
      await imported('GS_C', 6, 'added'); // its only order was refunded
      // made by Gleamshelf before the window: sold 10 days after it was added, and again inside the window
      await imported('GS_D', 60, 'added');
      // a draft that only restocked a product the shop already had: not Gleamshelf-made
      await imported('HAND_1', 4, 'restocked');
      // still waiting in the inbox
      await imported(null, 1, 'draft');

      await order('shipped', 8, [{ item: 'GS_A', cents: 4500 }]);
      await order('paid', 3, [{ item: 'GS_A', cents: 4500, quantity: 2 }]);
      await order('pending', null, [{ item: 'GS_B', cents: 3900 }]);
      await order('refunded', 2, [{ item: 'GS_C', cents: 8000 }]);
      await order('fulfilled', 50, [{ item: 'GS_D', cents: 3000 }]);
      await order('shipped', 1.5, [
        { item: 'GS_D', cents: 3000 },
        { item: 'HAND_1', cents: 1000 },
        { item: 'OTHER', cents: 2500 },
      ]);
    });

    it('counts the window: products added, sold online, units, revenue and days to the first sale', async () => {
      const { sales } = await stats(30);
      // A, B and C were added in the window; only A sold (C's order was refunded, B's was never paid)
      expect(sales!.window).toEqual({
        productsAdded: 3,
        productsSold: 1,
        units: 3, // A sold once, then two more
        revenueCents: 13500,
        medianDaysToFirstSale: 2,
      });
    });

    it('counts all time, and leaves out the restocked product', async () => {
      const { sales } = await stats(30);
      // A and D sold (first sales 2 and 10 days after being added): the middle of 2 and 10 is 6
      expect(sales!.allTime).toEqual({
        productsAdded: 4,
        productsSold: 2,
        units: 5,
        revenueCents: 19500,
        medianDaysToFirstSale: 6,
      });
    });

    it('works out the share of online revenue paid in the window', async () => {
      const { sales } = await stats(30);
      // Gleamshelf-made: A 4500 + 9000, D 3000 (the sale 50 days ago is outside). Every online sale: that plus HAND_1 1000 and OTHER 2500.
      // The refunded 8000 and the unpaid 3900 are in neither.
      expect(sales!.revenueInWindow).toEqual({
        gleamshelfCents: 16500,
        onlineCents: 20000,
        share: 0.825,
      });
    });

    it('returns zeros for a window with nothing in it', async () => {
      const { sales } = await stats(1);
      expect(sales!.window).toEqual(zero);
      expect(sales!.revenueInWindow).toEqual({ gleamshelfCents: 0, onlineCents: 0, share: null });
      // all time does not depend on the window
      expect(sales!.allTime.productsAdded).toBe(4);
    });

    it('keeps the existing numbers beside the new ones', async () => {
      const s = await stats(30);
      expect(s.received).toBeGreaterThanOrEqual(6);
      expect(s.added).toBe(3); // the imports.added logs in the window: A, B and C (D's is older)
    });

    it('is the owner’s: staff get the draft numbers without the sales', async () => {
      const s = await stats(30, staff);
      expect(s).not.toHaveProperty('sales');
      expect(s.received).toBeGreaterThanOrEqual(6);
    });
  });
});
