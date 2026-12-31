import { describe, expect, it } from 'vitest';
import {
  listingOf,
  parseAlreadyListed,
  parseBoxIdentity,
  sameListing,
  type BoxIdentity,
  type ListedProduct,
} from './already-listed.js';

const box = (over: Partial<BoxIdentity> = {}): BoxIdentity => ({
  maker: 'SEGA',
  line: 'Luminasta',
  character: 'Rem',
  characterEnglish: null,
  version: 'Flower Dress',
  series: 'Re:Zero',
  title: 'Luminasta Rem Flower Dress',
  ...over,
});
const product = (over: Partial<ListedProduct> = {}): ListedProduct => ({
  id: 'P1',
  name: 'Rem Luminasta Flower Dress Prize Figure (Re:Zero)',
  series: 'Re:Zero',
  character: 'Rem',
  maker: 'SEGA',
  line: 'Luminasta',
  version: 'Flower Dress',
  ...over,
});
/** A product whose details nobody filled in: its name is all there is. */
const bare = (name: string): ListedProduct =>
  product({ name, series: null, character: null, maker: null, line: null, version: null });

describe('the box is this listing', () => {
  it('when the character, the line and the version agree, in the details or in the name', () => {
    expect(sameListing(box(), product())).toBe(true);
    expect(sameListing(box(), bare('Luminasta Rem Figure Flower Dress Ver. (Re:Zero) SEGA'))).toBe(
      true,
    );
    // the maker and the series may be missing on either side
    expect(sameListing(box({ maker: null, series: null }), product())).toBe(true);
    // the same symbol on both, and decoration on one
    expect(
      sameListing(box({ version: '~Flower Dress~ +' }), bare('Rem Luminasta Flower Dress+')),
    ).toBe(true);
    // the box names its series in full
    expect(
      sameListing(box({ series: 'Re:ZERO -Starting Life in Another World-' }), product()),
    ).toBe(true);
  });

  it('when a real version shares words with the series or the maker', () => {
    const snow = { version: 'Snow Dress', series: 'Snow Miku', title: null };
    expect(sameListing(box(snow), bare('Rem Luminasta Snow Dress Figure (Snow Miku)'))).toBe(true);
    // brackets at the end of a title hold its version when the box says another series
    expect(sameListing(box({ title: null }), bare('Rem Luminasta Figure (Flower Dress)'))).toBe(
      true,
    );
  });

  it('when a Japanese box prints the name in English letters too', () => {
    const japanese = box({
      character: 'レム',
      characterEnglish: 'Rem',
      series: 'Re:ゼロから始める異世界生活',
      title: 'レム Luminasta',
    });
    expect(sameListing(japanese, product())).toBe(true);
    expect(sameListing({ ...japanese, characterEnglish: null }, product())).toBe(false);
  });
});

describe('the box is NOT this listing', () => {
  const cases: [string, Partial<BoxIdentity>, Partial<ListedProduct>][] = [
    ['another version', { version: 'Winter Coat', title: null }, {}],
    ['a version the listing does not say', {}, { version: null, name: 'Rem Luminasta Figure' }],
    ['a version the box was not read as having', { version: null, title: null }, {}],
    [
      'a version only in the name of the listing',
      { version: null, title: null },
      { version: null },
    ],
    [
      'a version only in the title on the box',
      { version: null },
      { version: null, name: 'Rem Luminasta Figure' },
    ],
    ['another character of the line', { character: 'Ram', title: null }, {}],
    ['one of two characters', {}, { character: null, name: 'Rem & Ram Luminasta Flower Dress' }],
    ['another line', { line: 'Relax Time', title: null }, {}],
    ['a longer line name', { line: 'Luminasta Premium', title: null }, {}],
    ['another number', { version: 'Vol. 2', title: null }, { version: 'Vol. 3', name: 'Rem' }],
    ['a limited edition', { version: 'Flower Dress Limited', title: null }, {}],
    ['another kind of item', {}, { name: 'Rem Luminasta Flower Dress Plush' }],
    ['another series', { series: 'hololive' }, {}],
    ['another maker', { maker: 'Taito' }, {}],
    [
      'a box whose version was not read, though the listing names none either',
      { version: null, title: null },
      { version: null, name: 'Rem Luminasta Figure' },
    ],
    [
      'a version of words that say nothing',
      { version: 'Prize Figure', title: null },
      { version: null, name: 'Rem Luminasta Figure' },
    ],
    [
      'a version that is only a symbol',
      { version: '★', title: null },
      { version: null, name: 'Rem Luminasta Figure' },
    ],
    [
      'a symbol only the box has',
      { version: 'Flower Dress+', title: null },
      { version: null, name: 'Rem Luminasta Flower Dress' },
    ],
    ['a symbol only the listing has', {}, { version: 'Flower Dress ★' }],
    ['a symbol only the name of the listing has', {}, { name: 'Rem Luminasta Flower Dress+' }],
    [
      'a version that only repeats the series',
      { version: 'Re:Zero', title: null },
      { version: null, name: 'Rem Luminasta Figure (Re:Zero)' },
    ],
    [
      'a version that only repeats the series the listing is filed under',
      { version: 'Re:Zero ver.', series: null, title: null },
      { version: null, name: 'Rem Luminasta Re:Zero Figure' },
    ],
    [
      'a version that only repeats the series in the name of a listing filed under none',
      { version: 'Re:Zero', series: null, title: null },
      bare('Rem Luminasta Figure (Re:Zero)'),
    ],
    [
      'a version that only repeats the series, written as one word',
      { version: 'ReZero', title: null },
      { version: null, name: 'Rem Luminasta Figure (ReZero)' },
    ],
    [
      'a version that is a part of the Japanese series',
      { version: 'ゼロから始める', series: 'Re:ゼロから始める異世界生活', title: null },
      { version: null, series: null, name: 'Rem Luminasta Figure ゼロから始める' },
    ],
    [
      'a version that only repeats the maker',
      { version: 'SEGA', title: null },
      { version: null, name: 'SEGA Rem Luminasta Figure' },
    ],
    [
      'a version that only repeats the maker and the series',
      { version: 'SEGA Re:Zero', title: null },
      { version: null, name: 'SEGA Rem Luminasta Figure (Re:Zero)' },
    ],
    [
      'a version that repeats the series in the title, when the box says it in Japanese',
      { version: 'Re:Zero', series: 'Re:ゼロから始める異世界生活', title: null },
      bare('Rem Luminasta Figure (Re:Zero)'),
    ],
    [
      'a version that repeats the series in the middle of the title',
      { version: 'Re:Zero', series: null, title: null },
      bare('Rem Luminasta (Re:Zero) Figure'),
    ],
    [
      'a version that repeats the series in square brackets',
      { version: 'Re:Zero', series: null, title: null },
      bare('Rem Luminasta Figure [Re:Zero]'),
    ],
    [
      'a version that is a maker, when no maker was read',
      { version: 'SEGA', maker: null, title: null },
      bare('SEGA Rem Luminasta Figure'),
    ],
    [
      'a version that is the maker, when that was read in Japanese',
      { version: 'SEGA', maker: 'セガ', title: null },
      bare('SEGA Rem Luminasta Figure'),
    ],
    [
      'a version that is the maker in Japanese',
      { version: 'セガ', title: null },
      bare('Rem Luminasta セガ フィギュア'),
    ],
    ['a box whose line was not read', { line: null }, {}],
    ['a box whose line is only its maker', { line: 'SEGA' }, {}],
    ['a box whose character was not read', { character: null }, {}],
  ];
  it.each(cases)('%s', (_what, onBox, inShop) => {
    expect(sameListing(box(onBox), product(inShop))).toBe(false);
  });
});

describe('a version that is a series or a maker the shop knows from elsewhere', () => {
  const unread = { maker: null, series: null, title: null };
  const shop = ['Re:ZERO -Starting Life in Another World-', 'Snow Miku', 'Kotobukiya'];
  it.each([
    ['Re:Zero', 'Re:Zero Rem Luminasta Figure'],
    [
      'Re:Zero Starting Life in Another World',
      'Rem Luminasta Re:Zero Starting Life in Another World',
    ],
    ['KOTOBUKIYA ver.', 'Kotobukiya Rem Luminasta Figure'],
    ['Kotobukiya Re:Zero', 'Kotobukiya Rem Luminasta Re:Zero'],
    ['SEGA Re:Zero', 'SEGA Rem Luminasta Re:Zero'],
  ])('%s counts as not read', (version, name) => {
    expect(sameListing(box({ ...unread, version }), bare(name), shop)).toBe(false);
    expect(listingOf(box({ ...unread, version }), [bare(name)], shop)).toBeNull();
  });

  it('only as a whole name: a version that shares words with several of them is a version', () => {
    for (const version of ['Snow', 'Snow World', 'Another Life'])
      expect(
        listingOf(box({ ...unread, version }), [bare(`Rem Luminasta ${version} Figure`)], shop)?.id,
      ).toBe('P1');
  });
});

describe('which listing it is', () => {
  it('is the one that fits, whatever else the shop has of the character', () => {
    const shop = [
      product(),
      product({ id: 'P2', name: 'Rem Luminasta Winter Coat', version: 'Winter Coat' }),
      bare('Rem Relax Time Figure'),
    ];
    expect(listingOf(box(), shop)?.id).toBe('P1');
    expect(listingOf(box({ version: 'Swimsuit', title: null }), shop)).toBeNull();
  });

  it('is none when two fit', () => {
    expect(listingOf(box(), [product(), product({ id: 'P2' })])).toBeNull();
  });

  it('is none when no version was read, even with one listing of the character and line', () => {
    const plain = box({ version: null, title: null });
    expect(listingOf(plain, [product({ version: null, name: 'Rem Luminasta Figure' })])).toBeNull();
  });
});

describe('what the app sends', () => {
  it('is read as text, and anything else as not read', () => {
    expect(parseBoxIdentity({ character: ' Rem ', line: 7, extra: 'x' })).toEqual({
      maker: null,
      line: null,
      character: 'Rem',
      characterEnglish: null,
      version: null,
      series: null,
      title: null,
    });
    for (const none of [null, undefined, 'Rem', [], {}, { line: '  ' }])
      expect(parseBoxIdentity(none)).toBeNull();
  });

  it("is a draft's mark only when it says how and which", () => {
    expect(parseAlreadyListed({ by: 'barcode', productIds: ['A', 'A', 7, 'B'], x: 1 })).toEqual({
      by: 'barcode',
      productIds: ['A', 'B'],
    });
    for (const none of [
      null,
      'A',
      { by: 'guess', productIds: ['A'] },
      { by: 'identity', productIds: [] },
      { by: 'identity', productIds: 'A' },
    ])
      expect(parseAlreadyListed(none)).toBeNull();
  });
});
