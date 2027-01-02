import { isProduction, isStaging } from './app.config.js';
import { env, envList, envNumber } from './env.js';
import { ownerEmails, staffEmails } from './auth.config.js';

/** Resend API key and the From address. Email is skipped (not an error) when either is missing. */
export const resendApiKey = () => env('RESEND_API_KEY');
export const fromEmail = () => env('FROM_EMAIL');
/** Where shoppers' replies go (and the address in every email's footer): the shop's public support address. */
export const supportEmail = () => env('SUPPORT_EMAIL') || 'info@spinhobby.com';
/**
 * The shop's mailing address, shown at the foot of every email a shopper opted in to (Canada's anti-spam law asks for one). Unset, the
 * footer says only "Canada": set SHOP_MAILING_ADDRESS before sending marketing email.
 */
export const shopMailingAddress = () => env('SHOP_MAILING_ADDRESS');

/**
 * Where email goes:
 * - `resend`: real email (needs RESEND_API_KEY and FROM_EMAIL); the default when both are set;
 * - `mailpit`: a pretend inbox on this computer (MAILPIT_URL, default http://localhost:8025); nothing leaves the machine.
 *   The local start script (npm run dev:local) uses it;
 * - `off`: nothing is sent.
 */
export type MailTransport = 'resend' | 'mailpit' | 'off';
export const mailTransport = (): MailTransport => {
  const chosen = env('MAIL_TRANSPORT');
  if (chosen === 'mailpit' || chosen === 'off') return chosen;
  return resendApiKey() && fromEmail() ? 'resend' : 'off';
};
export const mailpitUrl = () => (env('MAILPIT_URL') || 'http://localhost:8025').replace(/\/$/, '');

/**
 * Optional: limit real email to these addresses or `@domain`s (comma separated), plus OWNER_EMAILS and STAFF_EMAILS; everyone else's
 * is held back and logged. Empty (the usual, staging included): everyone gets email. Staging has its own database with sample
 * data, so testers sign up with their real email; admin deletes the account so the same email can sign up again.
 */
export const emailAllowlist = () => envList('EMAIL_ALLOWLIST').map((e) => e.toLowerCase());
export const emailAllowlistOn = () => emailAllowlist().length > 0;

/**
 * Resend's plan limits (free plan at the time of writing: 100 a day, 3,000 a month). The API counts what it sends and, near a limit,
 * holds emails in a queue until the limit resets (UTC day / month). 0 = no limit (a paid plan). Staging and production count
 * separately, so if they share one Resend account, split the limits between them.
 */
export const resendDailyLimit = () => Math.max(0, envNumber('RESEND_DAILY_LIMIT', 100));
export const resendMonthlyLimit = () => Math.max(0, envNumber('RESEND_MONTHLY_LIMIT', 3000));
/** How often waiting emails are tried again (minutes; 0 = never, e.g. tests). */
export const emailQueueIntervalMinutes = () =>
  Math.max(0, envNumber('EMAIL_QUEUE_INTERVAL_MINUTES', 10));

/** True when ORDER_ALERT_EMAILS switches the shop's "New order #N" email off on purpose (`off`, `false`, `0`, `no` or `none`). */
export const orderAlertsOff = () =>
  ['off', 'false', '0', 'no', 'none'].includes(
    (env('ORDER_ALERT_EMAILS') ?? '').trim().toLowerCase(),
  );

/**
 * Who gets the shop's "New order #N" email when a web order is paid. Unset: everyone in OWNER_EMAILS and STAFF_EMAILS. A comma-separated
 * list: only those addresses. `off` (or `false`, `0`, `no`, `none`): nobody. Addresses are lower-cased and each gets one email.
 */
export const orderAlertEmails = (): string[] => {
  if (orderAlertsOff()) return [];
  const chosen = env('ORDER_ALERT_EMAILS')?.trim();
  const list = chosen ? envList('ORDER_ALERT_EMAILS') : [...ownerEmails(), ...staffEmails()];
  return [...new Set(list.map((e) => e.toLowerCase()).filter((e) => e.includes('@')))];
};

/**
 * Who is told about money that needs a person (OrderAlertsService): a payment with no answer from the provider ("Payment unanswered"),
 * and a payment that arrived after its order was cancelled. ORDER_ALERT_EMAILS when it lists addresses, else everyone in OWNER_EMAILS
 * and STAFF_EMAILS, even when ORDER_ALERT_EMAILS is `off`: that switches off only the "New order" email, never these, whose items
 * would otherwise stay held (or be sold twice) with nobody told. EMAIL_ALLOWLIST still applies to every address.
 */
export const paymentAlertEmails = (): string[] => {
  const clean = (list: string[]) => [
    ...new Set(list.map((e) => e.toLowerCase()).filter((e) => e.includes('@'))),
  ];
  const chosen = orderAlertsOff() ? [] : clean(envList('ORDER_ALERT_EMAILS'));
  return chosen.length ? chosen : clean([...ownerEmails(), ...staffEmails()]);
};

/**
 * Days after an order ships before its shopper is asked for a review (default 10: long enough to arrive in Canada or the US);
 * 0 turns the request off. Set with REVIEW_REQUEST_DAYS.
 */
export const reviewRequestDays = () => Math.max(0, envNumber('REVIEW_REQUEST_DAYS', 10));

/**
 * Restock emails that go out by themselves when an item someone pressed "Notify me" on can be bought again: off unless RESTOCK_EMAILS
 * is `on` (or `true`/`1`). Off, staff send them from the product's admin page.
 */
export const restockEmailsOn = () =>
  ['on', 'true', '1', 'yes'].includes((env('RESTOCK_EMAILS') ?? '').toLowerCase());

/**
 * The win-back email ("New since your last order"): a marketing email, so it is off unless WIN_BACK is `on` (or `true`/`1`), and even
 * then only once SHOP_MAILING_ADDRESS is set.
 */
export const winBackOn = () =>
  ['on', 'true', '1', 'yes'].includes((env('WIN_BACK') ?? '').toLowerCase());
/**
 * Days since a shopper's last order before the win-back email (default 90). Never under 30, so a typo cannot write to someone who
 * ordered last week. Set with WIN_BACK_DAYS.
 */
export const winBackDays = () => {
  const days = envNumber('WIN_BACK_DAYS', 90);
  return Number.isFinite(days) ? Math.max(30, Math.round(days)) : 90;
};

/**
 * Admin > Send news, the owner's emails to the confirmed email list: off everywhere unless EMAIL_BROADCASTS is `on` (or `true`/`1`),
 * and even then only once SHOP_MAILING_ADDRESS is set.
 */
export const broadcastsOn = () =>
  ['on', 'true', '1', 'yes'].includes((env('EMAIL_BROADCASTS') ?? '').toLowerCase());

/**
 * Following a series, maker or character for new arrivals (ArrivalFollowService): off unless FOLLOW_ARRIVALS is `on` (or `true`/`1`),
 * and even then only once SHOP_MAILING_ADDRESS is set.
 */
export const followArrivalsOn = () =>
  ['on', 'true', '1', 'yes'].includes((env('FOLLOW_ARRIVALS') ?? '').toLowerCase());

/**
 * Whether shoppers may join the shop's email list (`POST /mailing-list`, the website's footer form). `EMAIL_SIGNUP=on` or `off`; on by
 * default everywhere but the live site, where it is off until the owner switches it on (and has set SHOP_MAILING_ADDRESS). Off, asking
 * to join is refused; confirming, unsubscribing and the owner's count and export keep working. Staging runs with NODE_ENV=production
 * too, so it is told apart by APP_ENV.
 */
export const emailSignupEnabled = () => {
  const v = env('EMAIL_SIGNUP');
  return v ? v === 'on' : !isProduction() || isStaging();
};

/**
 * At most this many email-list confirmation emails a day, from every sender together (`MAILING_LIST_DAILY_CONFIRMS`, default 30; 0 sends
 * none). Past it, asking to join still gets the usual answer, so a bot filling the form with made-up addresses cannot use up Resend's
 * daily limit, which order emails and sign-in codes share.
 */
export const mailingListDailyConfirms = () => {
  const n = envNumber('MAILING_LIST_DAILY_CONFIRMS', 30);
  return Number.isFinite(n) ? Math.max(0, Math.round(n)) : 30;
};

/**
 * The website's contact form (`POST /contact`): off unless CONTACT_FORM is exactly `on`. Each message is one email to supportEmail(), so
 * check that address is read before switching it on.
 */
export const contactFormOn = () => env('CONTACT_FORM')?.trim().toLowerCase() === 'on';
/**
 * At most this many contact form messages a day (UTC), from everyone together (`CONTACT_DAILY_LIMIT`, default 20; 0 takes none). They count
 * as order emails in Resend's limits, so without a limit of their own they could use up the room receipts need.
 */
export const contactDailyLimit = () => {
  const n = envNumber('CONTACT_DAILY_LIMIT', 20);
  return Number.isFinite(n) ? Math.max(0, Math.round(n)) : 20;
};
