import { AppError } from '../../../common/errors.js';
import { optionalMoment } from '../homepage/banner.js';

/** The longest announcement: one line on a computer, and still short enough to read on a phone. */
export const ANNOUNCEMENT_MAX_TEXT = 140;
const MAX_LINK = 500;

/**
 * The owner's message in the storefront's top bar (Admin > Homepage > Page layout), shown in place of the free-shipping line
 * between its start and end. The website shows the text as plain text; it is checked here as well because anyone can call the API.
 */
export interface Announcement {
  /** Plain text, one line, at most ANNOUNCEMENT_MAX_TEXT characters, no angle brackets. */
  text: string;
  /** Where the message leads: a path on this site ("/sale") or an https:// address; null for none. */
  link: string | null;
  /** When it starts and stops showing (ISO times); null: from now on, or until the owner removes it. */
  startsAt: string | null;
  endsAt: string | null;
  /** Show the time left until endsAt beside the text. */
  countdown: boolean;
}

const fail = (what: string): never => {
  throw new AppError(`Invalid announcement: ${what}`);
};

/** One line of plain text: control characters and line breaks become spaces, and markup is refused rather than guessed at. */
function announcementText(value: unknown): string {
  if (typeof value !== 'string') return fail('the text must be text.');
  const text = value
    // eslint-disable-next-line no-control-regex
    .replace(/[\u0000-\u001f\u007f\s]+/g, ' ')
    // direction overrides would flip the words after them, and the rest of the bar with them
    .replace(/[\u200e\u200f\u202a-\u202e\u2066-\u2069]/g, '')
    .trim();
  // only invisible characters (zero-width spaces and the like) is no text at all
  if (!/[^\s\p{Cf}]/u.test(text)) return '';
  if (/[<>]/.test(text)) fail('the text cannot contain < or >.');
  if (text.length > ANNOUNCEMENT_MAX_TEXT)
    fail(`the text can be at most ${ANNOUNCEMENT_MAX_TEXT} characters.`);
  return text;
}

/** A path on this site, or an https:// address; anything else (javascript:, data:, http:, //elsewhere) is refused. */
function announcementLink(value: unknown): string | null {
  if (value === undefined || value === null) return null;
  if (typeof value !== 'string') return fail('the link must be text.');
  const link = value.trim();
  if (!link) return null;
  if (link.length > MAX_LINK) fail(`the link can be at most ${MAX_LINK} characters.`);
  // eslint-disable-next-line no-control-regex
  if (/[\s\u0000-\u001f\u007f<>"`]/.test(link)) fail('the link cannot contain spaces or quotes.');
  // "/sale", never "//other.site" or "/\other.site", which browsers read as another site
  if (link.startsWith('/')) {
    if (/^\/[/\\]/.test(link)) fail('the link must be a path on this site or an https:// address.');
    return link;
  }
  let url: URL;
  try {
    url = new URL(link);
  } catch {
    return fail('the link must be a path on this site or an https:// address.');
  }
  if (url.protocol !== 'https:' || url.username || url.password)
    fail('the link must be a path on this site or an https:// address.');
  return url.href;
}

/**
 * A checked announcement from what the admin screen sent (or what is stored). Null, or blank text, is no announcement. Throws a
 * 400 for markup, an over-long text, a link that isn't a site path or https, an end at or before the start, or a countdown with
 * no end.
 */
export function announcement(value: unknown): Announcement | null {
  if (value === undefined || value === null) return null;
  if (typeof value !== 'object' || Array.isArray(value)) return fail('expected an object.');
  const v = value as Record<string, unknown>;
  const text = announcementText(v.text ?? '');
  if (!text) return null;
  // the same times the home banner's ads take (banner.ts), so the two schedule alike
  const startsAt = optionalMoment(v.startsAt, 'The announcement start');
  const endsAt = optionalMoment(v.endsAt, 'The announcement end', 'end');
  if (startsAt && endsAt && Date.parse(endsAt) <= Date.parse(startsAt))
    fail('the end must be after the start.');
  if (v.countdown !== undefined && typeof v.countdown !== 'boolean')
    fail('countdown must be true or false.');
  const countdown = v.countdown === true;
  if (countdown && !endsAt) fail('a countdown needs an end time.');
  return { text, link: announcementLink(v.link), startsAt, endsAt, countdown };
}
