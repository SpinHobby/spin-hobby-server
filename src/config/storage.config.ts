import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { env } from './env.js';

const isOn = (value = '') => ['on', 'true', '1', 'yes'].includes(value.toLowerCase());

/** Where uploads go on a machine without Supabase Storage (local development). */
export const localUploadDir = () => env('LOCAL_UPLOAD_DIR') ?? join(tmpdir(), 'spinhobby-uploads');

/** Our own key for publishing Gleamshelf app releases and making shops' update keys (src/modules/gleamshelf-updates). */
export const gleamshelfPublishKey = () => env('GLEAMSHELF_PUBLISH_KEY');

/**
 * Whether a product placed on a background gets the blended look (standing low, a cast shadow, its light matched): only with PHOTO_BLEND=on.
 * It needs several hundred MB of memory for one photo, more than a small server has.
 */
export const photoBlendOn = () => isOn(env('PHOTO_BLEND'));

/**
 * Whether an ordinary JPEG that is already finished goes to Square as it is, without its plain edges trimmed: only with
 * PHOTO_FORWARD_JPEGS=on.
 */
export const forwardJpegPhotos = () => isOn(env('PHOTO_FORWARD_JPEGS'));
