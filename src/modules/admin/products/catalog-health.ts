import { validGtin } from '../../../common/barcode.js';
import { seriesKey } from '../../../common/series-key.js';
import { guessedCondition } from '../../catalog/item-condition.js';

/**
 * Catalog health: what stops an item that is for sale from selling as it is (no photo, no series, a misspelled name...), worked out
 * from plain rows so it can be tested without a database. catalog-health.service.ts loads the rows; the admin's Catalog health
 * screen shows the answer.
 *
 * Who owns what decides what the screen may fix. Series and the shop category live in the shop's own `product_metadata` and are
 * changed through the product update path (AdminProductsService.updateDetails), so a suggested series can be applied with a click.
 * Name, description, price, photos and the Square category come from Square (the sync overwrites them: square-sync.service.ts), so
 * for those the report is only a to-do list.
 */

/** One product that is for sale, as the service reads it. */
export interface HealthProduct {
  id: string;
  name: string;
  /** What shoppers see as the category: the shop category's name, else Square's free-text category. */
  category: string | null;
  /** Square's own free-text category (checked for misspellings; Square owns it). */
  squareCategory: string | null;
  categoryId: string | null;
  description: string | null;
  series: string | null;
  priceCents: number;
  /** Units in stock; null when Square does not track the count. */
  stock: number | null;
  photos: number;
  /** 'square' or 'manual' (added by hand in the admin). */
  source: string;
  /** Falls in one of the storefront's menu sections (Figures, Plushies, Cards, Goods, Media). */
  inMenu: boolean;
  /** Sold as a pre-order: it counts as at least one unit, since every pre-order taken is a sale even with nothing in stock yet. */
  preorder?: boolean;
  /** The barcode Google's feed reads: the shop's own JAN code, else the one Square holds (CatalogService.feed). */
  barcode?: string | null;
  manufacturer?: string | null;
  /** The shop category with its parents, "Figures › Open Box". */
  categoryPath?: string | null;
  /** What staff chose for the piece and for its box (product-condition.ts); null when they chose nothing. */
  condition?: string | null;
  boxCondition?: string | null;
}

/** A series from the shop's list, with its other spellings. */
export interface KnownSeries {
  id: string;
  name: string;
  aliases: string[];
}

export type ProblemKey =
  | 'noPhoto'
  | 'onePhoto'
  | 'noDescription'
  | 'noSeries'
  | 'noCategory'
  | 'noMenuSection'
  | 'zeroPrice'
  | 'misspelling';

/** What keeps an item that is for sale from doing well on Google Shopping. */
export type GoogleProblemKey =
  'noBarcode' | 'badBarcode' | 'noMaker' | 'valuableThin' | 'conditionGuess';

/** Who can fix a problem: the shop's own data (fixed here or elsewhere in the admin) or Square (a to-do list). */
export type Owner = 'shop' | 'square';

/** How sure a series suggestion is: the name says it exactly, the name starts with it, or it is spelled a little differently. */
export type Confidence = 'exact' | 'starts' | 'near';

export interface SeriesSuggestion {
  id: string;
  name: string;
  confidence: Confidence;
}

export interface Misspelling {
  field: 'name' | 'category';
  word: string;
  suggestion: string;
  /** The whole name or category with the word corrected. */
  corrected: string;
}

export interface HealthItem {
  id: string;
  name: string;
  category: string | null;
  series: string | null;
  priceCents: number;
  units: number;
  valueCents: number;
  photos: number;
  source: string;
  /** noDescription: 'none' (empty), 'code' (one word such as "Y" or "YIO20230706") or 'short' (under MIN_DESCRIPTION characters). */
  descriptionIssue?: 'none' | 'code' | 'short';
  /** noSeries: what the name's brackets say, whether or not it matches the series list. */
  nameSays?: string | null;
  /** noSeries: the existing series the name points to, or null when none fits. */
  suggestion?: SeriesSuggestion | null;
  /** misspelling: each suspect word. */
  misspellings?: Misspelling[];
  /** badBarcode: the code as stored, and whether it is no barcode at all or has a wrong last digit. */
  barcode?: string;
  barcodeIssue?: BarcodeIssue;
  /** valuableThin: what there is too little of, and how long the description is. */
  thin?: ('photos' | 'description')[];
  descriptionLength?: number;
  /** conditionGuess: what Google is told, and the words in the item's text it comes from. */
  conditionGuess?: { label: string; matched: string; field: 'condition' | 'boxCondition' };
}

export interface HealthProblem<K extends string = ProblemKey> {
  key: K;
  owner: Owner;
  count: number;
  units: number;
  valueCents: number;
  items: HealthItem[];
}

export interface CatalogHealthReport {
  products: number;
  units: number;
  valueCents: number;
  problems: HealthProblem[];
  /**
   * Google Shopping. Its problems are apart from `problems` on purpose: a website released before them has no words for these keys and
   * would fail on one in its list, and the API is released first.
   */
  google: GoogleHealth;
}

export interface GoogleHealth {
  /** For-sale items in the Google feed: those with a photo and a price (the website's generate-seo.mjs, `feedable`). */
  reach: number;
  /** For-sale items left out of it, and why; an item with neither a photo nor a price is in both counts, and in `neither`. */
  leftOut: number;
  noPhoto: number;
  noPrice: number;
  neither: number;
  /** Of those that reach it, how many are sent without a barcode: none stored, or one that is not valid. */
  withoutBarcode: number;
  problems: HealthProblem<GoogleProblemKey>[];
}

/** A description shorter than this says nothing a shopper can use (the same bar as Admin > Descriptions' MIN_DESCRIPTION). */
export const MIN_DESCRIPTION = 40;

/**
 * Units an item stands for: its stock count, or one when Square does not count it. A pre-order is at least one, so one with
 * nothing in stock yet still carries its price and does not sink to the bottom of every list.
 */
export const unitsOf = (stock: number | null, preorder = false) =>
  stock == null ? 1 : Math.max(preorder ? 1 : 0, stock);

/** A description's words alone: HTML tags and entities are not counted. */
const plainText = (description: string | null) =>
  (description ?? '')
    .replace(/<[^>]*>/g, ' ')
    .replace(/&[a-z#0-9]+;/gi, ' ')
    .replace(/\s+/g, ' ')
    .trim();

/** Why a description does not count as one, or null when it is fine. HTML tags and entities are not counted. */
export function descriptionIssue(description: string | null): 'none' | 'code' | 'short' | null {
  const text = plainText(description);
  if (!text) return 'none';
  if (text.length >= MIN_DESCRIPTION) return null;
  return /\s/.test(text) ? 'short' : 'code';
}

export type BarcodeIssue = 'notBarcode' | 'checkDigit';

/** What is wrong with a stored barcode, by the rule Google's feed uses (validGtin): 'none' when there is none, null when it is fine. */
export function barcodeIssue(code: string | null | undefined): 'none' | BarcodeIssue | null {
  const digits = (code ?? '').replace(/[\s-]/g, '');
  if (!digits) return 'none';
  if (validGtin(digits)) return null;
  return /^(\d{8}|\d{12,14})$/.test(digits) && !/^0+$/.test(digits) ? 'checkDigit' : 'notBarcode';
}

/** Over this price an item is worth at least this many photos and this long a description. */
export const VALUABLE_CENTS = 15000;
export const VALUABLE_PHOTOS = 3;
export const VALUABLE_DESCRIPTION = 200;

/** What a valuable item has too little of; empty when it has enough or is not over VALUABLE_CENTS. */
export function valuableThin(p: Pick<HealthProduct, 'priceCents' | 'photos' | 'description'>) {
  const thin: ('photos' | 'description')[] = [];
  if (p.priceCents <= VALUABLE_CENTS) return thin;
  if (p.photos < VALUABLE_PHOTOS) thin.push('photos');
  if (plainText(p.description).length < VALUABLE_DESCRIPTION) thin.push('description');
  return thin;
}

/**
 * The edit distance between two words, counting a swap of neighbouring letters as one edit ("badeg" → "badge"). Stops early and
 * returns max + 1 once the words are known to be further apart than `max`.
 */
export function editDistance(a: string, b: string, max = Infinity): number {
  if (Math.abs(a.length - b.length) > max) return max + 1;
  const rows: number[][] = [Array.from({ length: b.length + 1 }, (_, j) => j)];
  for (let i = 1; i <= a.length; i++) {
    const row = [i];
    let best = i;
    for (let j = 1; j <= b.length; j++) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1;
      let d = Math.min(rows[i - 1][j] + 1, row[j - 1] + 1, rows[i - 1][j - 1] + cost);
      if (i > 1 && j > 1 && a[i - 1] === b[j - 2] && a[i - 2] === b[j - 1])
        d = Math.min(d, rows[i - 2][j - 2] + 1);
      row.push(d);
      best = Math.min(best, d);
    }
    if (best > max) return max + 1;
    rows.push(row);
  }
  return rows[a.length][b.length];
}

/** How many edits a word of this length may be away and still count as the same word. */
const allowedEdits = (length: number) => (length >= 9 ? 2 : length >= 5 ? 1 : 0);

/**
 * Where a product name says its series. The shop's names follow "[Type] Series <Character>" ("[Acrylic Stand] Re:zero <Rem>"): the
 * type is in the square brackets at the start and is never the series; the series is the text after it, up to the character in angle
 * brackets. Names written by Gleamshelf end with the series in brackets instead ("Rem 1/7 Scale Figure (Re:Zero)"). Anything else
 * (no brackets, brackets elsewhere, a bracket left open) says nothing.
 */
export function seriesFromName(name: string): string | null {
  const tagged = /^\s*[[【]([^\]】]*)[\]】]\s*(.*)$/s.exec(name);
  if (tagged) {
    const rest = tagged[2].split(/[<＜]/)[0].split('|')[0].trim();
    return rest || null;
  }
  const trailing = /[([]([^()[\]]+)[)\]]\s*$/.exec(name);
  const text = trailing?.[1].trim();
  return text || null;
}

const words = (text: string) => text.split(/[^\p{L}\p{N}]+/u).filter(Boolean);

/**
 * The existing series a product's name points to, and how sure that is: `exact` when the bracket text is the series (or one of its
 * other spellings), `starts` when the text begins with it ("Hololive Large" → Hololive), `near` when it is a letter or two away
 * ("Hololve"). Null when nothing in the list fits; a new series is for staff to type, never guessed.
 */
export function suggestSeries(
  name: string,
  series: KnownSeries[],
): { nameSays: string | null; suggestion: SeriesSuggestion | null } {
  const nameSays = seriesFromName(name);
  if (!nameSays) return { nameSays: null, suggestion: null };
  const keys = series.flatMap((s) =>
    [s.name, ...s.aliases]
      .map((spelling) => ({ s, key: seriesKey(spelling) }))
      .filter((k) => k.key),
  );
  const parts = words(nameSays);
  // the longest run of leading words that is a series wins, so "Re Zero Rem" is Re:Zero and not a shorter series
  for (let k = parts.length; k >= 1; k--) {
    const key = seriesKey(parts.slice(0, k).join(' '));
    const hit = keys.find((c) => c.key === key && (k === parts.length || c.key.length >= 3));
    if (hit)
      return {
        nameSays,
        suggestion: {
          id: hit.s.id,
          name: hit.s.name,
          confidence: k === parts.length ? 'exact' : 'starts',
        },
      };
  }
  let best: { s: KnownSeries; distance: number } | null = null;
  for (let k = parts.length; k >= 1; k--) {
    const key = seriesKey(parts.slice(0, k).join(' '));
    for (const c of keys) {
      const allowed = Math.min(allowedEdits(key.length), allowedEdits(c.key.length));
      if (!allowed) continue;
      const distance = editDistance(key, c.key, allowed);
      if (distance <= allowed && (!best || distance < best.distance)) best = { s: c.s, distance };
    }
  }
  return {
    nameSays,
    suggestion: best ? { id: best.s.id, name: best.s.name, confidence: 'near' } : null,
  };
}

/**
 * Everyday words of the shop's listings, so misspellings of them can be caught ("Towle" for towel, "Pulsh" for plush). Series names
 * and shop category names are added to these when the report is built.
 */
export const COMMON_WORDS = [
  'academia',
  'acrylic',
  'action',
  'apparel',
  'artbook',
  'badge',
  'blanket',
  'blind',
  'bottle',
  'button',
  'canvas',
  'chain',
  'charm',
  'clear',
  'coaster',
  'collection',
  'crocodile',
  'cushion',
  'deluxe',
  'diorama',
  'edition',
  'exclusive',
  'figma',
  'figure',
  'gashapon',
  'gunpla',
  'hoodie',
  'keychain',
  'large',
  'limited',
  'magnet',
  'mascot',
  'model',
  'nendoroid',
  'original',
  'panel',
  'pillow',
  'plush',
  'plushie',
  'poster',
  'pouch',
  'premium',
  'prize',
  'rubber',
  'scale',
  'shikishi',
  'shirt',
  'sleeve',
  'small',
  'special',
  'standee',
  'statue',
  'sticker',
  'strap',
  'supply',
  'tamagotchi',
  'tapestry',
  'towel',
  'trading',
  'version',
  'wallet',
];

/** A name word used by at least this many products counts as a real word, unless a trusted word is a letter away. */
const COMMON_IN_CATALOG = 3;

/**
 * Real English words a letter away from a COMMON_WORDS entry, which product names use on purpose ("Straw Hat Crew", "Tower of God",
 * "Battle", "Status"). They are never flagged. Add to it when the report flags a real word.
 */
export const REAL_WORDS = [
  'auction',
  'badger',
  'battle',
  'bland',
  'blink',
  'blond',
  'blush',
  'budge',
  'canvass',
  'chair',
  'chart',
  'chasm',
  'clean',
  'couch',
  'dowel',
  'flush',
  'grading',
  'lager',
  'mallet',
  'modem',
  'motel',
  'pooch',
  'posted',
  'pride',
  'roster',
  'rubble',
  'scalp',
  'scrap',
  'shale',
  'shall',
  'short',
  'skirt',
  'smell',
  'stall',
  'status',
  'stature',
  'straw',
  'stray',
  'strip',
  'touch',
  'tower',
  'vowel',
  'walled',
  'willow',
];

/** A word used in at least this many descriptions is a real word (descriptions are written out, names are typed in a hurry). */
const REAL_IN_DESCRIPTIONS = 2;

export interface Vocabulary {
  /** Words that are right by definition: COMMON_WORDS, series and shop category names. */
  trusted: Set<string>;
  /** Words that are right but should not be suggested as corrections: REAL_WORDS and words of the shop's descriptions. */
  real: Set<string>;
  /** How many products use each word in their name (the whole catalog, sold out too). */
  frequency: Map<string, number>;
}

/** Lower-case latin words of five letters or more: shorter words and other scripts are too easy to get wrong. */
const latinWords = (text: string) =>
  (text.toLowerCase().match(/[a-z]+/g) ?? []).filter((w) => w.length >= 5);

/** Builds the vocabulary from trusted text (series, categories), every product name and every description in the catalog. */
export function buildVocabulary(
  trustedTexts: string[],
  allNames: string[],
  descriptions: string[] = [],
): Vocabulary {
  const trusted = new Set(COMMON_WORDS);
  for (const t of trustedTexts) for (const w of latinWords(t)) trusted.add(w);
  const count = (texts: string[]) => {
    const n = new Map<string, number>();
    for (const text of texts)
      for (const w of new Set(latinWords(text))) n.set(w, (n.get(w) ?? 0) + 1);
    return n;
  };
  const real = new Set(REAL_WORDS);
  for (const [w, n] of count(descriptions)) if (n >= REAL_IN_DESCRIPTIONS) real.add(w);
  return { trusted, real, frequency: count(allNames) };
}

const isPluralOf = (a: string, b: string) =>
  a === `${b}s` || a === `${b}es` || b === `${a}s` || b === `${a}es`;

// the same words come up in many names, so each vocabulary remembers its answers
const corrections = new WeakMap<Vocabulary, Map<string, string | null>>();

/** The word a suspect word was probably meant to be, or null when it looks fine. */
export function correctionFor(word: string, vocab: Vocabulary): string | null {
  let memo = corrections.get(vocab);
  if (!memo) corrections.set(vocab, (memo = new Map()));
  if (!memo.has(word)) memo.set(word, findCorrection(word, vocab));
  return memo.get(word)!;
}

function findCorrection(word: string, vocab: Vocabulary): string | null {
  if (vocab.trusted.has(word) || vocab.real.has(word)) return null;
  const allowed = allowedEdits(word.length);
  const ownCount = vocab.frequency.get(word) ?? 0;
  let best: { w: string; distance: number; count: number } | null = null;
  const consider = (w: string, count: number, isTrusted: boolean) => {
    if (w === word || isPluralOf(w, word)) return;
    // a word many products share is a real word unless a trusted one is a letter away; an untrusted one must be far more common
    if (!isTrusted && count < Math.max(COMMON_IN_CATALOG, ownCount * 3)) return;
    const distance = editDistance(word, w, allowed);
    if (distance > allowed) return;
    if (!best || distance < best.distance || (distance === best.distance && count > best.count))
      best = { w, distance, count };
  };
  for (const w of vocab.trusted) consider(w, vocab.frequency.get(w) ?? Infinity, true);
  if (!best) for (const [w, count] of vocab.frequency) consider(w, count, false);
  return (best as { w: string } | null)?.w ?? null;
}

/** Writes a correction in the case the word had: "Towle" → "Towel", "PULSH" → "PLUSH", "badeg" → "badge". */
const inCaseOf = (original: string, fix: string) =>
  original === original.toUpperCase()
    ? fix.toUpperCase()
    : original[0] === original[0].toUpperCase()
      ? fix[0].toUpperCase() + fix.slice(1)
      : fix;

/** Every suspect word in a text, each with the text as it would read corrected. */
export function findMisspellings(
  field: 'name' | 'category',
  text: string | null,
  vocab: Vocabulary,
): Misspelling[] {
  if (!text) return [];
  const found: Misspelling[] = [];
  const seen = new Set<string>();
  for (const match of text.matchAll(/[A-Za-z]+/g)) {
    const word = match[0];
    const lower = word.toLowerCase();
    if (lower.length < 5 || seen.has(lower)) continue;
    seen.add(lower);
    const fix = correctionFor(lower, vocab);
    if (!fix) continue;
    const suggestion = inCaseOf(word, fix);
    const corrected = text.replace(new RegExp(`\\b${word}\\b`, 'g'), suggestion);
    found.push({ field, word, suggestion, corrected });
  }
  return found;
}

/** The problems in the order the screen lists them, with who can fix each. */
export const PROBLEMS: { key: ProblemKey; owner: Owner }[] = [
  { key: 'noPhoto', owner: 'square' },
  { key: 'zeroPrice', owner: 'square' },
  { key: 'noSeries', owner: 'shop' },
  { key: 'noMenuSection', owner: 'shop' },
  { key: 'noCategory', owner: 'shop' },
  { key: 'misspelling', owner: 'square' },
  { key: 'noDescription', owner: 'square' },
  { key: 'onePhoto', owner: 'square' },
];

/** The Google Shopping problems in the order the screen lists them. Photos and descriptions are Square's, the rest is the shop's own. */
export const GOOGLE_PROBLEMS: { key: GoogleProblemKey; owner: Owner }[] = [
  { key: 'valuableThin', owner: 'square' },
  { key: 'noBarcode', owner: 'shop' },
  { key: 'badBarcode', owner: 'shop' },
  { key: 'noMaker', owner: 'shop' },
  { key: 'conditionGuess', owner: 'shop' },
];

/** Each problem with its items, the largest stock value first, and their totals. */
function listProblems<K extends string>(
  problems: { key: K; owner: Owner }[],
  lists: Map<K, HealthItem[]>,
): HealthProblem<K>[] {
  return problems.map(({ key, owner }) => {
    const items = lists
      .get(key)!
      .sort(
        (a, b) => b.valueCents - a.valueCents || b.units - a.units || a.name.localeCompare(b.name),
      );
    return {
      key,
      owner,
      count: items.length,
      units: items.reduce((n, i) => n + i.units, 0),
      valueCents: items.reduce((n, i) => n + i.valueCents, 0),
      items,
    };
  });
}

/** The whole report: every for-sale product checked for every problem, each list sorted by the stock value it holds back. */
export function buildCatalogHealth(
  products: HealthProduct[],
  series: KnownSeries[],
  vocab: Vocabulary,
): CatalogHealthReport {
  const lists = new Map<ProblemKey, HealthItem[]>(PROBLEMS.map((p) => [p.key, []]));
  const googleLists = new Map<GoogleProblemKey, HealthItem[]>(
    GOOGLE_PROBLEMS.map((p) => [p.key, []]),
  );
  const google = { leftOut: 0, noPhoto: 0, noPrice: 0, neither: 0, withoutBarcode: 0 };
  let units = 0;
  let valueCents = 0;
  for (const p of products) {
    const u = unitsOf(p.stock, p.preorder);
    const base: HealthItem = {
      id: p.id,
      name: p.name,
      category: p.category,
      series: p.series,
      priceCents: p.priceCents,
      units: u,
      valueCents: u * p.priceCents,
      photos: p.photos,
      source: p.source,
    };
    units += u;
    valueCents += base.valueCents;
    const add = (key: ProblemKey, extra: Partial<HealthItem> = {}) =>
      lists.get(key)!.push({ ...base, ...extra });
    if (p.photos === 0) add('noPhoto');
    if (p.photos === 1) add('onePhoto');
    if (p.priceCents <= 0) add('zeroPrice');
    const issue = descriptionIssue(p.description);
    if (issue) add('noDescription', { descriptionIssue: issue });
    if (!p.series?.trim()) add('noSeries', suggestSeries(p.name, series));
    if (!p.categoryId) add('noCategory');
    if (!p.inMenu) add('noMenuSection');
    const misspellings = [
      ...findMisspellings('name', p.name, vocab),
      ...findMisspellings('category', p.squareCategory, vocab),
    ];
    if (misspellings.length) add('misspelling', { misspellings });

    const addGoogle = (key: GoogleProblemKey, extra: Partial<HealthItem> = {}) =>
      googleLists.get(key)!.push({ ...base, ...extra });
    const noPhoto = p.photos === 0;
    const noPrice = p.priceCents <= 0;
    if (noPhoto) google.noPhoto++;
    if (noPrice) google.noPrice++;
    if (noPhoto && noPrice) google.neither++;
    const barcode = barcodeIssue(p.barcode);
    if (noPhoto || noPrice) google.leftOut++;
    else if (barcode) google.withoutBarcode++;
    if (barcode === 'none') addGoogle('noBarcode');
    else if (barcode)
      addGoogle('badBarcode', { barcode: p.barcode!.trim(), barcodeIssue: barcode });
    if (!p.manufacturer?.trim()) addGoogle('noMaker');
    const thin = valuableThin(p);
    if (thin.length)
      addGoogle('valuableThin', { thin, descriptionLength: plainText(p.description).length });
    const guess = guessedCondition(p);
    if (guess)
      addGoogle('conditionGuess', {
        conditionGuess: { label: guess.label, matched: guess.matched!, field: guess.field },
      });
  }
  return {
    products: products.length,
    units,
    valueCents,
    problems: listProblems(PROBLEMS, lists),
    google: {
      reach: products.length - google.leftOut,
      ...google,
      problems: listProblems(GOOGLE_PROBLEMS, googleLists),
    },
  };
}
