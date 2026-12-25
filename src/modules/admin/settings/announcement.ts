import { barFields, barLine, refuse, type BarLine } from './bar-line.js';

/** The longest announcement: one line on a computer, and still short enough to read on a phone. */
export const ANNOUNCEMENT_MAX_TEXT = 140;

/**
 * The owner's message in the storefront's top bar (Admin > Homepage > Page layout), shown in place of the free-shipping line
 * between its start and end. The website shows the text as plain text; it is checked here as well because anyone can call the API.
 */
export interface Announcement extends BarLine {
  /** Show the time left until endsAt beside the text. */
  countdown: boolean;
}

/**
 * A checked announcement from what the admin screen sent (or what is stored). Null, or blank text, is no announcement. Throws a
 * 400 for what barLine() refuses, or a countdown with no end.
 */
export function announcement(value: unknown): Announcement | null {
  const v = barFields('announcement', value);
  const line = v && barLine('announcement', v, ANNOUNCEMENT_MAX_TEXT);
  if (!line) return null;
  if (v.countdown !== undefined && typeof v.countdown !== 'boolean')
    refuse('announcement', 'countdown must be true or false.');
  const countdown = v.countdown === true;
  if (countdown && !line.endsAt) refuse('announcement', 'a countdown needs an end time.');
  return { ...line, countdown };
}
