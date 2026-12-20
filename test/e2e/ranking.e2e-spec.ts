import { afterAll, describe, expect, it } from 'vitest';
import { seedProduct } from '../support/harness.js';
import { address, past, startShop } from '../support/shop.js';

// The shop's sample products: FIG1 (Re:Zero pre-order, older ranking #1), PRZ1 (Vocaloid, in stock, older ranking #2), CHB1, BDG1
// (sold out), OLD1 and HID1 (hidden), none of them sold yet.
const shop = await startShop();
afterAll(shop.close);
const { http, pglite } = shop;

/** Paid orders `daysAgo` days ago, one per item, `units` of each. */
async function sold(itemIds: string[], daysAgo: number, units = 1) {
  for (const id of itemIds) {
    const { rows } = await pglite.query<{ id: number }>(
      `insert into public.orders (status, provider, subtotal_cents, shipping_cents, total_cents, shipping_method, billing_email,
         billing_address, shipping_address, paid_at)
       values ('shipped', 'square', 1000, 0, 1000, 'standard', 'buyer@example.com', $1, $1, $2) returning id`,
      [JSON.stringify(address), past(daysAgo)],
    );
    await pglite.query(
      `insert into public.order_items (order_id, square_item_id, square_variation_id, name, unit_price_cents, quantity)
       values ($1, $2, $3, $2, 1000, $4)`,
      [rows[0].id, id, `${id}_V`, units],
    );
  }
}

const home = async () =>
  (await http.get('/homepage').expect(200)).body.ranking as {
    id: string;
    rank: number;
    status: string;
  }[];
const ids = (items: { id: string }[]) => items.map((p) => p.id);

describe('weekly ranking', () => {
  it('with no sales and no stored ranks, is empty (the home page then hides it) rather than a made-up list', async () => {
    const saved = (await pglite.query('select square_item_id, rank from public.sales_stats')).rows;
    await pglite.query('delete from public.sales_stats');
    try {
      expect(await home()).toEqual([]);
      expect((await http.get('/products/ranking').expect(200)).body).toMatchObject({
        items: [],
        total: 0,
      });
    } finally {
      for (const r of saved as { square_item_id: string; rank: number }[])
        await pglite.query(
          'insert into public.sales_stats (square_item_id, rank) values ($1, $2)',
          [r.square_item_id, r.rank],
        );
    }
  });

  it('with no sales at all, keeps the older per-product ranking, numbered by place', async () => {
    const ranking = await home();
    expect(ids(ranking)).toEqual(['FIG1', 'PRZ1']);
    expect(ranking.map((p) => p.rank)).toEqual([1, 2]);
  });

  it('counts sales by series, one place per series, and puts what cannot be bought after everything that can', async () => {
    const goods = { category: 'Goods', priceCents: 1500 };
    // Frieren: three products, the one that sold is now gone
    await seedProduct(pglite, {
      id: 'FRN1',
      name: 'Frieren Badge',
      series: 'Frieren',
      stock: 1,
      ...goods,
    });
    await seedProduct(pglite, {
      id: 'FRN2',
      name: 'Frieren Keychain',
      series: 'Frieren',
      stock: 1,
      ...goods,
    });
    await seedProduct(pglite, {
      id: 'FRN3',
      name: 'Frieren Stand',
      series: 'Frieren',
      stock: 0,
      ...goods,
    });
    await pglite.query(
      "update public.catalog_products set created_at = $1 where square_item_id = 'FRN1'",
      [past(30)],
    );
    // the week's best seller, but every product of its series is sold out
    await seedProduct(pglite, {
      id: 'CSM1',
      name: 'Chainsaw Man Figure',
      series: 'Chainsaw Man',
      stock: 0,
      ...goods,
    });
    // sold a month ago, nothing this week
    await seedProduct(pglite, {
      id: 'SPY1',
      name: 'Spy x Family Mug',
      series: 'Spy x Family',
      stock: 3,
      ...goods,
    });
    // no series and no character: it stands alone
    await seedProduct(pglite, {
      id: 'TOOL1',
      name: 'Nippers',
      category: 'Tools',
      priceCents: 2500,
      stock: 4,
    });

    await sold(['CSM1'], 2, 5);
    await sold(['FRN3'], 3, 3);
    await sold(['PRZ1'], 1, 1);
    await sold(['SPY1'], 30, 2);

    const ranking = await home();
    // Frieren (3 this week) shown by an in-stock product (the newest), then Vocaloid (1), then Spy x Family (2 this month), then
    // Re:Zero (older ranking only); Chainsaw Man sold most but cannot be bought, so it comes last
    expect(ids(ranking)).toEqual(['FRN2', 'PRZ1', 'SPY1', 'FIG1', 'CSM1']);
    expect(ranking.map((p) => p.rank)).toEqual([1, 2, 3, 4, 5]);
    expect(ranking.filter((p) => p.id.startsWith('FRN'))).toHaveLength(1);

    // the full list pages the same order
    const all = (await http.get('/products/ranking').expect(200)).body;
    expect(ids(all.items)).toEqual(['FRN2', 'PRZ1', 'SPY1', 'FIG1', 'CSM1']);
    expect(all.total).toBe(5);
    const first = (await http.get('/products/ranking?limit=2').expect(200)).body;
    expect(ids(first.items)).toEqual(['FRN2', 'PRZ1']);
    expect(first.cursor).toBe('2');
    const next = (await http.get('/products/ranking?limit=2&cursor=2').expect(200)).body;
    expect(ids(next.items)).toEqual(['SPY1', 'FIG1']);
  });

  it('a series selling two products does not take two places', async () => {
    await sold(['FRN1', 'FRN2'], 1, 1); // both Frieren products still in stock sell (then restocked)
    await pglite.query(
      "update public.inventory_snapshots set quantity = 1 where square_variation_id in ('FRN1_V', 'FRN2_V')",
    );
    await sold(['TOOL1'], 1, 1);
    const all = ids((await http.get('/products/ranking').expect(200)).body.items);
    expect(all.filter((id) => id.startsWith('FRN'))).toHaveLength(1);
    expect(all).toContain('TOOL1');
    expect(all.at(-1)).toBe('CSM1');
  });

  it('a quiet week still has a list, from the last two months, buyable first', async () => {
    await pglite.query("update public.orders set paid_at = paid_at - interval '20 days'");
    const ranking = await home();
    expect(ranking).toHaveLength(5);
    // Frieren 5, then Spy x Family 2 (30 days ago, now 50), Vocaloid 1, Nippers 1 (tie broken by the older ranking, then id)
    expect(ids(ranking)).toEqual(['FRN2', 'SPY1', 'PRZ1', 'TOOL1', 'FIG1']);
    // sold-out Chainsaw Man is left out: five buyable products fill the list
    expect(ranking.every((p) => p.status !== 'out')).toBe(true);
  });

  it('never shows an unpriced product or a closed pre-order for a series when a buyable one exists', async () => {
    const goods = { category: 'Goods', series: 'Oshi no Ko' };
    await seedProduct(pglite, {
      id: 'OSHB',
      name: 'Oshi no Ko Keychain',
      stock: 2,
      priceCents: 1200,
      ...goods,
    });
    await pglite.query(
      "update public.catalog_products set created_at = $1 where square_item_id = 'OSHB'",
      [past(40)],
    );
    // newer, but no price
    await seedProduct(pglite, {
      id: 'OSH0',
      name: 'Oshi no Ko Poster',
      stock: 5,
      priceCents: 0,
      ...goods,
    });
    // the one that sold, and its order window has closed (three days back: a pre-order stays open to the end of its order-by day
    // in Calgary, so a timestamp one day back is still today there every evening from 5 p.m.)
    await seedProduct(pglite, {
      id: 'OSHC',
      name: 'Oshi no Ko Figure',
      availability: 'preorder',
      orderBy: past(3),
      priceCents: 9000,
      ...goods,
    });
    await sold(['OSHC'], 1, 4);
    // a series whose only product has lost its price: not shown at all, not even after the buyable ones
    await seedProduct(pglite, {
      id: 'DDN0',
      name: 'Dandadan Sticker',
      category: 'Goods',
      series: 'Dandadan',
      stock: 5,
      priceCents: 0,
    });
    await sold(['DDN0'], 1, 1);
    const all = ids((await http.get('/products/ranking').expect(200)).body.items);
    expect(all[0]).toBe('OSHB');
    expect(all).not.toContain('OSH0');
    expect(all).not.toContain('OSHC');
    expect(all).not.toContain('DDN0');
  });

  it('does not pool unrelated products of one shop category', async () => {
    const keychain = { category: 'Keychains', priceCents: 800, stock: 1 };
    await seedProduct(pglite, { id: 'KEY1', name: 'Cat Keychain', ...keychain });
    await seedProduct(pglite, { id: 'KEY2', name: 'Dog Keychain', ...keychain });
    await seedProduct(pglite, { id: 'KEY3', name: 'Bird Keychain', ...keychain }); // never sold
    await sold(['KEY1', 'KEY2'], 1, 1);
    const all = ids((await http.get('/products/ranking').expect(200)).body.items);
    // each sold once, so each ranks on its own, below Oshi no Ko (4 this week)
    expect(all.indexOf('KEY1')).toBeGreaterThan(all.indexOf('OSHB'));
    expect(all).toContain('KEY2');
    expect(all).not.toContain('KEY3');
  });
});
