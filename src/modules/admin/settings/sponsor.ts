import { barFields, barLine, refuse, type BarLine } from './bar-line.js';

/** The longest sponsor badge: it shares the top bar's one line with the shop's message, on a phone too. */
export const SPONSOR_MAX_TEXT = 40;

/**
 * The small badge in the storefront's top bar for an event the shop sponsors ("Sponsor of ..."), set in Admin > Homepage > Page
 * layout and shown between its start and end, beside the announcement or the free-shipping line.
 */
export interface Sponsor extends BarLine {
  /** The owner's word that the event has allowed the shop to say this. A badge is never stored without it. */
  allowed: true;
}

/**
 * A checked sponsor badge from what the admin screen sent (or what is stored). Null, or blank text, is no badge. Throws a 400 for
 * what barLine() refuses, or without the "allowed by the event" tick.
 */
export function sponsor(value: unknown): Sponsor | null {
  const v = barFields('sponsor', value);
  const line = v && barLine('sponsor', v, SPONSOR_MAX_TEXT);
  if (!line) return null;
  if (v.allowed !== true) refuse('sponsor', 'confirm that the event has allowed it.');
  return { ...line, allowed: true };
}
