import { env } from './env.js';

/**
 * Notes on wishlist products (the notes module): new notes are only saved while WISHLIST_NOTES is `on`. Anything else, or nothing,
 * refuses them; a shopper can still read and delete the notes they already have. Off by default, so the live site starts taking
 * notes only when the owner turns it on (the website has its own switch: src/features.ts, wishlistNotes).
 */
export const wishlistNotesEnabled = () => env('WISHLIST_NOTES')?.trim().toLowerCase() === 'on';
