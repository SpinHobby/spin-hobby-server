import sharp from 'sharp';
import { oneAtATime } from '../../../common/photo-queue.js';
import { isProduction, port, publicApiUrl } from '../../../config/app.config.js';
import { supabaseUrl } from '../../../config/supabase.config.js';
import { photoLocation } from '../../catalog/photo-location.js';

// The small product photos put into a partner catalogue. Only our own photo hosts are fetched (Square's picture host,
// our Supabase storage bucket, and the local uploads folder in development), so a product photo address can never make
// the server fetch something else.

const TIMEOUT_MS = 15_000;
const MAX_BYTES = 10 * 1024 * 1024;
const SIZE_PX = 100;

/** Whether the catalogue may fetch this photo address. */
export function isOwnPhotoUrl(url: string): boolean {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return false;
  }
  if (photoLocation(url) === 'square') return true;
  const storage = supabaseUrl();
  if (storage && url.startsWith(`${storage}/storage/v1/object/public/product-images/`)) return true;
  if (isProduction() || !parsed.pathname.startsWith('/uploads/')) return false;
  const localOrigins = [publicApiUrl(), `http://localhost:${port()}`, `http://127.0.0.1:${port()}`]
    .filter((o): o is string => !!o)
    .map((o) => o.replace(/\/$/, ''));
  return localOrigins.includes(parsed.origin);
}

/** The photo's bytes, or null when it can't be read in time or is too big. */
async function download(url: string): Promise<Buffer | null> {
  const res = await fetch(url, {
    signal: AbortSignal.timeout(TIMEOUT_MS),
    redirect: 'error',
  }).catch(() => null);
  if (!res?.ok || !res.body) return null;
  if (Number(res.headers.get('content-length') ?? 0) > MAX_BYTES) {
    await res.body.cancel().catch(() => undefined);
    return null;
  }
  const parts: Uint8Array[] = [];
  let size = 0;
  try {
    for await (const part of res.body as unknown as AsyncIterable<Uint8Array>) {
      size += part.length;
      if (size > MAX_BYTES) return null;
      parts.push(part);
    }
  } catch {
    return null; // timed out or cut off
  }
  return size ? Buffer.concat(parts) : null;
}

/**
 * A 100 × 100 JPEG of the photo, the whole picture shown on white, or null when the photo isn't one of ours or can't be
 * read. Never throws: a missing photo leaves its cell empty.
 */
export async function catalogueThumbnail(url: string): Promise<Buffer | null> {
  if (!isOwnPhotoUrl(url)) return null;
  const bytes = await download(url);
  if (!bytes) return null;
  try {
    return await oneAtATime(() =>
      sharp(bytes, { limitInputPixels: 40_000_000 })
        .rotate()
        .resize(SIZE_PX, SIZE_PX, { fit: 'contain', background: '#ffffff' })
        .flatten({ background: '#ffffff' })
        .jpeg({ quality: 82 })
        .toBuffer(),
    );
  } catch {
    return null;
  }
}
