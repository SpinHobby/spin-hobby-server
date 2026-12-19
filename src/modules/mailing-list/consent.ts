import { createHash } from 'node:crypto';
import { shopMailingAddress, supportEmail } from '../../config/email.config.js';

/**
 * Where a sign-up form may be shown: the record of consent keeps which one (Canada's anti-spam law asks the shop to be able to
 * show how each person joined). Add a place here before a new form uses it. `footer` is the shop's own footer (home, section and
 * product pages); `content-page` is the footer of the plain pages (Events, About, Help and the like).
 */
export const SOURCES = [
  'footer',
  'content-page',
  'home',
  'product',
  'sold-out',
  'account',
  'convention',
] as const;
export type Source = (typeof SOURCES)[number];

/**
 * The words next to the join button, as the website shows them (it asks `GET /mailing-list` for them, so the two never differ).
 * They say what will be sent, by whom, how to reach the shop and that unsubscribing is always possible. The owner approves this
 * text; changing it changes the version, so each person's record keeps the exact words they saw.
 */
export function consentText() {
  const where = shopMailingAddress() || 'Calgary, Alberta, Canada';
  return (
    `By joining, you agree to get emails about new arrivals, restocks and sales from Spin Hobby (${where}; ${supportEmail()}). ` +
    'You can unsubscribe at any time with the link in every email.'
  );
}

/** "v1.3f9c2a1b": the wording's revision and the first 8 hex characters of its SHA-256, so any change to the words shows. */
export function consentVersion(text = consentText()) {
  return `v1.${createHash('sha256').update(text).digest('hex').slice(0, 8)}`;
}
