import { env } from './env.js';

/**
 * Face points from the photo computer (Gleamshelf): it looks at products' main photos and sends where the face is, which large pictures
 * are then framed on. FACE_POINTS=on turns it on; anything else, or nothing, leaves it off: the photo computer is given no photos and
 * nothing it sends is kept. Off by default, so the live site only starts once the owner sets it on Render's environment page.
 */
export const facePointsEnabled = () => env('FACE_POINTS')?.trim().toLowerCase() === 'on';
