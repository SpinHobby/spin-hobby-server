import { describe, expect, it } from 'vitest';
import {
  barcodeIssue,
  buildCatalogHealth,
  buildVocabulary,
  descriptionIssue,
  editDistance,
  findMisspellings,
  seriesFromName,
  suggestSeries,
  unitsOf,
  valuableThin,
  type HealthProduct,
  type KnownSeries,
} from './catalog-health.js';

const SERIES: KnownSeries[] = [
  { id: 's-rezero', name: 'Re:Zero', aliases: ['Re Zero Starting Life'] },
  { id: 's-hololive', name: 'Hololive', aliases: [] },
  { id: 's-frieren', name: "Frieren: Beyond Journey's End", aliases: ['Frieren'] },
  { id: 's-spy', name: 'SPY×FAMILY', aliases: [] },
  { id: 's-k', name: 'K', aliases: [] },
];

describe('descriptionIssue', () => {
  it('finds empty, code-like and too-short descriptions and passes real ones', () => {
    expect(descriptionIssue(null)).toBe('none');
    expect(descriptionIssue('  <p> </p> ')).toBe('none');
    expect(descriptionIssue('Y')).toBe('code');
    expect(descriptionIssue('YIO20230706')).toBe('code');
    expect(descriptionIssue('Brand new in box')).toBe('short');
    expect(
      descriptionIssue('<p>A 1/7 scale figure of Rem in her maid outfit, with a display base.</p>'),
    ).toBeNull();
  });
});

describe('editDistance', () => {
  it('counts a swap of neighbouring letters as one edit', () => {
    expect(editDistance('towle', 'towel')).toBe(1);
    expect(editDistance('badeg', 'badge')).toBe(1);
    expect(editDistance('krokodile', 'crocodile')).toBe(2);
    expect(editDistance('plush', 'plush')).toBe(0);
  });
  it('gives up past the limit', () => {
    expect(editDistance('hololive', 'pokemon', 1)).toBe(2);
    expect(editDistance('a', 'abcdef', 2)).toBe(3);
  });
});

describe('seriesFromName', () => {
  it('reads the series after the [type] up to the <character>', () => {
    expect(seriesFromName('[Acrylic Stand] Re:zero <Rem>')).toBe('Re:zero');
    expect(seriesFromName('[Figure] Kantai Collection<Kashima>')).toBe('Kantai Collection');
    expect(seriesFromName('[Acrylic Key Chain]Natsume Book')).toBe('Natsume Book');
    expect(seriesFromName('【Badge】 Hololive ＜Pekora＞')).toBe('Hololive');
  });
  it('reads the series in brackets at the end of a Gleamshelf name', () => {
    expect(seriesFromName('Rem 1/7 Scale Figure (Re:Zero)')).toBe('Re:Zero');
    expect(seriesFromName('Rem plush [Re:Zero] ')).toBe('Re:Zero');
  });
  it('says nothing for names without brackets or with brackets in the wrong place', () => {
    expect(seriesFromName('REM')).toBeNull();
    expect(seriesFromName('Rem (Re:Zero) plush')).toBeNull();
    expect(seriesFromName('[Figure Re:Zero <Rem>')).toBeNull();
    expect(seriesFromName('[Figure] <Rem>')).toBeNull();
  });
});

describe('suggestSeries', () => {
  it('is exact when the bracket text is the series or one of its spellings', () => {
    expect(suggestSeries('[Acrylic Stand] Re zero <Rem>', SERIES).suggestion).toEqual({
      id: 's-rezero',
      name: 'Re:Zero',
      confidence: 'exact',
    });
    expect(suggestSeries('[Blanket] Spy Family', SERIES).suggestion).toMatchObject({
      id: 's-spy',
      confidence: 'exact',
    });
    expect(suggestSeries('Rem Figure (Re Zero Starting Life)', SERIES).suggestion).toMatchObject({
      id: 's-rezero',
      confidence: 'exact',
    });
  });

  it('is "starts" when the text begins with a series', () => {
    expect(suggestSeries('[Acrylic Stand] Hololive Large', SERIES)).toEqual({
      nameSays: 'Hololive Large',
      suggestion: { id: 's-hololive', name: 'Hololive', confidence: 'starts' },
    });
    expect(
      suggestSeries("[Acrylic Stand] Frieren:Beyond Journey's End <Fern>", SERIES).suggestion,
    ).toMatchObject({ id: 's-frieren', confidence: 'exact' });
    expect(suggestSeries('[Badge] Frieren Fern', SERIES).suggestion).toMatchObject({
      id: 's-frieren',
      confidence: 'starts',
    });
  });

  it('is "near" when the series is spelled a letter away', () => {
    expect(suggestSeries('[Badge] Hololve <Pekora>', SERIES)).toEqual({
      nameSays: 'Hololve',
      suggestion: { id: 's-hololive', name: 'Hololive', confidence: 'near' },
    });
    // "×" is not a letter, so SPY×FAMILY is "spyfamily" and "SPY x FAMILY" one letter more
    expect(suggestSeries('[Blanket] SPY x FAMILY', SERIES).suggestion).toMatchObject({
      id: 's-spy',
      confidence: 'near',
    });
  });

  it('suggests nothing when no series fits, and never matches very short series by a prefix', () => {
    expect(suggestSeries('[Figure] Kantai Collection <Kashima>', SERIES)).toEqual({
      nameSays: 'Kantai Collection',
      suggestion: null,
    });
    expect(suggestSeries('[Figure] K-On <Yui>', SERIES).suggestion).toBeNull();
    expect(suggestSeries('[Figure] K', SERIES).suggestion).toMatchObject({ id: 's-k' });
  });

  it('suggests nothing for wrong brackets: the series in the type brackets, or no brackets at all', () => {
    expect(suggestSeries('[Re:Zero] Rem figure', SERIES)).toEqual({
      nameSays: 'Rem figure',
      suggestion: null,
    });
    expect(suggestSeries('Re:Zero Rem figure', SERIES)).toEqual({
      nameSays: null,
      suggestion: null,
    });
    expect(suggestSeries('Rem (Re:Zero) figure', SERIES)).toEqual({
      nameSays: null,
      suggestion: null,
    });
  });
});

describe('findMisspellings', () => {
  const vocab = buildVocabulary(
    ['Re:Zero', "Frieren: Beyond Journey's End", 'Keychains', 'Hololive'],
    [
      '[Towel] Re:Zero',
      '[Acrylic Stand] Hololive <Amelia>',
      '[Badge] Hololive <Amelia>',
      '[Plush] Hololive <Amelia>',
      '[Figure] Hololive <Kanata>',
      '[Figure] Hololive <Kanata>',
      '[Figure] Hololive <Kanata>',
      '[Figure] Hololive <Kanade>',
    ],
  );

  it('catches common words, series words and frequent names spelled a letter away, in the case they were written', () => {
    expect(findMisspellings('category', 'Towle', vocab)).toEqual([
      { field: 'category', word: 'Towle', suggestion: 'Towel', corrected: 'Towel' },
    ]);
    expect(findMisspellings('category', 'PULSH', vocab)[0]).toMatchObject({ suggestion: 'PLUSH' });
    expect(findMisspellings('name', '[badeg] Re:Zero', vocab)[0]).toMatchObject({
      word: 'badeg',
      suggestion: 'badge',
      corrected: '[badge] Re:Zero',
    });
    expect(
      findMisspellings('name', "[Acrylic Stand] Frieren:Beyond Journey's End <Frielen>", vocab),
    ).toEqual([
      {
        field: 'name',
        word: 'Frielen',
        suggestion: 'Frieren',
        corrected: "[Acrylic Stand] Frieren:Beyond Journey's End <Frieren>",
      },
    ]);
    expect(findMisspellings('name', '[Badge] Hololive <Amerlia>', vocab)[0]).toMatchObject({
      suggestion: 'Amelia',
    });
    expect(findMisspellings('name', '[Figure] One Piece Krokodile', vocab)[0]).toMatchObject({
      suggestion: 'Crocodile',
    });
  });

  it('leaves real words, plurals, short words and names nearly as common as the near word alone', () => {
    expect(findMisspellings('name', '[Figures] Hololive Keychain Towels', vocab)).toEqual([]);
    expect(findMisspellings('name', '[Figure] Hololive <Kanade>', vocab)).toEqual([]);
    expect(findMisspellings('name', 'Nick Rem Yui', vocab)).toEqual([]);
    expect(findMisspellings('category', null, vocab)).toEqual([]);
  });

  it('leaves real words a letter from a common word: REAL_WORDS and words of the descriptions', () => {
    expect(findMisspellings('name', 'One Piece Starter Deck - Straw Hat Crew', vocab)).toEqual([]);
    // a word written out in two or more descriptions is taken as real, even next to a common word
    const fromDescriptions = buildVocabulary([], [], ['A towle in one', 'Another towle']);
    expect(findMisspellings('category', 'Towle', fromDescriptions)).toEqual([]);
    expect(
      findMisspellings('category', 'Towle', buildVocabulary([], [], ['Only one towle'])),
    ).toHaveLength(1);
  });
});

describe('buildCatalogHealth', () => {
  const base: HealthProduct = {
    id: 'ok',
    name: '[Figure] Re:Zero <Rem>',
    category: 'Scale Figures',
    squareCategory: 'Figure',
    categoryId: 'cat-1',
    description: 'A 1/7 scale figure of Rem in her maid outfit, with a display base.',
    series: 'Re:Zero',
    priceCents: 10000,
    stock: 2,
    photos: 3,
    source: 'square',
    inMenu: true,
  };
  const products: HealthProduct[] = [
    base,
    { ...base, id: 'nophoto', photos: 0, stock: 5, priceCents: 2000 },
    { ...base, id: 'one', photos: 1, stock: null },
    { ...base, id: 'zero', priceCents: 0, stock: 4 },
    { ...base, id: 'desc', description: 'SEGA' },
    { ...base, id: 'noseries', series: null, name: '[Figure] Hololive <Pekora>' },
    {
      ...base,
      id: 'nomenu',
      categoryId: null,
      inMenu: false,
      category: 'Towle',
      squareCategory: 'Towle',
    },
  ];
  const report = buildCatalogHealth(products, SERIES, buildVocabulary([], []));
  const problem = (key: string) => report.problems.find((p) => p.key === key)!;

  it('totals what is for sale, counting an untracked stock as one unit', () => {
    expect(report).toMatchObject({ products: 7, units: 2 + 5 + 1 + 4 + 2 + 2 + 2 });
    expect(report.valueCents).toBe(20000 + 5 * 2000 + 10000 + 0 + 20000 + 20000 + 20000);
  });

  it('lists each problem with its count, units, stock value and owner', () => {
    expect(problem('noPhoto')).toMatchObject({
      owner: 'square',
      count: 1,
      units: 5,
      valueCents: 10000,
    });
    expect(problem('onePhoto').items.map((i) => [i.id, i.units, i.valueCents])).toEqual([
      ['one', 1, 10000],
    ]);
    expect(problem('zeroPrice')).toMatchObject({ count: 1, units: 4, valueCents: 0 });
    expect(problem('noDescription').items).toEqual([
      expect.objectContaining({ id: 'desc', descriptionIssue: 'code' }),
    ]);
    expect(problem('noSeries')).toMatchObject({ owner: 'shop', count: 1 });
    expect(problem('noSeries').items[0]).toMatchObject({
      nameSays: 'Hololive',
      suggestion: { id: 's-hololive', confidence: 'exact' },
    });
    expect(problem('noCategory').items.map((i) => i.id)).toEqual(['nomenu']);
    expect(problem('noMenuSection').items.map((i) => i.id)).toEqual(['nomenu']);
    expect(problem('misspelling').items).toEqual([
      expect.objectContaining({
        id: 'nomenu',
        misspellings: [
          { field: 'category', word: 'Towle', suggestion: 'Towel', corrected: 'Towel' },
        ],
      }),
    ]);
  });

  it('sorts each list by the stock value it holds back', () => {
    const r = buildCatalogHealth(
      [
        { ...base, id: 'a', photos: 0, priceCents: 100, stock: 1 },
        { ...base, id: 'b', photos: 0, priceCents: 900, stock: 2 },
      ],
      SERIES,
      buildVocabulary([], []),
    );
    expect(r.problems.find((p) => p.key === 'noPhoto')!.items.map((i) => i.id)).toEqual(['b', 'a']);
  });

  it('counts a pre-order with nothing in stock as one unit, so it is not ranked last', () => {
    const r = buildCatalogHealth(
      [
        { ...base, id: 'sold-out-pre', photos: 0, stock: 0, priceCents: 5000, preorder: true },
        { ...base, id: 'in-stock', photos: 0, stock: 1, priceCents: 3000 },
        { ...base, id: 'counted-zero', photos: 0, stock: 0, priceCents: 9000 },
      ],
      SERIES,
      buildVocabulary([], []),
    );
    const noPhoto = r.problems.find((p) => p.key === 'noPhoto')!;
    expect(noPhoto.items.map((i) => [i.id, i.units, i.valueCents])).toEqual([
      ['sold-out-pre', 1, 5000],
      ['in-stock', 1, 3000],
      ['counted-zero', 0, 0],
    ]);
    expect(unitsOf(7, true)).toBe(7);
    expect(unitsOf(null, true)).toBe(1);
  });
});

describe('barcodeIssue', () => {
  it('tells no barcode, something that is no barcode, and a wrong last digit apart', () => {
    for (const none of [null, undefined, '', ' ', '-']) expect(barcodeIssue(none)).toBe('none');
    for (const good of ['4580416940252', '4580-4169 40252', '012345678905', '96385074'])
      expect(barcodeIssue(good)).toBeNull();
    for (const bad of ['SH-00123', '4580416940', '458041694025X', '0000000000000'])
      expect(barcodeIssue(bad)).toBe('notBarcode');
    expect(barcodeIssue('4580416940253')).toBe('checkDigit');
  });
});

describe('valuableThin', () => {
  const item = { priceCents: 15001, photos: 3, description: 'x'.repeat(200) };
  it('asks for 3 photos and 200 characters, only over $150', () => {
    expect(valuableThin(item)).toEqual([]);
    expect(valuableThin({ ...item, photos: 2 })).toEqual(['photos']);
    expect(valuableThin({ ...item, description: 'x'.repeat(199) })).toEqual(['description']);
    expect(valuableThin({ ...item, photos: 0, description: null })).toEqual([
      'photos',
      'description',
    ]);
    expect(valuableThin({ ...item, priceCents: 15000, photos: 0, description: null })).toEqual([]);
  });
  it('does not count HTML as description', () => {
    expect(valuableThin({ ...item, description: `<p>${'<br>'.repeat(60)}Rem</p>` })).toEqual([
      'description',
    ]);
  });
});

describe('the Google Shopping part', () => {
  const good: HealthProduct = {
    id: 'good',
    name: 'Rem Figure (Re:Zero)',
    category: 'Scale Figures',
    squareCategory: 'Figure',
    categoryId: 'cat-1',
    description: 'A 1/7 scale figure of Rem in her maid outfit, with a display base.',
    series: 'Re:Zero',
    priceCents: 10000,
    stock: 1,
    photos: 3,
    source: 'square',
    inMenu: true,
    barcode: '4580416940252',
    manufacturer: 'SEGA',
  };
  const { google, problems } = buildCatalogHealth(
    [
      good,
      { ...good, id: 'nocode', barcode: null },
      { ...good, id: 'nocode-dear', barcode: null, priceCents: 14000 },
      { ...good, id: 'nocode-pre', barcode: null, priceCents: 12000, stock: 0, preorder: true },
      { ...good, id: 'badcode', barcode: ' 4580416940253 ' },
      { ...good, id: 'nomaker', manufacturer: ' ' },
      { ...good, id: 'thin', priceCents: 20000, photos: 2 },
      { ...good, id: 'openbox', categoryPath: 'Figures › Open Box' },
      { ...good, id: 'openbox-known', name: 'Rem open box', boxCondition: 'opened' },
      { ...good, id: 'nophoto', photos: 0 },
      { ...good, id: 'noprice', priceCents: 0 },
      { ...good, id: 'neither', photos: 0, priceCents: 0, barcode: null },
    ],
    SERIES,
    buildVocabulary([], []),
  );
  const ids = (key: string) => google.problems.find((p) => p.key === key)!.items.map((i) => i.id);

  it('counts what reaches Google Shopping, what is left out and why, and what goes without a barcode', () => {
    expect(google).toMatchObject({
      reach: 9,
      leftOut: 3,
      noPhoto: 2,
      noPrice: 2,
      neither: 1,
      withoutBarcode: 4, // three with none and one that is wrong; 'neither' is not sent at all
    });
  });

  it('lists each problem, the most valuable first', () => {
    expect(google.problems.map((p) => p.key)).toEqual([
      'valuableThin',
      'noBarcode',
      'badBarcode',
      'noMaker',
      'conditionGuess',
    ]);
    expect(ids('noBarcode')).toEqual(['nocode-dear', 'nocode-pre', 'nocode', 'neither']);
    expect(ids('badBarcode')).toEqual(['badcode']);
    expect(ids('noMaker')).toEqual(['nomaker']);
    expect(ids('valuableThin')).toEqual(['thin']);
    expect(ids('conditionGuess')).toEqual(['openbox']);
  });

  it('says what is wrong with each', () => {
    const first = (key: string) => google.problems.find((p) => p.key === key)!.items[0];
    expect(first('badBarcode')).toMatchObject({
      barcode: '4580416940253',
      barcodeIssue: 'checkDigit',
    });
    expect(first('valuableThin')).toMatchObject({
      thin: ['photos', 'description'],
      descriptionLength: 66,
      photos: 2,
    });
    expect(first('conditionGuess').conditionGuess).toEqual({
      label: 'Open box',
      matched: 'Open Box',
      field: 'boxCondition',
    });
  });

  it('keeps the new problems out of the list an older website reads', () => {
    expect(problems.map((p) => p.key).sort()).toEqual([
      'misspelling',
      'noCategory',
      'noDescription',
      'noMenuSection',
      'noPhoto',
      'noSeries',
      'onePhoto',
      'zeroPrice',
    ]);
  });
});
