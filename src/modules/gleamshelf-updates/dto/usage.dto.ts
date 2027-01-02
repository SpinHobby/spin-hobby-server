import { AppError } from '../../../common/errors.js';
import { EmailAddress, Rule, Text } from '../../../common/validation/decorators.js';

/** Upper bounds for one shop's week: far above anything real, low enough that a broken counter cannot skew the totals. */
export const USAGE_LIMITS = {
  listings: 50_000,
  photos: 500_000,
  draftsSent: 50_000,
  models: 10_000,
  medianSecondsPerListing: 86_400,
} as const;

const VERSION = /^[0-9A-Za-z.+-]{1,60}$/;
const DATE = /^(\d{4})-(\d{2})-(\d{2})$/;
const DAY = 86_400_000;

/** A week's Monday as YYYY-MM-DD: a real date, a Monday, from about a year ago to next week. */
export function weekMonday(value: unknown, now = Date.now()): string {
  const m = typeof value === 'string' ? DATE.exec(value) : null;
  const time = m ? Date.UTC(+m[1], +m[2] - 1, +m[3]) : NaN;
  if (!m || new Date(time).toISOString().slice(0, 10) !== value)
    throw new AppError('The week must be a date like 2026-11-30.');
  if (new Date(time).getUTCDay() !== 1)
    throw new AppError('The week must be the date of its Monday.');
  if (time < now - 400 * DAY || time > now + 7 * DAY)
    throw new AppError('The week must be within the last year.');
  return value;
}

/** A count: a whole number from 0 to `max`. Numbers only, never a numeric string. */
export function count(value: unknown, field: string, max: number): number {
  if (!Number.isSafeInteger(value) || (value as number) < 0 || (value as number) > max)
    throw new AppError(`${field} must be a whole number from 0 to ${max}.`);
  return value as number;
}

/**
 * A shop's week of counts, from its Gleamshelf app (apps/local/src/usage.ts). Counts only: the shape has no room for text other
 * than the app's version, which is checked against a version pattern. Any other field is dropped by the validation pipe, never stored.
 */
export class UsageReportDto {
  @Rule((v) => weekMonday(v))
  week!: string;

  @Rule((v) => {
    if (typeof v !== 'string' || !VERSION.test(v))
      throw new AppError('appVersion must look like 2026.12.04.1200-abc1234.');
    return v;
  })
  appVersion!: string;

  @Rule((v) => count(v, 'listings', USAGE_LIMITS.listings))
  listings!: number;

  @Rule((v) => count(v, 'photos', USAGE_LIMITS.photos))
  photos!: number;

  @Rule((v) => count(v, 'draftsSent', USAGE_LIMITS.draftsSent))
  draftsSent!: number;

  @Rule((v) => count(v, 'models', USAGE_LIMITS.models))
  models!: number;

  /** null when the week made no listing. */
  @Rule((v) =>
    v === null ? null : count(v, 'medianSecondsPerListing', USAGE_LIMITS.medianSecondsPerListing),
  )
  medianSecondsPerListing!: number | null;
}

export const COMPUTERS = ['mac', 'windows', 'both'] as const;
export type Computer = (typeof COMPUTERS)[number];

/** The answers to the form's optional "How did you hear about Gleamshelf?". Keep the table's check (heard_from) in step. */
export const HEARD_FROM = [
  'search',
  'friend',
  'shop_or_event',
  'social',
  'marketplace_group',
  'other',
] as const;
export type HeardFrom = (typeof HEARD_FROM)[number];

/**
 * The words of the news box on gleamshelf.com's sign-up form (not pre-ticked, and not needed to get the download), in each language the
 * form is shown in. Keep apps/web's copy (SIGNUP_WORDS in apps/web/src/Signup.tsx) in step: a row with news stores the words the person
 * ticked, picked by the form's `lang`.
 */
export const SIGNUP_CONSENT = {
  en: 'Also email me news about Gleamshelf. You can stop any time.',
  ja: 'Gleamshelf のお知らせもメールで受け取る。いつでも止められます。',
} as const;
export type SignupLang = keyof typeof SIGNUP_CONSENT;

/** gleamshelf.com's "Get the app" form. */
export class SignupDto {
  @EmailAddress()
  email!: string;

  @Text('Shop name', 120)
  shopName!: string;

  @Text('What you sell', 200)
  sells!: string;

  @Rule((v) => {
    if (typeof v !== 'string' || !(COMPUTERS as readonly string[]).includes(v))
      throw new AppError('Choose Mac, Windows or both.');
    return v;
  })
  computer!: Computer;

  /** The person ticked the news box. Asking for the download never needs it; left out is false. */
  @Rule((v) => {
    if (v === undefined || v === null) return false;
    if (typeof v !== 'boolean') throw new AppError('"news" must be true or false.');
    return v;
  })
  news = false;

  /** The language the form was shown in, so the row keeps the words the person ticked. English when left out. */
  @Rule((v) => {
    if (v === undefined) return 'en';
    if (typeof v !== 'string' || !Object.hasOwn(SIGNUP_CONSENT, v))
      throw new AppError('The form language must be en or ja.');
    return v;
  })
  lang?: SignupLang;

  /** How they heard about Gleamshelf, when they chose to say. Left out, null or blank is null. */
  @Rule((v) => {
    if (v === undefined || v === null || (typeof v === 'string' && !v.trim())) return null;
    if (typeof v !== 'string' || !(HEARD_FROM as readonly string[]).includes(v))
      throw new AppError(
        'Choose one of the listed answers to how you heard about Gleamshelf, or leave it out.',
      );
    return v;
  })
  heardFrom: HeardFrom | null = null;
}
