import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { seedProduct } from '../support/harness.js';
import { startShop } from '../support/shop.js';

const shop = await startShop();
afterAll(shop.close);
const { http, pglite } = shop;

const page = async (query: string) => (await http.get(`/products?${query}`).expect(200)).body;
const addSeries = (name: string, aliases: string[]) =>
  pglite.query('insert into public.series (name, aliases) values ($1, $2::text[])', [
    name,
    aliases,
  ]);

beforeAll(async () => {
  // FIG1 is Re:Zero and PRZ1 Vocaloid (the shop's starting products); HID1 is not shown on the website
  await addSeries('Re:Zero', ['ReZero internal note', 'Re:ゼロから始める異世界生活', 'リゼロ']);
  await addSeries('Vocaloid', ['Miku']);
  await addSeries('Hidden Show', ['ひみつ']);
  await pglite.query(
    "update public.product_metadata set series = 'Hidden Show' where square_item_id = 'HID1'",
  );
  await seedProduct(pglite, {
    id: 'SOLD1',
    name: 'Fern Figure',
    category: 'Prize Figures',
    priceCents: 3000,
    stock: 0,
    series: 'Frieren',
  });
  await addSeries('Frieren', ['葬送のフリーレン']);
});

describe("a series' Japanese name", () => {
  it('goes to the website build with each product, without the other alternate names', async () => {
    const res = await http.get('/products/feed').expect(200);
    const japanese = Object.fromEntries(
      res.body.items.map((p: { id: string; seriesJapanese: string | null }) => [
        p.id,
        p.seriesJapanese,
      ]),
    );
    expect(japanese).toMatchObject({
      FIG1: 'Re:ゼロから始める異世界生活',
      PRZ1: null,
      CHB1: null, // no series
      SOLD1: '葬送のフリーレン',
    });
    expect(res.text).not.toMatch(/internal note|リゼロ|aliases|Hidden Show|ひみつ/);
  });

  it('comes with the list of one series, as the shop spells it', async () => {
    const res = await page('series=re-zero');
    expect(res.seriesNames).toEqual({ name: 'Re:Zero', japanese: 'Re:ゼロから始める異世界生活' });
    expect((await page('series=vocaloid')).seriesNames).toEqual({
      name: 'Vocaloid',
      japanese: null,
    });
  });

  it('is there when the filters leave nothing in the list (every piece has sold)', async () => {
    const res = await page('series=frieren&status=in,low,pre');
    expect(res.items).toEqual([]);
    expect(res.seriesNames).toEqual({ name: 'Frieren', japanese: '葬送のフリーレン' });
  });

  it('names a series with two spellings as the website build does: by its newest product, then id', async () => {
    const newest = '2026-12-01T12:00:00Z';
    for (const [id, series, added] of [
      ['OSHI1', 'Oshi no Ko', '2026-11-01T12:00:00Z'],
      ['OSHI5', 'OSHI NO KO', newest],
      ['OSHI9', 'Oshi no Ko', newest],
    ]) {
      await seedProduct(pglite, {
        id,
        name: `Figure ${id}`,
        category: 'Prize Figures',
        priceCents: 3000,
        stock: 1,
        series,
      });
      await pglite.query(
        'update public.catalog_products set created_at = $2 where square_item_id = $1',
        [id, added],
      );
    }
    await addSeries('Oshi no Ko', ['推しの子']);
    const feed = (await http.get('/products/feed').expect(200)).body.items;
    const first = feed.find((p: { id: string }) => p.id.startsWith('OSHI'));
    expect(first).toMatchObject({ id: 'OSHI5', series: 'OSHI NO KO', seriesJapanese: '推しの子' });
    expect((await page('series=oshi-no-ko')).seriesNames).toEqual({
      name: 'OSHI NO KO',
      japanese: '推しの子',
    });
  });

  it('says nothing about a series shoppers cannot see, or without a series asked for', async () => {
    expect(await page('series=hidden-show')).not.toHaveProperty('seriesNames');
    expect(await page('series=no-such-series')).not.toHaveProperty('seriesNames');
    expect(await page('limit=60')).not.toHaveProperty('seriesNames');
  });
});
