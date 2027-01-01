import { AppError } from '../../../common/errors.js';
import type { PhotoSide } from '../../../common/photo-side.js';
import { parseAlreadyListed, type AlreadyListedMark } from './already-listed.js';
import { BOX_CONDITIONS, PRODUCT_CONDITIONS } from '../../catalog/product-condition.js';

/** What the sender says about a draft that is not a column of its own: kept as one JSON document, cut down to known fields and sizes. */
export interface DraftDetails {
  flags: string[];
  highlights: string[];
  unsupported: string[];
  unverifiedNumbers: string[];
  sources: string[];
  /** The product lookup's outcome: did it find the product online, and what was it read as. */
  lookup: { state: string; read: string | null; detail: string } | null;
  /** What the product sells for in North America (asking prices, in CAD) read from real listings; never a price to use without a person looking. */
  market: MarketPrice | null;
  /** The maker's own photo of this exact product, found and confirmed by the app; used only if a person chooses it when adding. */
  official: OfficialPhoto | null;
  /** When the product fits none of the shop's categories: the new category the app suggests, and the existing one it would go under (null: top level). */
  suggestedCategory: { name: string; under: string | null } | null;
  /** The maker and product line the app read off the box or a product page (null when it could not: nothing is guessed). */
  maker?: string | null;
  line?: string | null;
  /** What kind of product it is ("Prize Figure", "Plush"), when the app could tell (Gleamshelf apps from late November 2026). */
  productType?: string | null;
  /** The character's name alone ("Rem") and the version on the box ("Flower Dress"), when the app could tell them (Gleamshelf apps from late November 2026). */
  character?: string | null;
  version?: string | null;
  /**
   * The item's condition and its box's, as a person said them in the app: the shop's own value (`new`, `no_box`), or the app's word when the
   * shop has none that means the same ("Minor wear"), for staff to choose from. Never put on a product without a person.
   */
  condition?: string | null;
  boxCondition?: string | null;
  /** The main photo in words, for screen readers and search engines: plain text on one line, checked by a person before the product is added. */
  altText?: string | null;
  /** How sure the app's cut-out is (0-1, with its reasons), and the share of the product still as photographed (0-1). */
  quality: DraftQuality | null;
  /** The app's listing health: a 0-100 score and the top fixes. */
  health: DraftHealth | null;
  /**
   * Where the clean product photo came from: `redraw` (drawn by the photo computer's model), `maker` (the maker's own photo, cut out:
   * real pixels), `shop` (an established shop's copy of the maker's photo), `own` (the shop's own photo of the box, cleaned: nothing
   * drawn) or `base` (a base photo a person added on the draft, cut out: nothing drawn). The same value from a manual push and from a
   * listing job. Null: not said (older apps, and drafts stored before the photo computer's listing jobs sent it), shown as not known.
   */
  cleanFrom: CleanFrom | null;
  generator: string | null;
  /** The shop already lists this product, so the app stopped before making a full draft: which listings, and how it knew. */
  alreadyListed: AlreadyListedMark | null;
  /** The photo size chosen when its photo was sent (photo-job-options.ts). Set by the shop from the job, never read from the app's draft. */
  photoSide?: PhotoSide;
}

export const CLEAN_FROM = ['redraw', 'maker', 'shop', 'own', 'base'] as const;
export type CleanFrom = (typeof CLEAN_FROM)[number];

export interface DraftQuality {
  cutout: number;
  cutoutReasons: string[];
  original: number;
}

export interface DraftHealth {
  score: number;
  level: 'good' | 'fair' | 'poor';
  fixes: string[];
}

export interface OfficialPhoto {
  imageUrl: string;
  pageUrl: string;
  site: string;
  /** More photos of the same product from the maker's page (other angles and backgrounds), for a person to choose from. */
  more?: string[];
}

/**
 * Makers' and their prize brands' official sites: the only places an official photo is taken from (the server downloads it when it is chosen).
 * Keep it the same as the app's list (gleamshelf apps/local/src/official.ts): a photo from a site missing here is dropped from the draft.
 */
export const OFFICIAL_SITES = [
  '1kuji.com',
  'bsp-prize.jp',
  'bandaispirits.co.jp',
  'p-bandai.jp',
  'tamashiiweb.com',
  'goodsmile.com',
  'goodsmile.info',
  'goodsmileus.com',
  'furyu-hobby.com',
  'furyuprize.com',
  'charahiroba.com',
  'amakuni.info',
  'megahobby.jp',
  'union-creative.jp',
  'one-piece.com',
  'segaplaza.jp',
  'sega-prize.com',
  'taito.co.jp',
  'megahouse.co.jp',
  'kotobukiya.co.jp',
  'alter-web.jp',
  'maxfactory.jp',
];

export const isOfficialUrl = (value: string): boolean => {
  try {
    const u = new URL(value);
    return (
      u.protocol === 'https:' &&
      !u.username &&
      !u.password &&
      OFFICIAL_SITES.some((s) => u.hostname === s || u.hostname.endsWith(`.${s}`))
    );
  } catch {
    return false;
  }
};

export interface MarketListing {
  title: string;
  url: string;
  site: string;
  price: number;
  currency: 'CAD' | 'USD';
  cad: number;
  condition: 'new' | 'used' | null;
  canadian: boolean;
}

export interface MarketPrice {
  low: number;
  median: number;
  high: number;
  count: number;
  canadian: number;
  rate: number;
  rateIsEstimate: boolean;
  note: string | null;
  listings: MarketListing[];
}

export interface DraftInput {
  sourceKey: string;
  title: string;
  description: string | null;
  category: string | null;
  series: string | null;
  details: DraftDetails;
}

/** Text without control characters (a new line and a tab stay). */
const withoutControls = (value: string) =>
  [...value]
    .filter((ch) => {
      const code = ch.codePointAt(0) ?? 0;
      return code === 9 || code === 10 || (code >= 32 && code !== 127);
    })
    .join('');

const text = (value: unknown, field: string, max: number, required = false): string | null => {
  if (value == null || value === '') {
    if (required) throw new AppError(`The draft needs a ${field}.`);
    return null;
  }
  if (typeof value !== 'string') throw new AppError(`The draft's ${field} must be text.`);
  const clean = withoutControls(value).trim();
  if (required && !clean) throw new AppError(`The draft needs a ${field}.`);
  return clean.slice(0, max) || null;
};

/** The longest alt text kept (Gleamshelf's own limit): screen readers may cut a longer one. */
export const ALT_TEXT_MAX = 125;

/**
 * A photo's alt text as one line of plain text: line breaks become spaces, and control characters, text-direction marks and broken characters
 * are dropped. It is never HTML: whoever shows it must escape it like any other text. Anything that is not text is no alt text, so an odd
 * value never costs the shop the draft.
 */
export const cleanAltText = (value: unknown): string | null => {
  if (typeof value !== 'string') return null;
  const line = value
    .replace(/[\p{Bidi_Control}\p{Cs}]/gu, '')
    .replace(/[\p{Cc}\s]+/gu, ' ')
    .trim();
  return [...line].slice(0, ALT_TEXT_MAX).join('').trim() || null;
};

/** The app's words the shop has a value for, and (null) those it has not: which of the shop's values they mean is for a person to say. */
const CONDITION_WORDS = { New: 'new', Used: 'used', Opened: null } as const;
const BOX_CONDITION_WORDS = {
  Damaged: 'damaged',
  'Damaged box': 'damaged',
  'No box': 'no_box',
  Good: null,
  'Minor wear': null,
} as const;

/** A condition as the app sent it: the shop's value, the app's own word when the shop has none for it, or null for anything else. */
const conditionFrom = (
  value: unknown,
  values: readonly string[],
  words: Readonly<Record<string, string | null>>,
): string | null => {
  if (typeof value !== 'string') return null;
  const said = value.trim().toLowerCase();
  const own = values.find((v) => v === said);
  if (own) return own;
  const word = Object.keys(words).find((w) => w.toLowerCase() === said);
  return word ? (words[word] ?? word) : null;
};

const list = (value: unknown, field: string, count: number, max: number): string[] => {
  if (value == null) return [];
  if (!Array.isArray(value)) throw new AppError(`The draft's ${field} must be a list.`);
  return value
    .slice(0, count)
    .map((x) => text(typeof x === 'string' ? x : String(x), field, max))
    .filter((x): x is string => !!x);
};

const money = (value: unknown): number | null => {
  const n = Number(value);
  return Number.isFinite(n) && n > 0 && n < 1_000_000 ? Math.round(n * 100) / 100 : null;
};

/** A suggested new category: a name of at most 80 characters (the shop's limit), and the category to put it under. */
function parseSuggestedCategory(raw: unknown): DraftDetails['suggestedCategory'] {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const c = raw as Record<string, unknown>;
  const name = text(c.name, 'suggested category', 80);
  return name ? { name, under: text(c.under, 'suggested category parent', 200) } : null;
}

/** The market prices as sent, cut to known fields and sizes: only https listing links are kept, and nothing is kept without a price in CAD. */
function parseMarket(raw: unknown): MarketPrice | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const m = raw as Record<string, unknown>;
  const listings: MarketListing[] = [];
  for (const l of Array.isArray(m.listings) ? m.listings.slice(0, 12) : []) {
    if (!l || typeof l !== 'object') continue;
    const o = l as Record<string, unknown>;
    const url = text(o.url, 'listing link', 500);
    const price = money(o.price);
    const cad = money(o.cad);
    if (!url || !/^https:\/\//.test(url) || !price || !cad) continue;
    listings.push({
      title: text(o.title, 'listing title', 160) ?? '',
      url,
      site: text(o.site, 'listing site', 80) ?? '',
      price,
      currency: o.currency === 'USD' ? 'USD' : 'CAD',
      cad,
      condition: o.condition === 'new' || o.condition === 'used' ? o.condition : null,
      canadian: o.canadian === true,
    });
  }
  const low = money(m.low);
  const median = money(m.median);
  const high = money(m.high);
  if (!low || !median || !high || !listings.length) return null;
  const count = Number(m.count);
  const canadian = Number(m.canadian);
  const rate = Number(m.rate);
  return {
    low,
    median,
    high,
    count: Number.isInteger(count) && count > 0 ? Math.min(count, 1000) : listings.length,
    canadian: Number.isInteger(canadian) && canadian >= 0 ? Math.min(canadian, 1000) : 0,
    rate: Number.isFinite(rate) && rate > 0 && rate < 10 ? Math.round(rate * 10000) / 10000 : 0,
    rateIsEstimate: m.rateIsEstimate === true,
    note: text(m.note, 'market note', 300),
    listings,
  };
}

const share = (v: unknown): number | null => {
  const n = Number(v);
  return v != null && Number.isFinite(n) && n >= 0 && n <= 1 ? Math.round(n * 100) / 100 : null;
};

function parseQuality(raw: unknown): DraftQuality | null {
  if (!raw || typeof raw !== 'object') return null;
  const q = raw as Record<string, unknown>;
  const cutout =
    q.cutout && typeof q.cutout === 'object' ? (q.cutout as Record<string, unknown>) : null;
  const score = share(cutout?.score);
  const original = share(q.original);
  if (score === null || original === null) return null;
  return {
    cutout: score,
    cutoutReasons: list(cutout?.reasons, 'cut-out reasons', 5, 200),
    original,
  };
}

function parseHealth(raw: unknown): DraftHealth | null {
  if (!raw || typeof raw !== 'object') return null;
  const h = raw as Record<string, unknown>;
  const score = Number(h.score);
  if (!Number.isFinite(score) || score < 0 || score > 100) return null;
  const level =
    h.level === 'good' || h.level === 'fair' || h.level === 'poor'
      ? h.level
      : score >= 85
        ? 'good'
        : score >= 60
          ? 'fair'
          : 'poor';
  return { score: Math.round(score), level, fixes: list(h.fixes, 'fixes', 3, 300) };
}

function parseOfficial(raw: unknown): OfficialPhoto | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const o = raw as Record<string, unknown>;
  const imageUrl = text(o.imageUrl, 'official photo', 500);
  const pageUrl = text(o.pageUrl, 'official page', 500);
  if (!imageUrl || !pageUrl || !isOfficialUrl(imageUrl) || !isOfficialUrl(pageUrl)) return null;
  // the other photos must be on makers' sites too; at most six
  const more = [
    ...new Set(
      (Array.isArray(o.more) ? o.more : [])
        .map((u: unknown) => (typeof u === 'string' ? u.trim() : ''))
        .filter((u: string) => u && u.length <= 500 && u !== imageUrl && isOfficialUrl(u)),
    ),
  ].slice(0, 6);
  return {
    imageUrl,
    pageUrl,
    site: new URL(pageUrl).hostname.replace(/^www\./, ''),
    ...(more.length ? { more } : {}),
  };
}

/** Reads and cleans a draft the sender made. Anything it sent beyond these fields is dropped. */
export function parseDraft(raw: unknown): DraftInput {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw))
    throw new AppError('The draft is not readable.');
  const d = raw as Record<string, unknown>;
  const sourceKey = text(d.sourceKey, 'source key', 128, true)!;
  if (!/^[A-Za-z0-9_-]{8,128}$/.test(sourceKey))
    throw new AppError("The draft's source key is not valid.");
  const lookup =
    d.lookup && typeof d.lookup === 'object' ? (d.lookup as Record<string, unknown>) : null;
  return {
    sourceKey,
    title: text(d.title, 'title', 200, true)!,
    description: text(d.description, 'description', 2500),
    category: text(d.category, 'category', 120),
    series: text(d.series, 'series', 120),
    details: {
      flags: list(d.flags, 'flags', 20, 300),
      highlights: list(d.highlights, 'highlights', 8, 200),
      unsupported: list(d.unsupported, 'unsupported', 8, 200),
      unverifiedNumbers: list(d.unverifiedNumbers, 'numbers', 20, 40),
      sources: list(d.sources, 'sources', 12, 500).filter((u) => /^https:\/\//.test(u)),
      lookup: lookup
        ? {
            state: text(lookup.state, 'lookup state', 20) ?? 'off',
            read: text(lookup.read, 'lookup reading', 200),
            detail: text(lookup.detail, 'lookup detail', 400) ?? '',
          }
        : null,
      market: parseMarket(d.market),
      official: parseOfficial(d.official),
      suggestedCategory: parseSuggestedCategory(d.newCategory),
      maker: text(d.maker, 'maker', 120),
      line: text(d.line, 'product line', 120),
      productType: text(d.productType, 'product type', 60),
      character: text(d.character, 'character', 120),
      version: text(d.version, 'version', 80),
      condition: conditionFrom(d.condition, PRODUCT_CONDITIONS, CONDITION_WORDS),
      boxCondition: conditionFrom(d.boxCondition, BOX_CONDITIONS, BOX_CONDITION_WORDS),
      altText: cleanAltText(d.altText),
      quality: parseQuality(d.quality),
      health: parseHealth(d.health),
      cleanFrom: CLEAN_FROM.find((c) => c === d.cleanFrom) ?? null,
      generator: text(d.generator, 'generator', 60),
      alreadyListed: parseAlreadyListed(d.alreadyListed),
    },
  };
}
