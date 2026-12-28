import { AppError } from '../../../common/errors.js';
import { optionalMoment } from '../homepage/banner.js';

const MAX_LINK = 500;

/** A line the owner writes for the storefront's top bar: its words, where they lead, and when it shows. */
export interface BarLine {
  /** Plain text, one line, no angle brackets. */
  text: string;
  /** Where it leads: a path on this site ("/sale") or an https:// address; null for none. */
  link: string | null;
  /** When it starts and stops showing (ISO times); null: from now on, or until the owner removes it. */
  startsAt: string | null;
  endsAt: string | null;
}

/** Refuses a bar line; `name` says which one ("announcement"). */
export const refuse = (name: string, what: string): never => {
  throw new AppError(`Invalid ${name}: ${what}`);
};

/** One line of plain text: control characters and line breaks become spaces, and markup is refused rather than guessed at. */
function lineText(name: string, value: unknown, maxText: number): string {
  if (typeof value !== 'string') return refuse(name, 'the text must be text.');
  const text = value
    // eslint-disable-next-line no-control-regex
    .replace(/[\u0000-\u001f\u007f\s]+/g, ' ')
    // direction overrides would flip the words after them, and the rest of the bar with them
    .replace(/[\u200e\u200f\u202a-\u202e\u2066-\u2069]/g, '')
    .trim();
  // only invisible characters (zero-width spaces and the like) is no text at all
  if (!/[^\s\p{Cf}]/u.test(text)) return '';
  if (/[<>]/.test(text)) refuse(name, 'the text cannot contain < or >.');
  if (text.length > maxText) refuse(name, `the text can be at most ${maxText} characters.`);
  return text;
}

/** A path on this site, or an https:// address; anything else (javascript:, data:, http:, //elsewhere) is refused. */
export function lineLink(name: string, value: unknown, maxLink = MAX_LINK): string | null {
  if (value === undefined || value === null) return null;
  if (typeof value !== 'string') return refuse(name, 'the link must be text.');
  const link = value.trim();
  if (!link) return null;
  if (link.length > maxLink) refuse(name, `the link can be at most ${maxLink} characters.`);
  // eslint-disable-next-line no-control-regex
  if (/[\s\u0000-\u001f\u007f<>"`]/.test(link))
    refuse(name, 'the link cannot contain spaces or quotes.');
  const neither = 'the link must be a path on this site or an https:// address.';
  // "/sale", never "//other.site" or "/\other.site", which browsers read as another site
  if (link.startsWith('/')) return /^\/[/\\]/.test(link) ? refuse(name, neither) : link;
  let url: URL;
  try {
    url = new URL(link);
  } catch {
    return refuse(name, neither);
  }
  if (url.protocol !== 'https:' || url.username || url.password) refuse(name, neither);
  return url.href;
}

/**
 * The checked line in what the admin screen sent (or what is stored); null for null or blank text, which is no line. Throws a 400
 * for markup, an over-long text, a link that isn't a site path or https, or an end at or before the start.
 */
export function barLine(name: string, v: Record<string, unknown>, maxText: number): BarLine | null {
  const text = lineText(name, v.text ?? '', maxText);
  if (!text) return null;
  // the same times the home banner's ads take (banner.ts), so they all schedule alike
  const startsAt = optionalMoment(v.startsAt, `The ${name} start`);
  const endsAt = optionalMoment(v.endsAt, `The ${name} end`, 'end');
  if (startsAt && endsAt && Date.parse(endsAt) <= Date.parse(startsAt))
    refuse(name, 'the end must be after the start.');
  return { text, link: lineLink(name, v.link), startsAt, endsAt };
}

/** The fields of a bar line as sent, or null for none; anything that isn't an object is refused. */
export function barFields(name: string, value: unknown): Record<string, unknown> | null {
  if (value === undefined || value === null) return null;
  if (typeof value !== 'object' || Array.isArray(value)) return refuse(name, 'expected an object.');
  return value as Record<string, unknown>;
}
