// A ready-made category tree modelled on AmiAmi's (Figures > Bishoujo Figures, Character Goods > Plush, ...), and the
// rules that suggest where a product belongs in it from its name and its Square category. Suggestions are only ever
// shown to a person, who applies them; nothing here changes a product by itself.

export interface StandardCategory {
  name: string;
  children: string[];
}

export const STANDARD_TREE: StandardCategory[] = [
  {
    name: 'Figures',
    children: [
      'Bishoujo Figures',
      'Character Figures',
      'Kuji Prize Figures',
      'Action Figures',
      'Chibi Figures',
      'Trading & Blind Box Figures',
      'Dolls',
    ],
  },
  {
    name: 'Character Goods',
    children: [
      'Acrylic Stands & Keychains',
      'Can Badges & Pins',
      'Plush',
      'Tapestries & Posters',
      'Fashion & Bags',
      'Stationery',
      'Household Goods',
      'Calendars',
    ],
  },
  { name: 'Trading Cards', children: ['Card Games', 'Trading Cards', 'Card Supplies'] },
  {
    name: 'Books & Media',
    children: ['Books & Manga', 'Art Books', 'Blu-ray & DVD', 'CDs', 'Video Games'],
  },
  { name: 'Toys & Puzzles', children: ['Tokusatsu Toys', "Kids' Toys", 'Jigsaw Puzzles'] },
];

/** A figure of a girl character is a bishoujo figure; any other character's is a character figure (AmiAmi's split). */
export const FIGURE_CHOICES = ['Bishoujo Figures', 'Character Figures'] as const;

const KIT =
  /\b(model kit|plastic model|plamo|kit|1\/(35|48|60|72|100|144|700)|hguc|entry grade|30 ?minutes|30mm|30ms|figure-?rise)\b/i;

/**
 * First match wins: the most specific kinds of item come first, plain "figure" last. A null category means the item has no
 * place in the tree (model kits, vehicle models): no suggestion, so it isn't filed as a figure by mistake.
 */
const RULES: [RegExp, string | null, ((text: string) => boolean)?][] = [
  // a bag of mixed items is no kind of item (and not a "bag" to wear)
  [/\b(mystery|lucky|paper|gift) bags?\b/i, null],
  [
    /\b(card )?sleeves?\b|\bplay ?mats?\b|\bdeck ?(box|case)\b|\bcard binder\b|\btop ?loaders?\b/i,
    'Card Supplies',
  ],
  [
    /\b(booster|tcg|ccg|card game|starter deck|structure deck|starter set|pok[eé]mon (card|tcg)|one piece card|yu-?gi-?oh|weiss schwarz|union arena|digimon card|lorcana|magic: the gathering|mtg|battle spirits|vanguard)\b/i,
    'Card Games',
  ],
  [
    /\b(trading cards?|card pack|collection cards?|metallic cards?|clear cards?)\b|^\[cards?\]/i,
    'Trading Cards',
  ],
  // model kits and their tools: not in the tree
  [
    /\b(nippers?|airbrush|primer|top coat|panel liner|gundam marker|hobby paint|mr\.? ?hobby)\b/i,
    null,
  ],
  [/\b(gunpla|gundam)\b/i, null, (t) => KIT.test(t) || /\b(hg|rg|mg|pg|sd|eg)\b/.test(t)],
  [KIT, null],
  [/\b(dolls?|dollfie|obitsu|pullip|blythe|harmonia bloom)\b/i, 'Dolls'],
  [
    /\b(blind ?box|trading figures?|gashapon|gachapon|gacha|capsule toys?|mystery box|random box)\b/i,
    'Trading & Blind Box Figures',
  ],
  // Ichiban Kuji and crane-game prize figures. The prize lines are always figures; "kuji" or "prize" only with a figure word,
  // so a kuji towel or acrylic stand goes on to its own kind
  [
    /\b(luminasta|q ?posket|noodle stopper|spm|trio-try-it|glitter ?& ?glamours|espresto|relax ?time|exq|figurizma)\b/i,
    'Kuji Prize Figures',
  ],
  [
    /\b(ichiban[ -]?kuji|kuji|prize|banpresto)\b|一番くじ/i,
    'Kuji Prize Figures',
    (t) => /\b(figures?|figurine|statue)\b|フィギュア/i.test(t),
  ],
  [
    /\b(nendoroid|chibi|deformed|look ?up|fuwa ?puchi|puchi|petit|mini figures?|sd figures?)\b/i,
    'Chibi Figures',
  ],
  [
    /\b(figma|s\.?\s?h\.?\s?figuarts|figuarts|revoltech|action figures?|articulated|pos(e)?able|amazing yamaguchi|mafex|threezero|robot spirits|metal build)\b/i,
    'Action Figures',
  ],
  // (with the ways the shop's own Square categories misspell it)
  [/\b(plush(ies|ie|y)?|plusy|pulsh|nuigurumi|stuffed|mochi ?mochi|mascot)\b/i, 'Plush'],
  [
    /\b(acrylic|acryl|keychains?|key ?chains?|key ?rings?|straps?|charms?|standees?)\b/i,
    'Acrylic Stands & Keychains',
  ],
  [/\b(can badges?|badges?|badeg|buttons?|enamel pins?|pins?)\b/i, 'Can Badges & Pins'],
  [
    /\b(tapestry|tapestries|posters?|wall scrolls?|art prints?|shikishi|canvas art|(illustration|canvas|art) ?boards?)\b/i,
    'Tapestries & Posters',
  ],
  [/\bcalendars?\b/i, 'Calendars'],
  [/\b(jigsaw|puzzles?)\b/i, 'Jigsaw Puzzles'],
  [/\b(blu-?ray|dvd)\b/i, 'Blu-ray & DVD'],
  [/\b(cd|soundtrack|ost|album|vinyl)\b/i, 'CDs'],
  [
    /\b(art ?books?|art ?works|illustrations? (book|collection)|visual book|fan ?book|setting materials)\b/i,
    'Art Books',
  ],
  [/\b(manga|light novels?|novels?|comics?|vol\.?\s*\d+|volume \d+|books?)\b/i, 'Books & Manga'],
  [/\b(nintendo switch|ps[345]|playstation|xbox|video games?|game software)\b/i, 'Video Games'],
  [
    /\b(t-?shirts?|shirts?|hoodies?|jackets?|sweatshirts?|caps?|hats?|socks|cloth(es|ing)?|tote|bags?|backpacks?|pouch(es)?|wallets?|apparel|cosplay|wigs?)\b/i,
    'Fashion & Bags',
  ],
  [
    /\b(stickers?|clear files?|notebooks?|pens?|pencils?|memo pads?|clear file folders?|folders?|masking tapes?|stationery|bookmarks?|post ?cards?)\b/i,
    'Stationery',
  ],
  [
    /\b(mugs?|cups?|tumblers?|bottles?|glass(es)?|plates?|towels?|towles?|blankets?|pillows?|cushions?|dakimakura|lamps?|clocks?|coasters?|mouse ?pads?|desk mats?|home goods)\b/i,
    'Household Goods',
  ],
  // a car, train or military model has no place in the tree, unless something more specific matched first ("Cars" plush)
  [
    /\b(cars?|nissan|toyota|honda|mazda|subaru|mitsubishi|porsche|ferrari|lamborghini|skyline|gt-?r|trucks?|motorcycles?|trains?|tomica|hot wheels|diecast|die-cast|tank|aircraft|warship|battleship|military|fighter jet)\b/i,
    null,
  ],
  [
    /\b(kamen rider|ultraman|super sentai|power rangers|henshin|dx )\b/i,
    'Tokusatsu Toys',
    (t) => !FIGURE.test(t),
  ],
  [/\b(kids'? toys?|toys?)\b/i, "Kids' Toys"],
];

const FIGURE =
  /\b(figures?|figurines?|statue|scale|prize|pop up parade|q ?posket|noodle stopper|luminasta|spm|precious|trio-try-it|glitter ?& ?glamours|espresto|relax ?time|exq|1\/\d+)\b|フィギュア/i;
const GIRL = /\b(bishoujo|bishojo|girls?|female|women)\b/i;
const OTHER_CHARACTER = /\b(bishounen|bishonen|boys?|male|men|action figures?)\b/i;

export interface Suggestion {
  /** The category name in STANDARD_TREE, or null when a person has to choose. */
  category: string | null;
  /** When a person must choose, the names to choose from (a figure whose character could be a girl or not). */
  choices: string[];
  /** Why: which words led to it. */
  reason: string;
}

/**
 * Where a product probably belongs, from its name first and then its Square category (which may carry the shop's
 * own split, such as "Bishoujo Figures"). Null when nothing points anywhere.
 */
export function suggestCategory(name: string, squareCategory: string | null): Suggestion | null {
  // The shop writes the kind of item first, "[Towel] Natsume's Book of Friends" or "Figure : Yor": that says more than any
  // word of the title, which is a series' name ("Book of Friends" is no book, a Yu-Gi-Oh! figure no card game)
  const label =
    name.match(/^\s*[[<]([^\]>]{2,30})[\]>]/)?.[1] ??
    name.match(/^\s*([\p{L} ]{3,24}?)\s+:\s/u)?.[1];
  const figureLabel = !!label && FIGURE.test(label);
  for (const [text, where] of [
    [label ?? '', 'name'],
    [name, 'name'],
    [squareCategory ?? '', 'Square category'],
  ] as const) {
    if (!text) continue;
    for (const [pattern, category, also] of RULES) {
      // the shop's own Square category "Action Figures" holds figures of male characters, not only poseable ones
      if (where === 'Square category' && category === 'Action Figures') continue;
      // labelled a figure: the title can only say which kind of figure
      if (figureLabel && text !== label && !(category && /Figures$|^Dolls$/.test(category)))
        continue;
      const hit = text.match(pattern);
      if (hit && (!also || also(text === label ? name : text)))
        return category ? { category, choices: [], reason: `"${hit[0]}" in the ${where}` } : null;
    }
  }
  const figureWord = name.match(FIGURE) ?? squareCategory?.match(FIGURE);
  if (!figureWord) return null;
  // Girl or not: the Square category may already say; otherwise a person picks
  for (const text of [squareCategory ?? '', name]) {
    if (GIRL.test(text))
      return {
        category: 'Bishoujo Figures',
        choices: [],
        reason: `"${text.match(GIRL)![0]}" with "${figureWord[0]}"`,
      };
    if (OTHER_CHARACTER.test(text))
      return {
        category: 'Character Figures',
        choices: [],
        reason: `"${text.match(OTHER_CHARACTER)![0]}" with "${figureWord[0]}"`,
      };
  }
  return {
    category: null,
    choices: [...FIGURE_CHOICES],
    reason: `"${figureWord[0]}" in the name: pick Bishoujo (a girl character) or Character`,
  };
}

// ---- Finding the place in the shop's own tree ----
// A shop rarely has the ready-made tree name for name: it has "Plushies" for Plush, "Keychains" apart from acrylic stands, or only
// "Figures" with nothing beneath. So a suggestion is looked up under every name a shop may use for it, the closest first and the
// wide group last: a figure nobody can call bishoujo or not still belongs under "Figures", where shoppers will find it.

export interface ShopCategoryRef {
  id: string;
  parent_id: string | null;
  name: string;
}

/** A category name as compared: case, "&" and plurals don't count ("Bishoujo Figure" is "Bishoujo Figures", "Video ＆ Music" is "Video & Music"). */
export const nameKey = (name: string) =>
  name
    .normalize('NFKC')
    .toLowerCase()
    .replace(/&/g, ' and ')
    .split(/[^\p{L}\p{N}]+/u)
    .filter(Boolean)
    .map((w) => w.replace(/ies$/, 'y').replace(/s$/, ''))
    .join(' ');

const FIGURES = ['Figures'];
const GOODS = ['Character Goods', 'Goods', 'Merchandise', 'Merch'];
const KEYCHAIN = /key ?(chain|ring)|strap|charm/i;
const ACRYLIC = /acryl|standee/i;

/** Other names for each category of the tree, closest first. A name with a pattern counts only for a product whose text has those words. */
const OTHER_NAMES: Record<string, (string | [string, RegExp])[]> = {
  'Bishoujo Figures': ['Bishoujo', ...FIGURES],
  'Character Figures': FIGURES,
  'Kuji Prize Figures': ['Prize Figures', 'Kuji', ...FIGURES],
  'Action Figures': FIGURES,
  'Chibi Figures': ['Nendoroids', ...FIGURES],
  'Trading & Blind Box Figures': ['Blind Boxes', 'Trading Figures', ...FIGURES],
  Dolls: FIGURES,
  'Acrylic Stands & Keychains': [
    ['Keychains', KEYCHAIN],
    ['Keychains & Straps', KEYCHAIN],
    ['Acrylic Stands', ACRYLIC],
    ['Acrylics', ACRYLIC],
    ['Badges & Acrylics', ACRYLIC],
    ...GOODS,
  ],
  'Can Badges & Pins': ['Badges & Pins', 'Badges', 'Pins', 'Badges & Acrylics', ...GOODS],
  Plush: ['Plushies', 'Plush Toys', 'Plushes', ...GOODS],
  'Tapestries & Posters': [
    'Posters & Tapestries',
    'Posters',
    'Tapestries',
    'Apparel & Posters',
    ...GOODS,
  ],
  'Fashion & Bags': ['Apparel', 'Clothing', 'Fashion', 'Apparel & Posters', ...GOODS],
  Stationery: [['Clear Files', /clear ?file|folder/i], ['Stickers', /sticker/i], ...GOODS],
  'Household Goods': ['Home Goods', 'Household', ...GOODS],
  Calendars: GOODS,
  'Card Games': ['Trading Card Games', 'TCG', 'Trading Cards'],
  'Trading Cards': ['Cards', 'TCG'],
  'Card Supplies': ['TCG Accessories', 'Card Accessories', 'TCG Supplies', 'TCG', 'Trading Cards'],
  'Books & Manga': ['Manga', 'Books', 'Books & Media'],
  'Art Books': ['Books', 'Books & Media'],
  'Blu-ray & DVD': ['Video', 'Video & Music', 'Books & Media'],
  CDs: ['Music', 'Video & Music', 'Books & Media'],
  'Video Games': ['Games', 'Books & Media'],
  'Tokusatsu Toys': ['Tokusatsu', 'Tokusatsu & Kaiju', 'Toys & Puzzles', 'Toys'],
  "Kids' Toys": ['Toys', 'Toys & Puzzles'],
  'Jigsaw Puzzles': ['Puzzles', 'Toys & Puzzles'],
};

/** The shop's category with this name, preferring the one under the tree's own group when the shop has the name twice. */
function named(name: string, categories: ShopCategoryRef[]): ShopCategoryRef | null {
  const matches = categories.filter((c) => nameKey(c.name) === nameKey(name));
  if (matches.length < 2) return matches[0] ?? null;
  const group = STANDARD_TREE.find((t) => t.children.includes(name))?.name;
  const parentName = (c: ShopCategoryRef) => categories.find((p) => p.id === c.parent_id)?.name;
  return (
    matches.find((c) => group && nameKey(parentName(c) ?? '') === nameKey(group)) ??
    matches.find((c) => !c.parent_id) ??
    matches[0]
  );
}

export interface Placement {
  /** The shop's category the product would go in. */
  id: string;
  /** False when the shop has no category of that exact kind and a wider one was taken ("Figures" for a bishoujo figure). */
  exact: boolean;
  /** The shop's categories a person can narrow it to with one click (a figure: Bishoujo or Character), when the shop has them. */
  choices: string[];
}

/**
 * Where a suggestion lands in this shop's categories, or null when the shop has no category for it at all. `text` is the
 * product's name and Square category, which decide between names that split a tree category ("Keychains" or "Acrylic Stands").
 */
export function placeInShop(
  suggestion: Suggestion,
  text: string,
  categories: ShopCategoryRef[],
): Placement | null {
  const choices = suggestion.choices
    .map((name) => named(name, categories)?.id)
    .filter((id): id is string => !!id);
  // a figure that is bishoujo or not: under "Figures" until a person says which
  const wanted: (string | [string, RegExp])[] = suggestion.category
    ? [suggestion.category, ...(OTHER_NAMES[suggestion.category] ?? [])]
    : suggestion.choices.length
      ? FIGURES
      : [];
  for (const [n, entry] of wanted.entries()) {
    const [name, when] = typeof entry === 'string' ? [entry, null] : entry;
    if (when && !when.test(text)) continue;
    const found = named(name, categories);
    if (found) return { id: found.id, exact: n === 0 && !!suggestion.category, choices };
  }
  return null;
}
