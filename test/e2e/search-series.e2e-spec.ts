import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { seedProduct } from '../support/harness.js';
import { startShop } from '../support/shop.js';

const shop = await startShop();
afterAll(shop.close);
const { http, pglite } = shop;

const page = async (query: string) => (await http.get(`/products?${query}`).expect(200)).body;
const details = (id: string, character: string | null, maker: string | null) =>
  pglite.query(
    'update public.product_metadata set character = $2, manufacturer = $3 where square_item_id = $1',
    [id, character, maker],
  );

beforeAll(async () => {
  // one word, two series: Hatsune Miku in Vocaloid and Miku Nakano in The Quintessential Quintuplets
  await details('PRZ1', 'Hatsune Miku', null); // no photo
  await seedProduct(pglite, {
    id: 'VOC2',
    name: 'Hatsune Miku Plush',
    category: 'Plushies',
    priceCents: 3400,
    stock: 3,
    series: 'Vocaloid',
    image: 'https://img/voc2.jpg',
  });
  await details('VOC2', 'Hatsune Miku', 'Good Smile Company');
  await seedProduct(pglite, {
    id: 'VOC3',
    name: 'Snow Miku Keychain',
    category: 'Keychains',
    priceCents: 1200,
    stock: 1,
    series: 'Vocaloid',
  });
  await details('VOC3', 'Hatsune Miku', null);
  await seedProduct(pglite, {
    id: 'QQ1',
    name: 'Miku Nakano Plush',
    category: 'Plushies',
    priceCents: 3200,
    stock: 0, // sold out: its photo only if nothing else has one
    series: 'The Quintessential Quintuplets',
    image: 'https://img/qq1.jpg',
  });
  await details('QQ1', 'Miku Nakano', null);
  await seedProduct(pglite, {
    id: 'QQ2',
    name: 'Miku Acrylic Stand',
    category: 'Acrylic Stands',
    priceCents: 2200,
    stock: 5,
    series: 'The Quintessential Quintuplets',
    image: 'https://img/qq2.jpg',
  });
  await details('QQ2', 'Miku Nakano', null);
  await seedProduct(pglite, {
    id: 'QQ3',
    name: 'Nino Nakano Keychain',
    category: 'Keychains',
    priceCents: 1400,
    stock: 4,
    series: 'The Quintessential Quintuplets',
    image: 'https://img/qq3.jpg',
  });
  await details('QQ3', 'Nino Nakano', null);
  await details('FIG1', null, 'Good Smile Company');
  // two spellings of one series, and one stored only in Japanese (no address form to choose it by)
  for (const [id, series] of [
    ['RZ2', 'Re:Zero'],
    ['RZ3', 'Re:ZERO'],
    ['UMA1', 'ウマ娘'],
  ]) {
    await seedProduct(pglite, {
      id,
      name: `Sample ${id} Keychain`,
      category: 'Keychains',
      priceCents: 1000,
      stock: 2,
      series,
    });
    await details(id, null, 'Good Smile Company');
  }
});

describe('which series a search found', () => {
  it('names every series of the matches, biggest first, with its character, count and a photo', async () => {
    const res = await page('q=miku');
    expect(res.total).toBe(5);
    expect(res.seriesMatches).toEqual([
      {
        name: 'Vocaloid',
        slug: 'vocaloid',
        count: 3,
        character: 'Hatsune Miku',
        image: 'https://img/voc2.jpg',
      },
      {
        name: 'The Quintessential Quintuplets',
        slug: 'the-quintessential-quintuplets',
        count: 2,
        character: 'Miku Nakano',
        image: 'https://img/qq2.jpg', // the one that can be bought, not the sold-out plush
      },
    ]);
    // a typo finds the same series and characters
    expect((await page('q=mikku')).seriesMatches).toEqual(res.seriesMatches);
    // each count is what choosing that series then shows
    const picked = await page('q=miku&series=the-quintessential-quintuplets');
    expect(picked.items.map((p: { id: string }) => p.id).sort()).toEqual(['QQ1', 'QQ2']);
  });

  it('gives no character when the search was not for one (a maker)', async () => {
    const res = await page('q=good%20smile');
    expect(res.seriesMatches).toEqual([
      {
        name: 'Re:Zero', // with its other spelling Re:ZERO, and without the Japanese-only series
        slug: 're-zero',
        count: 3,
        character: null,
        image: 'https://img/fig1.jpg',
      },
      {
        name: 'Vocaloid',
        slug: 'vocaloid',
        count: 1,
        character: null,
        image: 'https://img/voc2.jpg',
      },
    ]);
    // the merged count is what choosing it shows
    expect((await page('q=good%20smile&series=re-zero')).total).toBe(3);
  });

  it('names the character when the search also has other words', async () => {
    const res = await page('q=miku%20plush');
    expect(
      res.seriesMatches.map((m: { name: string; character: string | null }) => [
        m.name,
        m.character,
      ]),
    ).toEqual([
      ['The Quintessential Quintuplets', 'Miku Nakano'],
      ['Vocaloid', 'Hatsune Miku'],
    ]);
  });

  it('says nothing when there is no choice to make', async () => {
    // one series only
    expect((await page('q=nakano')).seriesMatches).toBeUndefined();
    // later pages
    const second = await page('q=miku&limit=2&cursor=2');
    expect(second.items).toHaveLength(2);
    expect(second.seriesMatches).toBeUndefined();
    // already inside one series
    expect((await page('q=miku&series=vocaloid')).seriesMatches).toBeUndefined();
    // no search words
    expect((await page('limit=60')).seriesMatches).toBeUndefined();
    expect((await page('q=in%20stock')).seriesMatches).toBeUndefined();
    // the search box while typing keeps its own shape
    expect((await http.get('/products/suggest?q=miku').expect(200)).body).not.toHaveProperty(
      'seriesMatches',
    );
  });
});
