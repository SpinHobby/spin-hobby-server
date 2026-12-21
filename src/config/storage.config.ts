import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { env } from './env.js';

/** Where uploads go on a machine without Supabase Storage (local development). */
export const localUploadDir = () => env('LOCAL_UPLOAD_DIR') ?? join(tmpdir(), 'spinhobby-uploads');

/**
 * Where private files (receipts) go on a machine without Supabase Storage (local development). Never inside localUploadDir(), which the
 * API serves to anyone.
 */
export const localPrivateDir = () =>
  env('LOCAL_PRIVATE_DIR') ?? join(tmpdir(), 'spinhobby-private');

/** Our own key for publishing Gleamshelf app releases and making shops' update keys (src/modules/gleamshelf-updates). */
export const gleamshelfPublishKey = () => env('GLEAMSHELF_PUBLISH_KEY');

/**
 * Whether a product placed on a background gets the blended look (standing low, a cast shadow, its light matched): only with PHOTO_BLEND=on.
 * It needs several hundred MB of memory for one photo, more than a small server has.
 */
export const photoBlendOn = () =>
  ['on', 'true', '1', 'yes'].includes((env('PHOTO_BLEND') ?? '').toLowerCase());
