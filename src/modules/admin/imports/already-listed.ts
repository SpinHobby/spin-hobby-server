import { flat, sameName } from './duplicates.js';

/**
 * Is the box in a photo a product the shop already lists? Asked by the photo computer BEFORE it makes a draft (docs/GLEAMSHELF.md, "Already
 * listed"), so a yes stops the work: unlike duplicates.ts, whose guesses a person only looks at, this must never take another version, line or
 * character for the same product. Whatever cannot be told is "no", and the full draft is made as always.
 */

export type ListedBy = 'barcode' | 'identity';
export const LISTED_BY: ListedBy[] = ['barcode', 'identity'];
/** At most this many listings are named: more products than this under one barcode say nothing about which it is. */
export const MAX_LISTED = 3;

/** The mark a draft carries when the photo computer stopped because the shop lists the product. */
export interface AlreadyListedMark {
  by: ListedBy;
  productIds: string[];
}

/** What was read off the box, as printed; null for what was not. */
export interface BoxIdentity {
  maker: string | null;
  line: string | null;
  character: string | null;
  /** The character in English letters, sent only when the box prints it too. */
  characterEnglish: string | null;
  version: string | null;
  series: string | null;
  title: string | null;
}
const IDENTITY_FIELDS = [
  'maker',
  'line',
  'character',
  'characterEnglish',
  'version',
  'series',
  'title',
] as const satisfies readonly (keyof BoxIdentity)[];

/** What the shop knows of a product that tells it from another. */
export interface ListedProduct {
  id: string;
  name: string;
  series: string | null;
  character: string | null;
  maker: string | null;
  line: string | null;
  version: string | null;
}

/** The identity as sent: known fields only, as text of at most 200 characters. Null when there is nothing to go by. */
export function parseBoxIdentity(raw: unknown): BoxIdentity | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const said = raw as Record<string, unknown>;
  const identity = Object.fromEntries(
    IDENTITY_FIELDS.map((k) => {
      const v = said[k];
      return [k, typeof v === 'string' ? v.trim().slice(0, 200) || null : null];
    }),
  ) as unknown as BoxIdentity;
  return IDENTITY_FIELDS.some((k) => identity[k]) ? identity : null;
}

/** The mark as a draft carries it; null when there is none or it is not readable. */
export function parseAlreadyListed(raw: unknown): AlreadyListedMark | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const { by, productIds } = raw as Record<string, unknown>;
  const known = LISTED_BY.find((b) => b === by);
  if (!known || !Array.isArray(productIds)) return null;
  const ids = productIds.filter(
    (id): id is string => typeof id === 'string' && !!id && id.length <= 64,
  );
  return ids.length ? { by: known, productIds: [...new Set(ids)].slice(0, MAX_LISTED) } : null;
}

/**
 * Words that say nothing about WHICH product it is. Far fewer than the generic words of duplicates.ts: "special", "limited" or a number can be
 * the whole difference between two versions, so they count here.
 */
const EMPTY_WORDS = new Set([
  'figure',
  'figures',
  'figurine',
  'statue',
  'prize',
  'anime',
  'ver',
  'version',
  'the',
  'of',
  'and',
  'with',
  'from',
  'for',
  'フィギュア',
]);

/** Words and numbers, and symbols such as + or ★, which can be all that tells two versions apart. Punctuation and mere decoration are neither. */
const WORD = /[\p{L}\p{N}]+|(?:(?![~|`^=<>©®])\p{S})+/gu;
const words = (...texts: (string | null | undefined)[]): Set<string> =>
  new Set(texts.flatMap((t) => (flat(t).match(WORD) ?? []).filter((w) => !EMPTY_WORDS.has(w))));
const without = (a: Set<string>, ...others: Set<string>[]) =>
  new Set([...a].filter((w) => !others.some((o) => o.has(w))));
const within = (a: Set<string>, b: Set<string>) => [...a].every((w) => b.has(w));
const equal = (a: Set<string>, b: Set<string>) => a.size === b.size && within(a, b);

const JAPANESE = /[\u3040-\u30ff\u3400-\u9fff]/u;
/** Both are known, are written the same way (Japanese or not), and are not the same name. */
const disagree = (a: string | null, b: string | null) =>
  !!a && !!b && JAPANESE.test(a) === JAPANESE.test(b) && !sameName(a, b);

/** What a title says in brackets, where shops name the series: "Rem Luminasta Figure (Re:Zero)". */
const inBrackets = (name: string) =>
  [...name.normalize('NFKC').matchAll(/\(([^()]*)\)|\[([^[\]]*)\]|【([^【】]*)】/g)].map(
    (m) => m[1] ?? m[2] ?? m[3],
  );

/** The makers of most prize figures, in both scripts: a listing often names one only in its title. */
const COMMON_MAKERS = [
  'SEGA',
  'セガ',
  'Taito',
  'タイトー',
  'Banpresto',
  'バンプレスト',
  'FuRyu',
  'フリュー',
  'Good Smile',
  'Good Smile Company',
  'グッドスマイル',
  'グッドスマイルカンパニー',
  'Bandai',
  'バンダイ',
  'Bandai Spirits',
  'バンダイスピリッツ',
];

/** A name in one piece, however it is spaced or punctuated. */
const joined = (of: Set<string>) => [...of].join('').replace(/[^\p{L}\p{N}]+/gu, '');

/**
 * The names of series and makers the shop knows, as `joined` writes them. Each also without its subtitle, as a box may print it: "Re:Zero" of
 * "Re:ZERO -Starting Life in Another World-".
 */
const knownNames = (names: string[]): Set<string> =>
  new Set(
    [...COMMON_MAKERS, ...names]
      .flatMap((n) => [n, n.split(/\s[-–—~〜～]|[:：]\s/)[0]])
      .map((n) => joined(words(n)))
      .filter(Boolean),
  );

/** Whether the words are one known name, or two one after the other ("SEGA Re:Zero"). */
function isKnownName(version: Set<string>, known: Set<string>): boolean {
  const said = joined(version);
  if (known.has(said)) return true;
  return [...said].some((_c, i) => known.has(said.slice(0, i)) && known.has(said.slice(i)));
}

/** Whether the words read as a version only say one of these names again, so no version was read. */
function repeats(version: Set<string>, names: (string | null)[]): boolean {
  if (within(version, words(...names))) return true;
  // the same name spaced or punctuated in another way, or, as Japanese is not split into words, a part of it
  const said = [...version].join('');
  return names.some((n) => {
    const name = flat(n).replace(/[^\p{L}\p{N}]+/gu, '');
    return name === said || (JAPANESE.test(said) && name.includes(said));
  });
}

/** The same character and the same line, whatever the version. */
function sameCharacterAndLine(box: BoxIdentity, product: ListedProduct): boolean {
  const name = words(product.name);
  const character = words(product.character);
  const sameCharacter = [words(box.character), words(box.characterEnglish)].some(
    (c) => c.size > 0 && (character.size ? equal(c, character) : within(c, name)),
  );
  if (!sameCharacter) return false;
  const makers = words(box.maker, product.maker);
  const line = without(words(box.line), makers);
  const theirs = without(words(product.line), makers);
  return line.size > 0 && (theirs.size ? equal(line, theirs) : within(line, name));
}

/**
 * Whether the box is this product and no other version of it: every word that could tell the two apart is on both sides. A box whose version
 * was not read is never one: the version may be printed where it was missed, so even a listing that names none may be another product. A
 * "version" that only says a series or a maker is one that was not read: this box's or listing's, or any other in `names`, as the box's own may
 * be read in the other script or not at all, and the listing's not filled in.
 */
export function sameListing(
  box: BoxIdentity,
  product: ListedProduct,
  names: string[] = [],
): boolean {
  return fits(box, product, knownNames(names));
}

function fits(box: BoxIdentity, product: ListedProduct, known: Set<string>): boolean {
  if (!sameCharacterAndLine(box, product)) return false;
  if (disagree(box.series, product.series) || disagree(box.maker, product.maker)) return false;
  const name = words(product.name);
  const who = words(box.character, box.characterEnglish, product.character, box.line, product.line);
  const version = without(words(box.version), who);
  const series = [box.series, product.series];
  // the listing's series is only in its title, and the box says none, or says it in the other script: what is in brackets may be it
  if (!product.series)
    series.push(
      ...inBrackets(product.name).filter(
        (n) => !box.series || JAPANESE.test(box.series) !== JAPANESE.test(n),
      ),
    );
  if (!version.size || repeats(version, [...series, box.maker, product.maker])) return false;
  if (isKnownName(version, known) || isKnownName(words(box.version), known)) return false;
  const theirs = without(words(product.version), who);
  if (product.version ? !equal(version, theirs) : !within(version, name)) return false;
  const context = words(box.series, product.series, box.maker, product.maker);
  // a word of the listing's name the box does not have: another version, another character beside this one, another kind of item
  if (!within(name, words(...IDENTITY_FIELDS.map((k) => box[k]), ...context, ...who))) return false;
  // a word of the box's title the listing does not have
  const listed = new Set([...name, ...who, ...context, ...theirs]);
  const said = [box.character, box.line, box.series, box.maker].map(flat);
  return [...words(box.title)].every(
    // Japanese is not split into words: a run of it counts as known when one of the box's own fields has it
    (w) => listed.has(w) || (JAPANESE.test(w) && said.some((s) => s.includes(w))),
  );
}

/**
 * The one listing the box is, or null: two that fit do not tell which it is. `names` are all the series and makers the shop knows, also those
 * of products that are not in the list.
 */
export function listingOf(
  box: BoxIdentity,
  products: ListedProduct[],
  names: string[] = [],
): ListedProduct | null {
  const known = knownNames(names);
  const found = products.filter((p) => fits(box, p, known));
  return found.length === 1 ? found[0] : null;
}
