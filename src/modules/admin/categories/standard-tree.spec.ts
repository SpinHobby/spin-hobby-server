import { describe, expect, it } from 'vitest';
import { nameKey, placeInShop, STANDARD_TREE, suggestCategory } from './standard-tree.js';

const where = (name: string, square: string | null = null) =>
  suggestCategory(name, square)?.category ?? null;

describe('the ready-made category tree', () => {
  it('has no repeated names, so a suggestion names one category', () => {
    const names = STANDARD_TREE.flatMap((t) => [t.name, ...t.children]);
    expect(new Set(names.map((n) => n.toLowerCase())).size).toBe(names.length - 1); // "Trading Cards" is both a group and a leaf
  });
});

describe('suggestCategory', () => {
  it.each([
    ['Demon Slayer Chibi Figure Blind Box', 'Trading & Blind Box Figures'],
    ['Nendoroid Frieren', 'Chibi Figures'],
    ['figma Hatsune Miku V4X', 'Action Figures'],
    ['S.H.Figuarts Son Goku: Legendary Super Saiyan', 'Action Figures'],
    ['One Piece Card Game OP-10 Booster Box', 'Card Games'],
    ['Pokémon TCG: Scarlet & Violet Booster Pack', 'Card Games'],
    ['Dragon Shield Matte Sleeves (100)', 'Card Supplies'],
    ['Chiikawa Plush Mascot', 'Plush'],
    ['Frieren Acrylic Stand', 'Acrylic Stands & Keychains'],
    ['Jujutsu Kaisen Can Badge Set', 'Can Badges & Pins'],
    ['Hololive B2 Tapestry', 'Tapestries & Posters'],
    ['Evangelion: 3.0+1.0 Thrice Upon a Time Blu-ray', 'Blu-ray & DVD'],
    ['Spy x Family Vol. 12', 'Books & Manga'],
    ['Genshin Impact Art Book', 'Art Books'],
    ['Sanrio 1000-piece Jigsaw Puzzle', 'Jigsaw Puzzles'],
    ['Kamen Rider DX Henshin Belt', 'Tokusatsu Toys'],
    ['Pullip Doll Alice', 'Dolls'],
    ['Studio Ghibli Mug', 'Household Goods'],
    ['Ichiban Kuji Frieren Last One Prize Figure', 'Kuji Prize Figures'],
    ['一番くじ 呪術廻戦 A賞 五条悟 フィギュア', 'Kuji Prize Figures'],
    ['Hatsune Miku Luminasta Figure', 'Kuji Prize Figures'],
    ['Kamen Rider Prize Figure', 'Kuji Prize Figures'],
    ['Ichiban Kuji Jujutsu Kaisen Towel', 'Household Goods'], // a kuji prize that isn't a figure
    ['Ichiban Kuji Last One Prize Acrylic Stand', 'Acrylic Stands & Keychains'],
    ['Cars Lightning McQueen Plush', 'Plush'],
  ])('%s → %s', (name, category) => expect(where(name)).toBe(category));

  it("uses the Square category for a plain figure: the shop's split into girls and other characters", () => {
    expect(where('Rem Precious Figure', 'Bishoujo Figures')).toBe('Bishoujo Figures');
    // the shop's "Action Figures" in Square holds figures of male characters: a character figure, unless the name says it's poseable
    expect(where('Satoru Gojo 1/7 Scale Figure', 'Action Figures')).toBe('Character Figures');
    expect(where('figma Guts', 'Action Figures')).toBe('Action Figures');
  });

  it('asks a person to choose when nothing says whether the character is a girl', () => {
    const s = suggestCategory('Pop Up Parade Makima', null);
    expect(s).toMatchObject({ category: null, choices: ['Bishoujo Figures', 'Character Figures'] });
  });

  it('suggests nothing for model kits and vehicle models (no longer in the tree), rather than calling them figures', () => {
    for (const name of [
      'HG 1/144 Gundam Aerial',
      'Figure-rise Standard Ultraman',
      'Tamiya 1/35 Tiger I Tank Kit',
      '1/24 Nissan Skyline GT-R (R34)',
      'Gundam Marker Set',
    ])
      expect(where(name)).toBeNull();
    expect(where('Miku Figure', 'Prize Figures')).toBe('Kuji Prize Figures'); // the shop's own Square category
  });

  it('falls back to the Square category, and gives nothing when nothing points anywhere', () => {
    expect(where('Gojo Satoru', 'Plushies')).toBe('Plush');
    expect(where('Mystery item', null)).toBeNull();
  });

  it('says why', () => {
    expect(suggestCategory('Frieren Acrylic Stand', null)?.reason).toBe('"Acrylic" in the name');
  });
});

describe("the shop's own way of writing names", () => {
  it.each([
    // the kind of item written first decides, not a word of the series' title
    ["[Towle] Natsume's Book of Friends", 'Household Goods'],
    ["[Pen Case] Natsume's Book of Friends", 'Stationery'],
    ['[Plush] Hololive <Pekora>', 'Plush'],
    ['[Pulsh] Chensawman <Makima>', 'Plush'],
    ['Plusy : Fate Grand Order', 'Plush'],
    ['Strap : Oshi no ko : Ai', 'Acrylic Stands & Keychains'],
    ['Marine acryl', 'Acrylic Stands & Keychains'],
    ['[Illustration Board] Hololive<Matsuri Natsuiro>', 'Tapestries & Posters'],
    ['[Canvas Art] Oshi no ko <Ruby>', 'Tapestries & Posters'],
    ['[Cloth Poster] Hololive <Shirogane Noel>', 'Tapestries & Posters'],
    ['[Drink Bottle] Yuru Camp', 'Household Goods'],
    ['[Card] Haikyu!!', 'Trading Cards'],
    ['Kana post card', 'Stationery'],
    ['Evangelion folders', 'Stationery'],
    ['Figure : Feren : Noodle Stopper', 'Kuji Prize Figures'],
    ['Bakemonogatari exq', 'Kuji Prize Figures'],
  ])('%s → %s', (name, category) => expect(where(name)).toBe(category));

  it('reads a misspelt Square category', () => {
    expect(where('a796280', 'Badeg')).toBe('Can Badges & Pins');
    expect(where('Kanata', 'Towles')).toBe('Household Goods');
  });

  it('keeps an item labelled a figure a figure, whatever its series is called', () => {
    // not a card game, not a kids' toy, not a book
    for (const name of [
      '[Figure] Yu-Gi-Oh! <Dark Magician>',
      '[Figure] TOY STORY 4 <Woody>',
      '[Figure] VOCALOID <Miku> World Journey Vol.1',
    ])
      expect(suggestCategory(name, 'Figures')).toMatchObject({
        category: null,
        choices: ['Bishoujo Figures', 'Character Figures'],
      });
  });

  it('suggests nothing for a bag of mixed items', () => {
    expect(where('Mystery Bag M size')).toBeNull();
    expect(where('[Lucky Bag] ONE PIECE', 'Others')).toBeNull();
  });
});

describe("placing a suggestion in the shop's own categories", () => {
  // a shop that made its own tree, as spinhobby.com has
  const shop = [
    { id: 'fig', parent_id: null, name: 'Figures' },
    { id: 'bish', parent_id: 'fig', name: 'Bishoujo Figure' },
    { id: 'kuji', parent_id: 'fig', name: 'Kuji Prize Figures' },
    { id: 'plush', parent_id: null, name: 'Plushies' },
    { id: 'goods', parent_id: null, name: 'Goods' },
    { id: 'keys', parent_id: 'goods', name: 'Keychains' },
    { id: 'acr', parent_id: 'goods', name: 'Badges & Acrylics' },
    { id: 'files', parent_id: 'goods', name: 'Clear Files' },
    { id: 'games', parent_id: null, name: 'Games' },
    { id: 'tcg', parent_id: 'games', name: 'TCG' },
    { id: 'acc', parent_id: 'tcg', name: 'TCG Accessories' },
    { id: 'av', parent_id: null, name: 'Video ＆ Music' },
    { id: 'cd', parent_id: 'av', name: 'CDs' },
  ];
  const place = (name: string, square: string | null = null) => {
    const s = suggestCategory(name, square);
    return s && placeInShop(s, `${name} ${square ?? ''}`, shop);
  };

  it('compares names without case, "&" or plurals', () => {
    expect(nameKey('Bishoujo Figure')).toBe(nameKey('bishoujo figures'));
    expect(nameKey('Video ＆ Music')).toBe(nameKey('Video & Music'));
    expect(nameKey('Plush')).not.toBe(nameKey('Plushies'));
  });

  it.each([
    ['Rem Precious Figure', 'Bishoujo Figures', 'bish', true], // the shop's singular name
    ['Miku noodle stopper', null, 'kuji', true],
    ['[Plushie] Chainsaw Man <Denji>', 'Plushie', 'plush', false], // "Plushies" for Plush
    ['[Key Chain] Pokemon', 'Key chain', 'keys', false], // the shop splits keychains from acrylic stands
    ['[Acrylic Stand] Genshin', 'Acrylic Stand', 'acr', false],
    ['[Acrylic Key Chain] SPY×FAMILY', null, 'keys', false],
    ['[Badge] Fate', 'Badge', 'acr', false],
    ['[Clear File Folder] FF7', null, 'files', false],
    ['[Sticker] Hololive', null, 'goods', false], // no sticker category: the group above
    ['[Towle] Vocaloid <Miku>', 'Towle', 'goods', false],
    ['[Card Deck Box] Pokemon', null, 'acc', false],
    ['One Piece Card Game OP-10 Booster Box', null, 'tcg', false],
    ['Nendoroid Frieren', null, 'fig', false], // no chibi category: under Figures
    ['Frieren Original Soundtrack', null, 'cd', true],
  ])('%s (%s) → %s', (name, square, id, exact) =>
    expect(place(name, square)).toMatchObject({ id, exact }),
  );

  it('puts a figure nobody can call bishoujo or not under Figures, with what the shop has to narrow it to', () => {
    expect(place('[Figure] One Piece <Yasopp>', 'Figure')).toEqual({
      id: 'fig',
      exact: false,
      choices: ['bish'],
    });
  });

  it('gives nothing when the shop has no category for that kind at all', () => {
    expect(place('Sanrio 1000-piece Jigsaw Puzzle')).toBeNull();
    expect(
      placeInShop(suggestCategory('Chiikawa Plush Mascot', null)!, 'Chiikawa Plush Mascot', []),
    ).toBeNull();
  });

  it('prefers the category in the ready-made place when the shop has the name twice', () => {
    const twice = [
      { id: 'own', parent_id: 'x', name: 'Plush' },
      { id: 'x', parent_id: null, name: 'My own corner' },
      { id: 'cg', parent_id: null, name: 'Character Goods' },
      { id: 'std', parent_id: 'cg', name: 'Plush' },
    ];
    expect(placeInShop(suggestCategory('Chiikawa Plush', null)!, 'Chiikawa Plush', twice)?.id).toBe(
      'std',
    );
  });
});
