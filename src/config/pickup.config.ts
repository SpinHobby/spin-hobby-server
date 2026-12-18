import { env } from './env.js';

/*
 * Local pickup in Calgary at checkout. It is offered only while LOCAL_PICKUP is "on" AND LOCAL_PICKUP_INSTRUCTIONS holds the text the
 * buyer is shown (where, when, what to bring): the checkout, the confirmation page and the buyer's emails repeat it word for word.
 * Kept here, not in Admin > Settings, until the settings screen can carry it; the owner sets both on Render's environment page.
 */

/** The server's switch for local pickup: anything but "on" means off (the default). */
export const localPickupSwitchOn = () => env('LOCAL_PICKUP')?.trim().toLowerCase() === 'on';

/** The owner's pickup instructions as plain text (at most 1000 characters; a typed backslash-n is a new line), or null when none are set. */
export const localPickupInstructions = (): string | null =>
  env('LOCAL_PICKUP_INSTRUCTIONS')?.replace(/\\n/g, '\n').trim().slice(0, 1000) || null;

/** The instructions when pickup is offered right now (switch on and text set), else null: pickup is not offered at all. */
export const localPickupOffered = (): string | null =>
  localPickupSwitchOn() ? localPickupInstructions() : null;
