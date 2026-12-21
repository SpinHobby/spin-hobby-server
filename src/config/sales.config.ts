import { env } from './env.js';

/*
 * Sale events (Admin > Sales): a percent off a chosen set of products between two times, worked out by the server whenever a
 * price is read or charged. SALE_EVENTS=on turns them on; anything else, or nothing, leaves them off: no sale lowers a price,
 * the admin's sale endpoints refuse changes, and every answer is what it was before. Off by default, so the live site only
 * starts using sales once the owner sets it on Render's environment page (and the website's saleEvents flag is on).
 */
export const saleEventsEnabled = () => env('SALE_EVENTS')?.trim().toLowerCase() === 'on';
