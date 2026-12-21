/**
 * Where a visit came from, as the website works it out on the first page of a tab's session (spin-hobby src/lib/attribution.ts):
 * a coarse source from a short fixed list, the utm_medium and utm_campaign the link carried, and the kind of page it landed on.
 * Nothing in it can name a person: no referrer address, no ids, and campaign and medium only in a small safe alphabet.
 */
export const SOURCES = [
  'instagram',
  'discord',
  'google',
  'bing',
  'facebook',
  'tiktok',
  'youtube',
  'reddit',
  'ebay',
  'email',
  'direct',
  'other',
] as const;
export type Source = (typeof SOURCES)[number];
/** Stored for steps and orders that came without a source: an older website, or a shopper whose browser asks not to be tracked. */
export const UNKNOWN_SOURCE = 'unknown';
export const LANDINGS = ['home', 'section', 'series', 'product', 'events', 'other'] as const;
export type Landing = (typeof LANDINGS)[number];

export const MEDIUM_MAX = 30;
export const CAMPAIGN_MAX = 60;

export interface VisitSource {
  source: Source;
  /** utm_medium, e.g. `social`, `qr`, or for the shop's own emails the kind of email (`order`, `reminder`); '' when none. */
  medium: string;
  /** utm_campaign, e.g. `otakuthon-2026`; '' when none. */
  campaign: string;
  landing: Landing;
}

const SAFE = /^[a-z0-9][a-z0-9._-]*$/;

/**
 * A utm value cut to `max` characters, lower case, spaces as dashes. Anything outside letters, digits, dot, dash and underscore is
 * refused (''), not cleaned: a value like that was not typed by the shop for a link, and may hold an address or a name.
 */
export function safeTag(value: unknown, max: number): string {
  if (typeof value !== 'string') return '';
  const tag = value.trim().toLowerCase().replace(/\s+/g, '-').slice(0, max);
  return SAFE.test(tag) ? tag : '';
}

/** The source a request sent, cleaned; null when it sent none (an older website, which still counts). */
export function parseSource(value: unknown): VisitSource | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const v = value as Record<string, unknown>;
  if (typeof v.source !== 'string') return null;
  const source = v.source.trim().toLowerCase();
  const landing = typeof v.landing === 'string' ? v.landing.trim().toLowerCase() : '';
  return {
    source: (SOURCES as readonly string[]).includes(source) ? (source as Source) : 'other',
    medium: safeTag(v.medium, MEDIUM_MAX),
    campaign: safeTag(v.campaign, CAMPAIGN_MAX),
    landing: (LANDINGS as readonly string[]).includes(landing) ? (landing as Landing) : 'other',
  };
}
