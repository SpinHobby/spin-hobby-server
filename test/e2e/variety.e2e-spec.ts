import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { seedProduct } from '../support/harness.js';
import { startShop } from '../support/shop.js';

const shop = await startShop();
afterAll(() => shop.close());
const { http, pglite } = shop;

type Item = { id: string; series?: string | null; category?: string | null };
const list = async (qs: string) =>
  (await http.get(`/products?${qs}`).expect(200)).body as {
    items: Item[];
    total: number;
    cursor?: string;
  };
const ids = (r: { items: Item[] }) => r.items.map((p) => p.id);

const KINDS = ['Prizes', 'Plush', 'Badges'];
const SERIES_COUNT = 30; // more than 24, so the first 24 can all be different series
const buyable = (id: string, series: string | null, category: string, priceCents = 1500) =>
  seedProduct(pglite, {
    id,
    name: id,
    category,
    series: series ?? undefined,
    priceCents,
    stock: 3,
    image: `https://img/${id}.jpg`,
  });

beforeAll(async () => {
  for (let s = 0; s < SERIES_COUNT; s++) {
    // a big series (S00) shows its extra items in later rounds, never in a row
    const count = s === 0 ? 6 : 2;
    for (let i = 0; i < count; i++)
      await buyable(
        `V${s}-${i}`,
        `Variety Series ${s}`,
        KINDS[(s + i) % KINDS.length],
        1000 + s * 10 + i,
      );
  }
  for (let i = 0; i < 12; i++)
    await buyable(`BIG-${i}`, 'Big Run', KINDS[i % KINDS.length], 5000 + i);
  await buyable('LATE-0', 'Late Plush', 'Badges', 4000);
  await buyable('LATE-1', 'Late Plush', 'Plush', 4001);
  await buyable('LOOSE1', null, 'Plush');
  await buyable('LOOSE2', null, 'Badges');
  await seedProduct(pglite, {
    id: 'PRE1',
    name: 'Pre',
    category: 'Plush',
    series: 'Variety Series 1',
    priceCents: 2000,
    availability: 'preorder',
    orderBy: new Date(Date.now() + 20 * 86_400_000).toISOString(),
    image: 'https://img/PRE1.jpg',
  });
  await seedProduct(pglite, {
    id: 'OUT1',
    name: 'Gone',
    category: 'Plush',
    series: 'Variety Series 2',
    priceCents: 1000,
    stock: 0,
    image: 'https://img/OUT1.jpg',
  });
  await seedProduct(pglite, {
    id: 'OUT2',
    name: 'Gone too',
    category: 'Badges',
    series: 'Variety Series 3',
    priceCents: 1000,
    stock: 0,
    image: 'https://img/OUT2.jpg',
  });
});

describe('sort=variety', () => {
  it('shows a different series at every place of the first 24', async () => {
    const r = await list('sort=variety&buyable=true&limit=24');
    expect(r.items).toHaveLength(24);
    const keys = r.items.map((p) => p.series ?? `id:${p.id}`);
    expect(new Set(keys).size).toBe(24); // no series twice, so no two neighbours share one
  });

  it('puts buyable first, then pre-orders, and sold-out items last', async () => {
    const r = await list('sort=variety&limit=60');
    const all: string[] = [...ids(r)];
    let page = r;
    while (page.cursor) {
      page = await list(`sort=variety&limit=60&cursor=${page.cursor}`);
      all.push(...ids(page));
    }
    const pos = (id: string) => all.indexOf(id);
    const lastBuyable = Math.max(
      ...all.filter((i) => i.startsWith('V') || i.startsWith('LOOSE')).map(pos),
    );
    expect(pos('PRE1')).toBeGreaterThan(lastBuyable);
    expect(pos('OUT1')).toBeGreaterThan(pos('PRE1'));
    expect(pos('OUT2')).toBeGreaterThan(pos('PRE1'));
    expect(all.slice(-2).sort()).toEqual(['OUT1', 'OUT2']);
  });

  it('mixes product kinds inside the first round', async () => {
    const r = await list('sort=variety&buyable=true&limit=9');
    const kinds = r.items.map((p) => p.category);
    for (let i = 1; i < kinds.length; i++) expect(kinds[i]).not.toBe(kinds[i - 1]);
  });

  it('pages through the whole list with limit 20 and returns every id exactly once', async () => {
    const seen: string[] = [];
    let page = await list('sort=variety&limit=20');
    const total = page.total;
    seen.push(...ids(page));
    while (page.cursor) {
      page = await list(`sort=variety&limit=20&cursor=${page.cursor}`);
      seen.push(...ids(page));
    }
    expect(seen).toHaveLength(total);
    expect(new Set(seen).size).toBe(total);
    const again = await list('sort=variety&limit=20');
    expect(ids(again)).toEqual(seen.slice(0, 20)); // stable between requests
  });

  it('composes with buyable=true and with category', async () => {
    const b = await list('sort=variety&buyable=true&limit=60');
    expect(ids(b).some((i) => ['PRE1', 'OUT1', 'OUT2'].includes(i))).toBe(false);
    expect(b.total).toBe(SERIES_COUNT * 2 + 4 + 2 + 2 + 12);
    const c = await list('sort=variety&buyable=true&category=Plush&limit=60');
    expect(c.items.length).toBeGreaterThan(0);
    expect(c.items.every((p) => p.category === 'Plush')).toBe(true);
    expect(c.total).toBe(c.items.length);
    // positions are counted over the filtered rows: the first plush of every series comes before any second one
    const keys = c.items.map((p) => p.series ?? `id:${p.id}`);
    expect(new Set(keys.slice(0, 5)).size).toBe(5);
    // Late Plush has a badge first and a plush second: its plush is its first plush, so it is in the first round of the plush list
    const firstRound = new Set(keys.slice(0, new Set(keys).size));
    expect(firstRound.size).toBe(new Set(keys).size);
    expect(ids(c).indexOf('LATE-1')).toBeLessThan(new Set(keys).size);
    const s = await list('sort=variety&series=variety-series-0&limit=60');
    expect(s.items.every((p) => p.series === 'Variety Series 0')).toBe(true);
    expect(s.total).toBe(6);
  });

  it('leaves the other sorts as they were', async () => {
    const asc = await list('sort=price_asc&buyable=true&limit=60');
    const prices = asc.items.map((p) => (p as unknown as { price: number }).price ?? 0);
    expect(prices).toEqual([...prices].sort((a, b) => a - b));
    expect(ids(asc).slice(0, 3)).toEqual(['V0-0', 'V0-1', 'V0-2']);
    const plain = await list('limit=60');
    expect(ids(await list('sort=nonsense&limit=60'))).toEqual(ids(plain));
    expect(ids(await list('sort=new&limit=60'))).toEqual(ids(plain));
  });
});

describe('sort=variety with one big series', () => {
  it('spreads a big series across the list instead of ending in a run', async () => {
    let page = await list('sort=variety&buyable=true&limit=50');
    const all = [...page.items];
    while (page.cursor) {
      page = await list(`sort=variety&buyable=true&limit=50&cursor=${page.cursor}`);
      all.push(...page.items);
    }
    const big = all.map((p) => p.series === 'Big Run');
    expect(big.filter(Boolean)).toHaveLength(12);
    let run = 0;
    let longest = 0;
    for (const b of big) {
      run = b ? run + 1 : 0;
      longest = Math.max(longest, run);
    }
    expect(longest).toBeLessThanOrEqual(2);
    // not bunched in the last third either
    const last = big.slice(Math.floor((big.length * 2) / 3)).filter(Boolean).length;
    expect(last).toBeLessThanOrEqual(5);
  });

  it('ignores variety when there is a search, so the best match stays first', async () => {
    const r = await list('sort=variety&q=BIG-3&limit=10');
    expect(ids(r)[0]).toBe('BIG-3');
  });
});
